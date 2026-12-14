import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { request as httpRequest, type Server } from "node:http";
import { testDb } from "./helpers.js";
import { parseConfig, type Config } from "../server/config.js";
import { passwordHash, verifyPassword } from "../server/auth.js";
import { prepareStorage, dataPath } from "../server/audio.js";
import { createApp } from "../server/app.js";
import { ElevenLabs, NATURAL_VOICE_SETTINGS } from "../server/elevenlabs.js";
import { recover, runJob } from "../server/worker.js";
import { AppError } from "../server/errors.js";
import { migrate } from "../server/db.js";
import { recoverLegacySamples } from "../server/sample-recovery.js";
import {
  OpenRouterTextAdjustment,
  type TextAdjustmentService,
} from "../server/text-adjustment.js";

let db: Awaited<ReturnType<typeof testDb>>["db"],
  engine: Awaited<ReturnType<typeof testDb>>["engine"];
let c: Config,
  root: string,
  server: Server,
  base: string,
  cookie = "",
  csrf = "",
  wav: Buffer,
  mp3: Buffer;
let remoteCalls = 0,
  verifyClone = false,
  loseConnection = false;
let lastCloneHashes: string[] = [];
let lastCloneProgress: unknown;
const generatedTexts: string[] = [];
const generatedSettings: unknown[] = [];
const generatedVersions: string[] = [];
const testUserId = randomUUID();
let remoteVoices: Array<Record<string, unknown>> = [];
const remote = new ElevenLabs("test-key", async (url, init) => {
  remoteCalls++;
  const endpoint = new URL(String(url));
  assert.equal(new Headers(init?.headers).get("xi-api-key"), "test-key");
  if (loseConnection) throw new Error("Simulated network interruption");
  if (endpoint.pathname === "/v1/voices/add") {
    assert.ok(init?.body instanceof FormData);
    const files = init.body.getAll("files") as File[];
    assert.ok(files.length >= 1);
    lastCloneHashes = [];
    for (const file of files) {
      assert.equal(file.type, "audio/mpeg");
      assert.ok(file.size > 1000);
      lastCloneHashes.push(
        createHash("sha256")
          .update(Buffer.from(await file.arrayBuffer()))
          .digest("hex"),
      );
    }
    assert.equal(init.body.get("remove_background_noise"), null);
    const localId = String(init.body.get("description")).match(
      /[a-f0-9-]{36}$/,
    )![0];
    lastCloneProgress = (
      await db.query(
        "SELECT payload->'progress' AS progress FROM jobs WHERE voice_id=$1 AND kind='clone' ORDER BY created_at DESC LIMIT 1",
        [localId],
      )
    ).rows[0].progress;
    const voice_id = "remote-" + randomUUID();
    remoteVoices.push({
      voice_id,
      name: init.body.get("name"),
      description: init.body.get("description"),
      category: "cloned",
      voice_verification: {
        requires_verification: verifyClone,
        is_verified: !verifyClone,
      },
    });
    return Response.json({ voice_id, requires_verification: verifyClone });
  }
  if (
    endpoint.pathname.startsWith("/v1/text-to-speech/") ||
    endpoint.pathname === "/v1/text-to-dialogue"
  ) {
    assert.equal(endpoint.searchParams.get("output_format"), "mp3_44100_128");
    const body = JSON.parse(init!.body as string);
    const v4 = endpoint.pathname === "/v1/text-to-dialogue";
    generatedTexts.push(v4 ? body.inputs[0].text : body.text);
    generatedSettings.push(v4 ? body.settings : body.voice_settings);
    generatedVersions.push(v4 ? "v4" : "v2");
    assert.equal(body.model_id, v4 ? "eleven_v4" : "eleven_multilingual_v2");
    if (v4) {
      assert.equal(body.inputs.length, 1);
      assert.equal(body.voice_settings, undefined);
      assert.equal(body.settings?.speed, undefined);
      assert.equal(body.settings?.style, undefined);
    }
    assert.ok(generatedTexts.at(-1));
    return new Response(new Uint8Array(mp3), {
      headers: { "content-type": "audio/mpeg" },
    });
  }
  if (init?.method === "DELETE") {
    remoteVoices = remoteVoices.filter(
      (v) => "/v1/voices/" + v.voice_id !== endpoint.pathname,
    );
    return Response.json({ status: "ok" });
  }
  if (endpoint.pathname === "/v2/voices")
    return Response.json({ voices: remoteVoices, has_more: false });
  throw new Error("Unexpected provider endpoint: " + url);
});
before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "vox-test-"));
  c = parseConfig({
    NODE_ENV: "test",
    APP_ORIGIN: "http://localhost:5173",
    DATABASE_URL: "test",
    ADMIN_PASSWORD: "senha-exclusiva-do-admin",
    ELEVENLABS_API_KEY: "test-key",
    DATA_DIR: root,
  });
  await prepareStorage(c);
  ({ db, engine } = await testDb());
  await db.query(
    "INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$3,$4)",
    [testUserId, "teste", "Teste", await passwordHash("uma-senha-segura-123")],
  );
  await promisify(execFile)(c.FFMPEG_PATH, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=1",
    "-y",
    path.join(root, "fixture.wav"),
  ]);
  await promisify(execFile)(c.FFMPEG_PATH, [
    "-v",
    "error",
    "-i",
    path.join(root, "fixture.wav"),
    "-y",
    path.join(root, "fixture.mp3"),
  ]);
  wav = await readFile(path.join(root, "fixture.wav"));
  mp3 = await readFile(path.join(root, "fixture.mp3"));
  server = createApp(db, c, remote).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
});
after(async () => {
  if (server)
    await new Promise<void>((resolve) => server.close(() => resolve()));
  await engine?.close();
  if (root) await rm(root, { recursive: true, force: true });
});
async function request(endpoint: string, options: RequestInit = {}) {
  if (endpoint === "/login" && typeof options.body === "string") {
    try {
      const data = JSON.parse(options.body);
      options = {
        ...options,
        body: JSON.stringify({ username: "teste", ...data }),
      };
    } catch {}
  }
  return fetch(base + "/api" + endpoint, {
    ...options,
    headers: {
      origin: c.APP_ORIGIN,
      ...(cookie ? { cookie } : {}),
      ...(csrf ? { "x-csrf-token": csrf } : {}),
      ...(options.body && !(options.body instanceof FormData)
        ? { "content-type": "application/json" }
        : {}),
      ...options.headers,
    },
  });
}
async function clone(
  name: string,
  key = randomUUID(),
  content: Buffer = wav,
  adjustText?: boolean | string,
) {
  const body = new FormData();
  body.set("name", name);
  body.set("consent", "true");
  if (adjustText !== undefined) body.set("adjustText", String(adjustText));
  body.append(
    "files",
    new Blob([new Uint8Array(content)], { type: "audio/wav" }),
    "voz.wav",
  );
  return request("/voices", {
    method: "POST",
    body,
    headers: { "idempotency-key": key },
  });
}
async function processJob(adjustment?: TextAdjustmentService, config = c) {
  const { rows } = await db.query(
    "UPDATE jobs SET status='processing' WHERE id=(SELECT id FROM jobs WHERE status='pending' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *",
  );
  assert.equal(rows.length, 1);
  await runJob(db, config, remote, rows[0], adjustment);
  return rows[0];
}

test("login, cookie HttpOnly, authenticated access, origin and CSRF checks", async () => {
  assert.equal((await request("/voices")).status, 401);
  assert.equal(
    (
      await request("/login", {
        method: "POST",
        headers: { origin: "https://evil.example" },
        body: JSON.stringify({ password: "uma-senha-segura-123" }),
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await request("/login", {
        method: "POST",
        body: JSON.stringify({ password: "errada" }),
      })
    ).status,
    401,
  );
  const res = await request("/login", {
    method: "POST",
    body: JSON.stringify({ password: "uma-senha-segura-123" }),
  });
  assert.equal(res.status, 200);
  const setCookie = res.headers.get("set-cookie")!;
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  cookie = setCookie.split(";")[0];
  csrf = (await res.json()).csrf;
  const session = await (await request("/session")).json();
  assert.equal(session.limits.maxText, 10000);
  assert.equal(JSON.stringify(session).includes("test-key"), false);
  assert.equal(
    (
      await request("/generations", {
        method: "POST",
        headers: { "x-csrf-token": "bad" },
        body: "{}",
      })
    ).status,
    403,
  );
});
test("clone persists voice, validates/transcodes audio and deduplicates uploads", async () => {
  const key = randomUUID(),
    first = await clone("Minha voz", key);
  assert.equal(first.status, 202);
  const created = await first.json();
  const duplicate = await (await clone("Minha voz", key)).json();
  assert.equal(duplicate.id, created.id);
  assert.equal(duplicate.existing, true);
  assert.equal((await clone("Outro nome", key)).status, 409);
  assert.equal((await readdir(dataPath(c, "uploads"))).length, 1);
  const jobsBefore = remoteCalls;
  await processJob();
  assert.equal(remoteCalls, jobsBefore + 1);
  const { rows } = await db.query("SELECT * FROM voices WHERE id=$1", [
    created.voice_id,
  ]);
  assert.equal(rows[0].status, "ready");
  assert.ok(rows[0].elevenlabs_id);
  assert.ok(rows[0].duration_seconds > 0);
  assert.equal((await readdir(dataPath(c, "uploads"))).length, 0);
  const sample = await request("/voices/" + created.voice_id + "/sample", {
    headers: { range: "bytes=0-99" },
  });
  assert.equal(sample.status, 206);
  assert.equal((await sample.arrayBuffer()).byteLength, 100);
});
test("generation, duplicate prevention, deletion ordering and durable downloads", async () => {
  const voice = (await (await request("/voices")).json())[0],
    key = randomUUID();
  const body = JSON.stringify({
    voiceId: voice.id,
    text: "Olá, esta é a minha voz.",
  });
  const first = await request("/generations", {
    method: "POST",
    body,
    headers: { "idempotency-key": key },
  });
  assert.equal(first.status, 202);
  const job = await first.json();
  assert.equal(
    (await request(`/jobs/${job.id}/audio`, { method: "DELETE" })).status,
    409,
  );
  assert.equal(
    (
      await (
        await request("/generations", {
          method: "POST",
          body,
          headers: { "idempotency-key": key },
        })
      ).json()
    ).id,
    job.id,
  );
  assert.equal(
    (
      await request("/generations", {
        method: "POST",
        body: JSON.stringify({ voiceId: voice.id, text: "Outro texto" }),
        headers: { "idempotency-key": key },
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await request("/voices/" + voice.id, {
        method: "DELETE",
        headers: { "idempotency-key": randomUUID() },
      })
    ).status,
    409,
  );
  await processJob();
  assert.ok(
    (await db.query("SELECT duration_seconds FROM jobs WHERE id=$1", [job.id]))
      .rows[0].duration_seconds > 0,
  );
  const audio = await request("/jobs/" + job.id + "/audio?download=1");
  assert.equal(audio.status, 200);
  assert.match(audio.headers.get("content-disposition")!, /attachment/);
  assert.match(audio.headers.get("content-type")!, /audio\/ogg/);
  assert.match(audio.headers.get("content-disposition")!, /\.ogg/);
  const result = Buffer.from(await audio.arrayBuffer());
  assert.equal(result.subarray(0, 4).toString(), "OggS");
  assert.ok(result.includes(Buffer.from("OpusHead")));
  assert.equal(
    (
      await request("/voices/" + voice.id, {
        method: "DELETE",
        headers: { "idempotency-key": randomUUID() },
      })
    ).status,
    202,
  );
  await processJob();
  assert.equal((await (await request("/voices")).json()).length, 0);
  assert.equal((await request("/jobs/" + job.id + "/audio")).status, 200);
  assert.equal(
    (
      await request(`/jobs/${job.id}/audio`, {
        method: "DELETE",
        headers: { "x-csrf-token": "bad" },
      })
    ).status,
    403,
  );
  assert.equal(
    (await request(`/jobs/${job.id}/audio`, { method: "DELETE" })).status,
    204,
  );
  assert.equal(
    (await request(`/jobs/${job.id}/audio`, { method: "DELETE" })).status,
    204,
  );
  assert.equal((await request(`/jobs/${job.id}/audio`)).status, 404);
  assert.equal((await request(`/jobs/${job.id}/audio?download=1`)).status, 404);
  assert.equal(
    (await (await request("/jobs")).json()).some(
      (j: { id: string }) => j.id === job.id,
    ),
    false,
  );
  await assert.rejects(readFile(dataPath(c, `outputs/${job.id}.ogg`)), {
    code: "ENOENT",
  });
});
test("all selected recordings are sent in one clone, retained and individually playable without a consent checkbox", async () => {
  const secondPath = path.join(root, "different.wav");
  await promisify(execFile)(c.FFMPEG_PATH, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=880:duration=1",
    "-y",
    secondPath,
  ]);
  const second = await readFile(secondPath),
    body = new FormData();
  body.set("name", "Duas referências");
  body.append(
    "files",
    new Blob([new Uint8Array(wav)], { type: "audio/wav" }),
    "primeiro.wav",
  );
  body.append(
    "files",
    new Blob([new Uint8Array(second)], { type: "audio/wav" }),
    "segundo.wav",
  );
  const response = await request("/voices", {
    method: "POST",
    body,
    headers: { "idempotency-key": randomUUID() },
  });
  assert.equal(response.status, 202);
  const created = await response.json();
  const count = remoteCalls;
  await processJob();
  assert.equal(remoteCalls, count + 1);
  assert.equal(lastCloneHashes.length, 2);
  assert.notEqual(lastCloneHashes[0], lastCloneHashes[1]);
  const voice = (await (await request("/voices")).json()).find(
    (v: { id: string }) => v.id === created.voice_id,
  );
  assert.equal(voice.samples.length, 2);
  assert.equal(voice.samples[0].name, "primeiro.wav");
  assert.equal(voice.samples[1].name, "segundo.wav");
  assert.ok(
    voice.samples.every(
      (s: { duration_seconds: number }) => s.duration_seconds > 0,
    ),
  );
  for (const sample of voice.samples) {
    const result = await request(
      `/voices/${voice.id}/samples/${sample.id}/audio`,
      { headers: { range: "bytes=0-99" } },
    );
    assert.equal(result.status, 206);
    assert.equal((await result.arrayBuffer()).byteLength, 100);
    assert.equal(
      (await request(`/voices/${randomUUID()}/samples/${sample.id}/audio`))
        .status,
      404,
    );
  }
  assert.equal(
    (await readdir(dataPath(c, "samples"))).filter((f) =>
      f.startsWith(voice.id + "-"),
    ).length,
    2,
  );
  const generated = await (
    await request("/generations", {
      method: "POST",
      body: JSON.stringify({
        voiceId: voice.id,
        text: "Teste com duas referências",
      }),
      headers: { "idempotency-key": randomUUID() },
    })
  ).json();
  await processJob();
  assert.equal(
    (await request(`/jobs/${generated.id}/audio`, { method: "DELETE" })).status,
    204,
  );
  assert.equal(
    (await db.query("SELECT status FROM voices WHERE id=$1", [voice.id]))
      .rows[0].status,
    "ready",
  );
  assert.equal(
    (
      await db.query("SELECT id FROM voice_samples WHERE voice_id=$1", [
        voice.id,
      ])
    ).rows.length,
    2,
  );
});

test("five distinct samples reach the provider in one request, in order, with a durable count and duration receipt", async () => {
  const count = 5,
    form = new FormData();
  form.set("name", "Cinco referências");
  for (let i = 0; i < count; i++) {
    const file = path.join(root, `reference-${i}.wav`);
    await promisify(execFile)(c.FFMPEG_PATH, [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${300 + i * 100}:duration=0.25`,
      "-y",
      file,
    ]);
    form.append(
      "files",
      new Blob([new Uint8Array(await readFile(file))], { type: "audio/wav" }),
      `referencia-${i + 1}.wav`,
    );
  }
  const res = await request("/voices", {
    method: "POST",
    body: form,
    headers: { "idempotency-key": randomUUID() },
  });
  assert.equal(res.status, 202);
  const created = await res.json(),
    before = remoteCalls;
  await processJob();
  assert.equal(remoteCalls, before + 1);
  assert.equal(lastCloneHashes.length, count);
  assert.equal(new Set(lastCloneHashes).size, count);
  assert.deepEqual(lastCloneProgress, {
    phase: "cloning",
    current: count,
    total: count,
  });
  const samples = (
    await db.query(
      "SELECT file_name,file_path,duration_seconds FROM voice_samples WHERE voice_id=$1 ORDER BY position",
      [created.voice_id],
    )
  ).rows;
  assert.equal(samples.length, count);
  for (const [i, sample] of samples.entries()) {
    assert.equal(sample.file_name, `referencia-${i + 1}.wav`);
    assert.equal(
      createHash("sha256")
        .update(await readFile(dataPath(c, sample.file_path)))
        .digest("hex"),
      lastCloneHashes[i],
    );
  }
  const receipt = (
    await db.query("SELECT payload FROM jobs WHERE id=$1", [created.id])
  ).rows[0].payload;
  assert.equal(receipt.sample_count, count);
  assert.equal(
    receipt.duration_seconds,
    samples.reduce((sum, sample) => sum + sample.duration_seconds, 0),
  );
  assert.equal(receipt.files, undefined);
});

test("generation opt-in is per request: checked uses AI, unchecked and omitted never do, regardless of the old voice preference", async () => {
  const previousKey = c.OPENROUTER_API_KEY;
  const original = "oi como você tá tudo bem",
    punctuated = "oi, como você tá? tudo bem?";
  let aiCalls = 0;
  const adjustment = new OpenRouterTextAdjustment(
    { ...c, OPENROUTER_API_KEY: "test-openrouter-key" },
    async () => {
      aiCalls++;
      return Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: JSON.stringify({
                edits: [
                  { after: 1, punctuation: "," },
                  { after: 4, punctuation: "?" },
                  { after: 6, punctuation: "?" },
                ],
              }),
            },
          },
        ],
      });
    },
  );
  const generate = (
    voiceId: string,
    adjustText?: unknown,
    key = randomUUID(),
  ) =>
    request("/generations", {
      method: "POST",
      body: JSON.stringify({
        voiceId,
        text: original,
        ...(adjustText === undefined ? {} : { adjustText }),
      }),
      headers: { "idempotency-key": key },
    });
  try {
    c.OPENROUTER_API_KEY = "test-openrouter-key";
    const voice = await (await clone("Escolha por geração")).json();
    await processJob();
    await db.query("UPDATE voices SET adjust_text=true WHERE id=$1", [
      voice.voice_id,
    ]);
    for (const flag of [undefined, false]) {
      const direct = await generate(voice.voice_id, flag);
      assert.equal(direct.status, 202);
      const queued = await direct.json();
      await processJob(adjustment);
      assert.equal(aiCalls, 0);
      assert.equal(generatedSettings.at(-1), undefined);
      assert.equal(generatedTexts.at(-1), original);
      const saved = (
        await db.query("SELECT * FROM jobs WHERE id=$1", [queued.id])
      ).rows[0];
      assert.equal(saved.adjust_text, false);
      assert.equal(saved.adjustment_status, "disabled");
      assert.equal(saved.adjusted_text, null);
    }
    const key = randomUUID();
    const selected = await generate(voice.voice_id, true, key);
    assert.equal(selected.status, 202);
    const queued = await selected.json();
    assert.equal((await generate(voice.voice_id, false, key)).status, 409);
    assert.equal(
      (await (await generate(voice.voice_id, true, key)).json()).id,
      queued.id,
    );
    await db.query("UPDATE voices SET adjust_text=false WHERE id=$1", [
      voice.voice_id,
    ]);
    await processJob(adjustment);
    assert.equal(aiCalls, 1);
    assert.equal(generatedTexts.at(-1), punctuated);
    assert.deepEqual(generatedSettings.at(-1), NATURAL_VOICE_SETTINGS);
    const saved = (
      await db.query("SELECT * FROM jobs WHERE id=$1", [queued.id])
    ).rows[0];
    assert.equal(saved.adjust_text, true);
    assert.equal(saved.adjustment_status, "applied");
    assert.equal(saved.payload.text, original);
    assert.equal((await generate(voice.voice_id, false)).status, 202);
    await processJob(adjustment);
    assert.equal(aiCalls, 1);
    assert.equal(generatedTexts.at(-1), original);
    assert.equal(generatedSettings.at(-1), undefined);
    assert.equal((await generate(voice.voice_id, "false")).status, 422);
    assert.equal((await generate(voice.voice_id, 1)).status, 422);
    assert.equal((await generate(voice.voice_id, true)).status, 202);
    await processJob(
      new OpenRouterTextAdjustment(c, async () => {
        aiCalls++;
        return Response.json({
          choices: [
            {
              finish_reason: "stop",
              message: { content: JSON.stringify({ text: "texto reescrito" }) },
            },
          ],
        });
      }),
    );
    assert.equal(generatedTexts.at(-1), original);
    assert.equal((await generate(voice.voice_id, true)).status, 202);
    const before = generatedTexts.length;
    const failed = await processJob(
      new OpenRouterTextAdjustment(c, async () => {
        aiCalls++;
        return new Response("", { status: 429 });
      }),
    );
    assert.equal(generatedTexts.length, before);
    assert.equal(
      (
        await db.query("SELECT adjustment_status FROM jobs WHERE id=$1", [
          failed.id,
        ])
      ).rows[0].adjustment_status,
      "failed",
    );
    c.OPENROUTER_API_KEY = undefined;
    assert.equal((await generate(voice.voice_id, true)).status, 503);
    const callsBefore = aiCalls;
    assert.equal((await generate(voice.voice_id, false)).status, 202);
    await processJob(adjustment);
    assert.equal(aiCalls, callsBefore);
  } finally {
    c.OPENROUTER_API_KEY = previousKey;
  }
});

test("optional conversational pauses reach ElevenLabs only on opted-in jobs with the moderate delivery profile", async () => {
  const previous = c.OPENROUTER_API_KEY;
  c.OPENROUTER_API_KEY = "test-openrouter-key";
  const text =
    "olha eu entendo o que você está dizendo agora vamos pensar numa solução juntos e depois a gente conversa com calma sobre os próximos passos";
  const service = new OpenRouterTextAdjustment(c, async () =>
    Response.json({
      choices: [
        {
          finish_reason: "stop",
          message: {
            content: JSON.stringify({
              edits: [
                { after: 9, punctuation: "." },
                { after: 25, punctuation: "." },
              ],
              pauses: [{ after: 9, duration_ms: 250 }],
            }),
          },
        },
      ],
    }),
  );
  try {
    const voice = await (await clone("Ritmo de conversa")).json();
    await processJob();
    for (const adjustText of [true, false]) {
      const res = await request("/generations", {
        method: "POST",
        headers: { "idempotency-key": randomUUID() },
        body: JSON.stringify({ voiceId: voice.voice_id, text, adjustText }),
      });
      assert.equal(res.status, 202);
      const job = await res.json();
      await processJob(service);
      if (adjustText) {
        assert.match(
          generatedTexts.at(-1)!,
          /agora\. <break time="0.25s" \/> vamos/,
        );
        assert.deepEqual(generatedSettings.at(-1), NATURAL_VOICE_SETTINGS);
        const audit = (
          await db.query("SELECT adjusted_text,payload FROM jobs WHERE id=$1", [
            job.id,
          ])
        ).rows[0];
        assert.equal(audit.payload.text, text);
        assert.equal(audit.adjusted_text, generatedTexts.at(-1));
      } else {
        assert.equal(generatedTexts.at(-1), text);
        assert.equal(generatedSettings.at(-1), undefined);
      }
    }
  } finally {
    c.OPENROUTER_API_KEY = previous;
  }
});

test("exactly one selected version is persisted, with a single correct provider call and model-aware optional text adjustment", async () => {
  const previous = c.OPENROUTER_API_KEY;
  c.OPENROUTER_API_KEY = "test-openrouter-key";
  const original =
    "olha eu entendo o que você está dizendo agora vamos pensar numa solução juntos e depois a gente conversa com calma sobre os próximos passos";
  const voice = await (await clone("Duas versões")).json();
  await processJob();
  let aiCalls = 0;
  try {
    for (const version of ["v2", "v4"] as const)
      for (const adjustText of [false, true]) {
        const response = await request("/generations", {
          method: "POST",
          headers: { "idempotency-key": randomUUID() },
          body: JSON.stringify({
            voiceId: voice.voice_id,
            text: original,
            adjustText,
            speechVersion: version,
          }),
        });
        assert.equal(response.status, 202);
        const queued = await response.json();
        assert.equal(
          (
            await db.query("SELECT speech_version FROM jobs WHERE id=$1", [
              queued.id,
            ])
          ).rows[0].speech_version,
          version,
        );
        const service = new OpenRouterTextAdjustment(c, async (_url, init) => {
          aiCalls++;
          const body = JSON.parse(init!.body as string);
          assert.equal(
            body.messages[0].content.includes(
              version === "v4" ? "eleven_v4" : "eleven_multilingual_v2",
            ),
            true,
          );
          assert.equal(
            version === "v4"
              ? 0
              : body.response_format.json_schema.schema.properties.pauses
                  .maxItems,
            version === "v4" ? 0 : 1,
          );
          return Response.json({
            choices: [
              {
                finish_reason: "stop",
                message: {
                  content: JSON.stringify(
                    version === "v4"
                      ? {
                          text: "olha eu entendo o que você está dizendo agora. [short pause] vamos pensar numa solução juntos e depois a gente conversa com calma sobre os próximos passos.",
                          delivery: "calm_conversational",
                        }
                      : {
                          edits: [
                            { after: 9, punctuation: "." },
                            { after: 25, punctuation: "." },
                          ],
                          pauses: [{ after: 9, duration_ms: 250 }],
                        },
                  ),
                },
              },
            ],
          });
        });
        const callsBefore = remoteCalls,
          aiBefore = aiCalls;
        await processJob(service);
        assert.equal(remoteCalls, callsBefore + 1);
        assert.equal(generatedVersions.at(-1), version);
        assert.equal(aiCalls, aiBefore + (adjustText ? 1 : 0));
        if (!adjustText) {
          assert.equal(generatedTexts.at(-1), original);
          assert.equal(generatedSettings.at(-1), undefined);
        } else if (version === "v4") {
          assert.ok(!generatedTexts.at(-1)!.includes("<break"));
          assert.match(
            generatedTexts.at(-1)!,
            /^\[Calm, conversational delivery, relaxed pace\]\n/,
          );
          assert.match(generatedTexts.at(-1)!, /agora\. \[short pause\] Vamos/);
          assert.deepEqual(
            generatedTexts
              .at(-1)!
              .replace(/\[[^\]]+\]/g, "")
              .toLowerCase()
              .match(/[\p{L}\p{M}]+/gu),
            original.toLowerCase().match(/[\p{L}\p{M}]+/gu),
          );
          const audit = (
            await db.query(
              "SELECT adjusted_text,payload FROM jobs WHERE id=$1",
              [queued.id],
            )
          ).rows[0];
          assert.equal(audit.payload.text, original);
          assert.equal(audit.adjusted_text, generatedTexts.at(-1));
          assert.deepEqual(generatedSettings.at(-1), {
            stability: 0.45,
            similarity: 0.75,
          });
        } else assert.match(generatedTexts.at(-1)!, /<break time="0.25s" \/>/);
        const listed = (await (await request("/jobs")).json()).find(
          (item: { id: string }) => item.id === queued.id,
        );
        const expectedPreview = !adjustText
          ? original
          : version === "v4"
            ? "Olha eu entendo o que você está dizendo agora. Vamos pensar numa solução juntos e depois a gente conversa com calma sobre os próximos passos."
            : "olha eu entendo o que você está dizendo agora. vamos pensar numa solução juntos e depois a gente conversa com calma sobre os próximos passos.";
        assert.equal(listed.text, expectedPreview.slice(0, 120));
        assert.equal("adjusted_preview" in listed, false);
        assert.equal(remoteCalls, callsBefore + 1);
        const audio = await request(`/jobs/${queued.id}/audio?download=1`);
        assert.equal(audio.status, 200);
        assert.equal(
          Buffer.from(await audio.arrayBuffer())
            .subarray(0, 4)
            .toString(),
          "OggS",
        );
      }
    const key = randomUUID(),
      body = { voiceId: voice.voice_id, text: "Texto curto" };
    const first = await request("/generations", {
      method: "POST",
      headers: { "idempotency-key": key },
      body: JSON.stringify(body),
    });
    assert.equal(first.status, 202);
    const job = await first.json();
    assert.equal(
      (
        await (
          await request("/generations", {
            method: "POST",
            headers: { "idempotency-key": key },
            body: JSON.stringify({ ...body, speechVersion: "v2" }),
          })
        ).json()
      ).id,
      job.id,
    );
    assert.equal(
      (
        await request("/generations", {
          method: "POST",
          headers: { "idempotency-key": key },
          body: JSON.stringify({ ...body, speechVersion: "v4" }),
        })
      ).status,
      409,
    );
    await processJob();
    assert.equal(generatedVersions.at(-1), "v2");
    const callsBefore = remoteCalls;
    for (const value of [["v2", "v4"], "v3", "eleven_v4", true, null])
      assert.equal(
        (
          await request("/generations", {
            method: "POST",
            headers: { "idempotency-key": randomUUID() },
            body: JSON.stringify({ ...body, speechVersion: value }),
          })
        ).status,
        422,
      );
    assert.equal(
      (
        await request("/generations", {
          method: "POST",
          headers: { "idempotency-key": randomUUID() },
          body: JSON.stringify({
            ...body,
            text: "a".repeat(2001),
            speechVersion: "v4",
          }),
        })
      ).status,
      422,
    );
    assert.equal(remoteCalls, callsBefore);
  } finally {
    c.OPENROUTER_API_KEY = previous;
  }
});

test("paid audio survives a local OGG conversion failure and playback converts it without another provider call", async () => {
  const voice = await (await clone("Conversão local")).json();
  await processJob();
  const response = await request("/generations", {
    method: "POST",
    headers: { "idempotency-key": randomUUID() },
    body: JSON.stringify({
      voiceId: voice.voice_id,
      text: "Preserve este áudio.",
      speechVersion: "v4",
    }),
  });
  assert.equal(response.status, 202);
  const queued = await response.json();
  const job = (
    await db.query(
      "UPDATE jobs SET status='processing' WHERE id=$1 RETURNING *",
      [queued.id],
    )
  ).rows[0];
  const before = remoteCalls;
  await runJob(
    db,
    { ...c, FFMPEG_PATH: path.join(root, "missing-ffmpeg") },
    remote,
    job,
  );
  const saved = (
    await db.query("SELECT status,output_path FROM jobs WHERE id=$1", [job.id])
  ).rows[0];
  assert.equal(saved.status, "completed");
  assert.ok(saved.output_path.endsWith(".mp3"));
  assert.deepEqual(await readFile(dataPath(c, saved.output_path)), mp3);
  assert.equal(remoteCalls, before + 1);
  const audio = await request(`/jobs/${job.id}/audio?download=1`);
  assert.equal(audio.status, 200);
  assert.match(audio.headers.get("content-type")!, /audio\/ogg/);
  assert.equal(
    Buffer.from(await audio.arrayBuffer())
      .subarray(0, 4)
      .toString(),
    "OggS",
  );
  assert.equal(remoteCalls, before + 1);
  await assert.rejects(readFile(dataPath(c, saved.output_path)), {
    code: "ENOENT",
  });
});

test("verification blocks generation and can be cleared through documented voice metadata", async () => {
  verifyClone = true;
  const created = await (await clone("Verificar")).json();
  await processJob();
  verifyClone = false;
  const voice = (await (await request("/voices")).json()).find(
    (v: { id: string }) => v.id === created.voice_id,
  );
  assert.equal(voice.status, "verification");
  assert.equal(
    (
      await request("/generations", {
        method: "POST",
        body: JSON.stringify({ voiceId: voice.id, text: "Teste" }),
        headers: { "idempotency-key": randomUUID() },
      })
    ).status,
    409,
  );
  remoteVoices = remoteVoices.map((v) => ({
    ...v,
    voice_verification: { requires_verification: false, is_verified: true },
  }));
  assert.equal((await request("/voices/sync", { method: "POST" })).status, 200);
  assert.equal(
    (await db.query("SELECT status FROM voices WHERE id=$1", [voice.id]))
      .rows[0].status,
    "ready",
  );
});
test("invalid files fail before calling the provider", async () => {
  const created = await (
    await clone("Inválida", randomUUID(), Buffer.from("not audio"))
  ).json();
  const beforeCalls = remoteCalls;
  await processJob();
  assert.equal(remoteCalls, beforeCalls);
  assert.equal(
    (
      await db.query("SELECT status FROM voices WHERE id=$1", [
        created.voice_id,
      ])
    ).rows[0].status,
    "failed",
  );
});
test("videos and audio share one clone request, retaining only extracted audio", async () => {
  const form = new FormData();
  form.set("name", "Referências de vídeos");
  form.append("files", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "voz.wav");
  for (const extension of ["mp4", "mov", "webm"]) {
    const file = path.join(root, `video-reference.${extension}`);
    await promisify(execFile)(c.FFMPEG_PATH, [
      "-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=160x120:r=10:d=1",
      "-i", path.join(root, "fixture.wav"),
      "-map", "0:v:0", "-map", "1:a:0",
      "-c:v", extension === "webm" ? "libvpx" : "mpeg4",
      "-c:a", extension === "webm" ? "libopus" : "aac", "-shortest", "-y", file,
    ], { windowsHide: true });
    form.append("files", new Blob([new Uint8Array(await readFile(file))], { type: extension === "mov" ? "video/quicktime" : `video/${extension}` }), `referencia.${extension}`);
  }
  const key = randomUUID();
  const response = await request("/voices", { method: "POST", body: form, headers: { "idempotency-key": key } });
  assert.equal(response.status, 202);
  const created = await response.json();
  const duplicate = await request("/voices", { method: "POST", body: form, headers: { "idempotency-key": key } });
  assert.equal((await duplicate.json()).id, created.id);
  const beforeCalls = remoteCalls;
  await processJob();
  assert.equal(remoteCalls, beforeCalls + 1);
  assert.equal(lastCloneHashes.length, 4);
  const voice = (await db.query("SELECT status FROM voices WHERE id=$1", [created.voice_id])).rows[0];
  assert.equal(voice.status, "ready");
  const samples = (await db.query("SELECT id,file_name,file_path,duration_seconds FROM voice_samples WHERE voice_id=$1 ORDER BY position", [created.voice_id])).rows;
  assert.deepEqual(samples.map(sample => sample.file_name), ["voz.wav", "referencia.mp4", "referencia.mov", "referencia.webm"]);
  for (const sample of samples) {
    const { stdout } = await promisify(execFile)(c.FFPROBE_PATH, ["-v", "error", "-show_entries", "stream=codec_type,codec_name", "-of", "json", dataPath(c, sample.file_path)], { windowsHide: true });
    assert.deepEqual(JSON.parse(stdout).streams, [{ codec_name: "mp3", codec_type: "audio" }]);
    assert.ok(sample.duration_seconds >= 0.9 && sample.duration_seconds <= 1.2);
    const audio = await request(`/voices/${created.voice_id}/samples/${sample.id}/audio`);
    assert.equal(audio.status, 200);
    assert.match(audio.headers.get("content-type")!, /audio\/mpeg/);
  }
  assert.deepEqual(await readdir(dataPath(c, "uploads")), []);
});

test("silent videos and videos over the duration limit never reach the provider", async () => {
  const silent = path.join(root, "silent.mp4");
  await promisify(execFile)(c.FFMPEG_PATH, ["-v", "error", "-f", "lavfi", "-i", "color=c=black:s=160x120:r=10:d=1", "-an", "-c:v", "mpeg4", "-y", silent], { windowsHide: true });
  for (const [file, config, message] of [
    [silent, c, /não contém uma faixa de áudio/],
    [path.join(root, "video-reference.mp4"), { ...c, MAX_SAMPLE_SECONDS: 0.5 }, /excedem/],
  ] as const) {
    const form = new FormData();
    form.set("name", "Vídeo recusado");
    form.append("files", new Blob([new Uint8Array(await readFile(file))], { type: "video/mp4" }), path.basename(file));
    const response = await request("/voices", { method: "POST", body: form, headers: { "idempotency-key": randomUUID() } });
    assert.equal(response.status, 202);
    const created = await response.json();
    const beforeCalls = remoteCalls;
    await processJob(undefined, config);
    assert.equal(remoteCalls, beforeCalls);
    const job = (await db.query("SELECT status,error FROM jobs WHERE id=$1", [created.id])).rows[0];
    assert.equal(job.status, "failed");
    assert.match(job.error, message);
    assert.equal((await db.query("SELECT status FROM voices WHERE id=$1", [created.voice_id])).rows[0].status, "failed");
    assert.deepEqual(await readdir(dataPath(c, "uploads")), []);
  }
});

test("network interruption and restart preserve uncertain jobs without automatic retries", async () => {
  const created = await (await clone("Interrompida")).json();
  loseConnection = true;
  const beforeCalls = remoteCalls;
  await processJob();
  loseConnection = false;
  const row = (
    await db.query("SELECT status FROM jobs WHERE id=$1", [created.id])
  ).rows[0];
  assert.equal(row.status, "uncertain");
  assert.equal(remoteCalls, beforeCalls + 1);
  await recover(db);
  assert.equal(
    (await db.query("SELECT id FROM jobs WHERE status='pending'")).rows.length,
    0,
  );
  const other = await (await clone("Reinício")).json();
  await db.query("UPDATE jobs SET status='processing' WHERE id=$1", [other.id]);
  await recover(db);
  assert.equal(
    (await db.query("SELECT status FROM jobs WHERE id=$1", [other.id])).rows[0]
      .status,
    "uncertain",
  );
  assert.equal(
    (await db.query("SELECT status FROM voices WHERE id=$1", [other.voice_id]))
      .rows[0].status,
    "uncertain",
  );
});
test("file path traversal, text limits and invalid clone names are rejected", async () => {
  const originalFiles = (await readdir(dataPath(c, "uploads"))).length;
  assert.throws(() => dataPath(c, "../outside.mp3"), AppError);
  assert.equal(
    (
      await request("/generations", {
        method: "POST",
        body: JSON.stringify({
          voiceId: randomUUID(),
          text: "a".repeat(10001),
        }),
        headers: { "idempotency-key": randomUUID() },
      })
    ).status,
    422,
  );
  const body = new FormData();
  body.set("name", "");
  body.append("files", new Blob([new Uint8Array(wav)]), "voz.wav");
  assert.equal(
    (
      await request("/voices", {
        method: "POST",
        body,
        headers: { "idempotency-key": randomUUID() },
      })
    ).status,
    422,
  );
  assert.equal((await readdir(dataPath(c, "uploads"))).length, originalFiles);
});
test(
  "chunked uploads enforce the total size limit during streaming",
  { timeout: 10000 },
  async () => {
    const originalLimit = c.MAX_TOTAL_MB;
    const originalFiles = (await readdir(dataPath(c, "uploads"))).length;
    c.MAX_TOTAL_MB = 0.001;
    try {
      const boundary = "vox-test-boundary";
      const prefix = `--${boundary}\r\nContent-Disposition: form-data; name="name"\r\n\r\nGrande\r\n--${boundary}\r\nContent-Disposition: form-data; name="consent"\r\n\r\ntrue\r\n--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="large.wav"\r\nContent-Type: audio/wav\r\n\r\n`;
      const status = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          base + "/api/voices",
          {
            method: "POST",
            headers: {
              origin: c.APP_ORIGIN,
              cookie,
              "x-csrf-token": csrf,
              "idempotency-key": randomUUID(),
              "content-type": "multipart/form-data; boundary=" + boundary,
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode!));
          },
        );
        req.on("error", reject);
        req.write(prefix);
        req.write(Buffer.alloc(4096));
        req.end(`\r\n--${boundary}--\r\n`);
      });
      assert.equal(status, 413);
      // Stream errors can reach Multer before the write stream's asynchronous
      // cleanup finishes. Verify that it settles without leaving an orphan.
      for (let attempt = 0; attempt < 50; attempt++) {
        if ((await readdir(dataPath(c, "uploads"))).length === originalFiles)
          break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(
        (await readdir(dataPath(c, "uploads"))).length,
        originalFiles,
      );
    } finally {
      c.MAX_TOTAL_MB = originalLimit;
    }
  },
);

test("Railway login accepts configured public origins and rate limits by the nearest forwarded client", async () => {
  const deployed = parseConfig({
    NODE_ENV: "development",
    APP_ORIGIN: "https://voz.example.com/",
    RAILWAY_PUBLIC_DOMAIN: "clonevoz-production.up.railway.app",
    DATABASE_URL: "test",
    ADMIN_PASSWORD: "senha-railway",
    ELEVENLABS_API_KEY: "test-key",
  });
  const app = createApp(db, deployed, remote);
  assert.equal(app.get("trust proxy"), 1);
  const proxyServer = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => proxyServer.once("listening", resolve));
  const url =
    "http://127.0.0.1:" + (proxyServer.address() as { port: number }).port;
  const login = (origin: string, ip: string, password = "senha-railway") =>
    fetch(url + "/api/admin/login", {
      method: "POST",
      headers: {
        origin,
        "x-forwarded-for": ip,
        "x-forwarded-proto": "https",
        "x-forwarded-host": new URL(origin).host,
        "content-type": "application/json",
      },
      body: JSON.stringify({ password }),
    });
  try {
    assert.equal(
      (await login("https://evil.example", "198.51.100.20")).status,
      403,
    );
    const accepted = await login(
      "https://clonevoz-production.up.railway.app",
      "198.51.100.21",
    );
    assert.equal(accepted.status, 200);
    assert.match(accepted.headers.get("set-cookie")!, /; Secure/);
    const sessionCookie = accepted.headers.get("set-cookie")!.split(";")[0];
    const sessionCsrf = (await accepted.json()).csrf;
    const logout = await fetch(url + "/api/logout", {
      method: "POST",
      headers: {
        origin: "https://voz.example.com",
        cookie: sessionCookie,
        "x-csrf-token": sessionCsrf,
        "x-forwarded-for": "198.51.100.21",
        "x-forwarded-proto": "https",
      },
    });
    assert.equal(logout.status, 204);
    for (let i = 0; i < 10; i++)
      assert.equal(
        (
          await login(
            "https://voz.example.com",
            `192.0.2.${i + 1}, 198.51.100.10`,
            "errada",
          )
        ).status,
        401,
      );
    assert.equal(
      (await login("https://voz.example.com", "192.0.2.100, 198.51.100.10"))
        .status,
      429,
    );
    assert.equal(
      (await login("https://voz.example.com", "198.51.100.11")).status,
      200,
    );
  } finally {
    await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
  }
});

test("sessions expire, logout invalidates credentials and passwords use salted scrypt", async () => {
  const hash = await passwordHash("senha-teste");
  assert.equal(await verifyPassword("senha-teste", hash), true);
  assert.equal(await verifyPassword("outra-senha", hash), false);
  assert.notEqual(await passwordHash("senha-teste"), hash);
  assert.equal((await request("/logout", { method: "POST" })).status, 204);
  assert.equal((await request("/session")).status, 401);
  const login = await request("/login", {
    method: "POST",
    body: JSON.stringify({ password: "uma-senha-segura-123" }),
  });
  cookie = login.headers.get("set-cookie")!.split(";")[0];
  csrf = (await login.json()).csrf;
  await db.query("UPDATE sessions SET expires_at=now()-interval '1 second'");
  assert.equal((await request("/session")).status, 401);
});
test("PostgreSQL data survives closing and reopening the database", async () => {
  const directory = path.join(root, "persistent-db");
  const a = await testDb(directory);
  const vid = randomUUID();
  await a.db.query(
    "INSERT INTO voices(id,name,elevenlabs_id,status) VALUES($1,'Voz salva','remote-persistent','ready')",
    [vid],
  );
  await a.engine.close();
  const b = await testDb(directory);
  assert.equal(
    (await b.db.query("SELECT elevenlabs_id FROM voices WHERE id=$1", [vid]))
      .rows[0].elevenlabs_id,
    "remote-persistent",
  );
  await b.engine.close();
});

test("migration retains an existing voice preview and legacy references can be recovered without recloning", async () => {
  const legacy = await testDb();
  const voiceId = randomUUID(),
    oldPath = `samples/${voiceId}-0.mp3`;
  try {
    await legacy.engine.exec(
      "DROP TABLE talking_photo_jobs, environment_jobs, video_preferences, video_jobs, zap_recordings, zap_contact_redirects, zap_public_preview_repairs, zap_public_previews, zap_messages, zap_previews, zap_contacts, zap_auth, zap_preferences; DELETE FROM schema_migrations WHERE version BETWEEN 6 AND 29; ALTER TABLE jobs DROP COLUMN speech_version; DELETE FROM schema_migrations WHERE version=5; ALTER TABLE voices DROP COLUMN owner_id; ALTER TABLE sessions DROP CONSTRAINT session_identity; ALTER TABLE sessions DROP COLUMN role; ALTER TABLE sessions DROP COLUMN user_id; ALTER TABLE sessions DROP COLUMN admin_version; DROP TABLE users; DELETE FROM schema_migrations WHERE version=4; DROP TABLE voice_samples; ALTER TABLE jobs DROP COLUMN duration_seconds; ALTER TABLE jobs DROP COLUMN deleted_at; ALTER TABLE voices DROP COLUMN adjust_text; ALTER TABLE jobs DROP COLUMN adjust_text; ALTER TABLE jobs DROP COLUMN adjustment_status; ALTER TABLE jobs DROP COLUMN adjusted_text; ALTER TABLE jobs DROP COLUMN adjustment_model; DELETE FROM schema_migrations WHERE version IN (2,3);",
    );
    await writeFile(dataPath(c, oldPath), mp3);
    await legacy.db.query(
      "INSERT INTO voices(id,name,status,elevenlabs_id,sample_path,duration_seconds) VALUES($1,'Antiga','ready','old-remote',$2,2)",
      [voiceId, oldPath],
    );
    await legacy.db.query(
      "INSERT INTO sessions(token_hash,csrf,expires_at) VALUES('old-session','old-csrf',now()+interval '1 hour')",
    );
    await migrate(legacy.db);
    assert.equal(
      (await legacy.db.query("SELECT * FROM sessions")).rows.length,
      0,
    );
    assert.equal(
      (
        await legacy.db.query("SELECT owner_id FROM voices WHERE id=$1", [
          voiceId,
        ])
      ).rows[0].owner_id,
      null,
    );
    await migrate(legacy.db);
    assert.equal(
      (
        await legacy.db.query("SELECT adjust_text FROM voices WHERE id=$1", [
          voiceId,
        ])
      ).rows[0].adjust_text,
      false,
    );
    const samples = (
      await legacy.db.query("SELECT * FROM voice_samples WHERE voice_id=$1", [
        voiceId,
      ])
    ).rows;
    assert.equal(samples.length, 1);
    assert.equal(samples[0].file_path, oldPath);
    assert.equal(samples[0].duration_seconds, null);
    const calls: string[] = [];
    const provider = new ElevenLabs("test-key", async (url, init) => {
      assert.equal(init?.method, "GET");
      calls.push(String(url));
      return new Response(new Uint8Array(mp3), {
        headers: { "content-type": "audio/mpeg" },
      });
    });
    const result = await recoverLegacySamples(legacy.db, c, provider, [
      {
        voice_id: "old-remote",
        name: "Antiga",
        category: "cloned",
        samples: [
          { sample_id: "first", file_name: "original-1.mp3" },
          { sample_id: "second", file_name: "original-2.mp3" },
        ],
      },
    ]);
    assert.equal(result.restored, 2);
    assert.equal(result.failed, 0);
    assert.deepEqual(calls, [
      "https://api.elevenlabs.io/v1/voices/old-remote/samples/first/audio",
      "https://api.elevenlabs.io/v1/voices/old-remote/samples/second/audio",
    ]);
    const recovered = (
      await legacy.db.query(
        "SELECT * FROM voice_samples WHERE voice_id=$1 ORDER BY position",
        [voiceId],
      )
    ).rows;
    assert.equal(recovered.length, 2);
    assert.ok(recovered.every((s) => s.duration_seconds > 0));
    for (const sample of recovered)
      assert.ok((await readFile(dataPath(c, sample.file_path))).length > 1000);
    await assert.rejects(readFile(dataPath(c, oldPath)), { code: "ENOENT" });
    assert.equal(
      (await recoverLegacySamples(legacy.db, c, provider, [])).restored,
      0,
    );
  } finally {
    await legacy.engine.close();
  }
});
test("missing audio files return 404 and safe storage diagnostics; existing files support ranges", async () => {
  const login = await request("/login", {
    method: "POST",
    body: JSON.stringify({ password: "uma-senha-segura-123" }),
  });
  assert.equal(login.status, 200);
  cookie = login.headers.get("set-cookie")!.split(";")[0];
  csrf = (await login.json()).csrf;
  const voiceId = randomUUID(),
    jobId = randomUUID(),
    sampleId = randomUUID();
  const sample = `samples/${voiceId}-diagnostic.mp3`,
    output = `outputs/${jobId}.mp3`;
  await db.query(
    "INSERT INTO voices(id,name,status,sample_path,owner_id) VALUES($1,'Diagnóstico','ready',$2,$3)",
    [voiceId, sample, testUserId],
  );
  await db.query(
    "INSERT INTO voice_samples(id,voice_id,position,file_name,file_path) VALUES($1,$2,0,'Referência',$3)",
    [sampleId, voiceId, sample],
  );
  await db.query(
    "INSERT INTO jobs(id,kind,voice_id,status,payload,request_key,fingerprint,output_path) VALUES($1,'generate',$2,'completed','{}',$3,'diagnostic',$4)",
    [jobId, voiceId, randomUUID(), output],
  );
  await writeFile(dataPath(c, sample), mp3);
  await writeFile(dataPath(c, output), mp3);
  const endpoints = [
    `/voices/${voiceId}/sample`,
    `/voices/${voiceId}/samples/${sampleId}/audio`,
    `/jobs/${jobId}/audio`,
    `/jobs/${jobId}/audio?download=1`,
  ];
  for (const endpoint of endpoints) {
    const res = await request(endpoint, { headers: { range: "bytes=0-99" } });
    assert.equal(res.status, 206);
    assert.equal((await res.arrayBuffer()).byteLength, 100);
  }
  await rm(dataPath(c, sample));
  const currentOutput = (
    await db.query("SELECT output_path FROM jobs WHERE id=$1", [jobId])
  ).rows[0].output_path;
  await rm(dataPath(c, currentOutput));
  const logs: string[] = [],
    originalError = console.error;
  console.error = (message: string) => {
    logs.push(message);
  };
  try {
    for (const endpoint of endpoints) {
      const res = await request(endpoint);
      assert.equal(res.status, 404);
      assert.match((await res.json()).error, /não disponível para recuperação/);
    }
  } finally {
    console.error = originalError;
  }
  assert.equal(logs.length, 2);
  for (const log of logs) {
    const detail = JSON.parse(log);
    assert.equal(detail.event, "audio_recovery_failed");
    assert.equal(detail.status, 404);
    assert.equal(log.includes(c.ELEVENLABS_API_KEY), false);
    assert.equal(log.includes(cookie), false);
  }
});

test("provider pagination follows tokens and handles API limits without retrying", async () => {
  let calls = 0;
  const client = new ElevenLabs("key", async (url) => {
    calls++;
    const u = new URL(String(url));
    assert.equal(u.pathname, "/v2/voices");
    if (calls === 1)
      return Response.json({
        voices: [{ voice_id: "a" }],
        has_more: true,
        next_page_token: "next",
      });
    assert.equal(u.searchParams.get("next_page_token"), "next");
    return Response.json({ voices: [{ voice_id: "b" }], has_more: false });
  });
  assert.equal((await client.voices()).length, 2);
  assert.equal(calls, 2);
  let attempts = 0;
  const limited = new ElevenLabs("key", async () => {
    attempts++;
    return new Response("", { status: 429 });
  });
  await assert.rejects(
    () => limited.generate("voice", "texto", path.join(root, "unused.mp3")),
    (e: unknown) => e instanceof AppError && !e.uncertain,
  );
  assert.equal(attempts, 1);
});
