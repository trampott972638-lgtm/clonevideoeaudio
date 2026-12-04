import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Server } from "node:http";
import { testDb } from "./helpers.js";
import { parseConfig, type Config } from "../server/config.js";
import { createApp } from "../server/app.js";
import { prepareStorage, dataPath } from "../server/audio.js";
import { ElevenLabs } from "../server/elevenlabs.js";
import { runJob } from "../server/worker.js";
import { migrate } from "../server/db.js";

type Client = { cookie: string; csrf: string };
let root: string,
  c: Config,
  db: Awaited<ReturnType<typeof testDb>>["db"],
  engine: Awaited<ReturnType<typeof testDb>>["engine"],
  server: Server,
  base: string,
  wav: Buffer,
  mp3: Buffer;
let admin: Client, a: Client, b: Client, userA: string, userB: string;
const remoteVoices: Record<string, unknown>[] = [];
let calls = 0;
const provider = new ElevenLabs("fake-key", async (url, init) => {
  calls++;
  const u = new URL(String(url));
  if (init?.body instanceof FormData) {
    const voice_id = "remote-" + randomUUID();
    remoteVoices.push({
      voice_id,
      name: init.body.get("name"),
      description: init.body.get("description"),
      category: "cloned",
      voice_verification: { requires_verification: false, is_verified: true },
    });
    return Response.json({ voice_id, requires_verification: false });
  }
  if (u.pathname === "/v2/voices")
    return Response.json({ voices: remoteVoices, has_more: false });
  if (u.pathname.startsWith("/v1/text-to-speech/"))
    return new Response(new Uint8Array(mp3), {
      headers: { "content-type": "audio/mpeg" },
    });
  if (init?.method === "DELETE") return Response.json({ status: "ok" });
  throw new Error("Unexpected provider operation " + u.pathname);
});
before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "vox-accounts-"));
  c = parseConfig({
    NODE_ENV: "test",
    DATABASE_URL: "test",
    APP_ORIGIN: "http://localhost",
    ADMIN_PASSWORD: "admin-exclusivo",
    ELEVENLABS_API_KEY: "fake-key",
    DATA_DIR: root,
  });
  await prepareStorage(c);
  ({ db, engine } = await testDb());
  const fixture = path.join(root, "voice.wav");
  await promisify(execFile)(c.FFMPEG_PATH, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=1",
    "-y",
    fixture,
  ]);
  await promisify(execFile)(c.FFMPEG_PATH, [
    "-v",
    "error",
    "-i",
    fixture,
    "-y",
    path.join(root, "voice.mp3"),
  ]);
  wav = await readFile(fixture);
  mp3 = await readFile(path.join(root, "voice.mp3"));
  server = createApp(db, c, provider).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
});
after(async () => {
  if (server)
    await new Promise<void>((resolve) => server.close(() => resolve()));
  await engine?.close();
  if (root) await rm(root, { recursive: true, force: true });
});
function request(
  client: Client | undefined,
  endpoint: string,
  method = "GET",
  body?: unknown,
  key?: string,
) {
  return fetch(base + "/api" + endpoint, {
    method,
    headers: {
      origin: c.APP_ORIGIN,
      ...(client ? { cookie: client.cookie, "x-csrf-token": client.csrf } : {}),
      ...(body === undefined || body instanceof FormData
        ? {}
        : { "content-type": "application/json" }),
      ...(key ? { "idempotency-key": key } : {}),
    },
    body:
      body === undefined
        ? undefined
        : body instanceof FormData
          ? body
          : JSON.stringify(body),
  });
}
async function login(endpoint: string, body: unknown): Promise<Client> {
  const response = await request(undefined, endpoint, "POST", body);
  assert.equal(response.status, 200);
  return {
    cookie: response.headers.get("set-cookie")!.split(";")[0],
    csrf: (await response.json()).csrf,
  };
}
async function processNext() {
  const row = (
    await db.query(
      "UPDATE jobs SET status='processing' WHERE id=(SELECT id FROM jobs WHERE status='pending' ORDER BY created_at LIMIT 1) RETURNING *",
    )
  ).rows[0];
  assert.ok(row);
  await runJob(db, c, provider, row);
  return row;
}
function form(name: string) {
  const result = new FormData();
  result.set("name", name);
  result.append(
    "files",
    new Blob([new Uint8Array(wav)], { type: "audio/wav" }),
    "voice.wav",
  );
  return result;
}

test("admin-only credential, CSRF, account creation and hashed passwords", async () => {
  assert.equal((await request(undefined, "/admin/users")).status, 401);
  assert.equal(
    (
      await request(undefined, "/login", "POST", {
        password: "admin-exclusivo",
      })
    ).status,
    422,
  );
  assert.equal(
    (
      await request(undefined, "/login", "POST", {
        username: "admin",
        password: "admin-exclusivo",
      })
    ).status,
    401,
  );
  admin = await login("/admin/login", { password: "admin-exclusivo" });
  assert.match(admin.cookie, /^vox_admin_session_v1=/);
  assert.equal(
    (
      await request(
        {
          ...admin,
          cookie: admin.cookie.replace("vox_admin_session_v1=", "vox_session="),
        },
        "/session",
      )
    ).status,
    401,
  );
  assert.equal((await (await request(admin, "/session")).json()).role, "admin");
  assert.equal((await request(admin, "/voices")).status, 403);
  const withoutCSRF = await fetch(base + "/api/admin/users", {
    method: "POST",
    headers: {
      origin: c.APP_ORIGIN,
      cookie: admin.cookie,
      "content-type": "application/json",
    },
    body: JSON.stringify({ username: "bad", name: "Bad", password: "123" }),
  });
  assert.equal(withoutCSRF.status, 403);
  for (const [username, name, password] of [
    ["alice", "Alice", "alice-password"],
    ["bob", "Bob", "bob-password"],
  ]) {
    const response = await request(admin, "/admin/users", "POST", {
      username,
      name,
      password,
    });
    assert.equal(response.status, 201);
    const user = await response.json();
    assert.equal(user.password_hash, undefined);
    if (username === "alice") userA = user.id;
    else userB = user.id;
  }
  assert.equal(
    (
      await request(admin, "/admin/users", "POST", {
        username: "ALICE",
        name: "Duplicate",
        password: "123",
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await request(admin, "/admin/users", "POST", {
        username: "extra",
        name: "Role injection",
        password: "123",
        role: "admin",
      })
    ).status,
    422,
  );
  const stored = (
    await db.query("SELECT password_hash FROM users WHERE id=$1", [userA])
  ).rows[0].password_hash;
  assert.match(stored, /^scrypt:/);
  assert.ok(!stored.includes("alice-password"));
  a = await login("/login", { username: "ALICE", password: "alice-password" });
  b = await login("/login", { username: "bob", password: "bob-password" });
  for (const client of [a, b])
    assert.equal((await request(client, "/admin/users")).status, 403);
  assert.equal(
    (await request(a, "/admin/users/" + userB, "PATCH", { active: false }))
      .status,
    403,
  );
  assert.equal((await request(a, "/voices")).status, 200);
});

test("two users cannot list, generate, play, download, recover or delete each other’s resources, including guessed idempotency keys", async () => {
  const sharedKey = randomUUID();
  const created = await request(
    a,
    "/voices",
    "POST",
    form("Alice privada"),
    sharedKey,
  );
  assert.equal(created.status, 202);
  const voiceA = await created.json();
  await processNext();
  const same = await request(
    b,
    "/voices",
    "POST",
    form("Alice privada"),
    sharedKey,
  );
  assert.equal(same.status, 409);
  assert.ok(!JSON.stringify(await same.json()).includes(voiceA.voice_id));
  const createdB = await request(
    b,
    "/voices",
    "POST",
    form("Bob privado"),
    randomUUID(),
  );
  assert.equal(createdB.status, 202);
  const voiceB = await createdB.json();
  await processNext();
  const voicesA = await (await request(a, "/voices")).json(),
    voicesB = await (await request(b, "/voices")).json();
  assert.deepEqual(
    voicesA.map((v: { id: string }) => v.id),
    [voiceA.voice_id],
  );
  assert.deepEqual(
    voicesB.map((v: { id: string }) => v.id),
    [voiceB.voice_id],
  );
  const generationKey = randomUUID();
  const generated = await request(
    a,
    "/generations",
    "POST",
    { voiceId: voiceA.voice_id, text: "Áudio privado" },
    generationKey,
  );
  assert.equal(generated.status, 202);
  const audioA = await generated.json();
  await processNext();
  const before = calls;
  for (const [endpoint, method, body, key] of [
    ["/voices/" + voiceA.voice_id + "/sample", "GET", undefined, undefined],
    [
      `/voices/${voiceA.voice_id}/samples/${voicesA[0].samples[0].id}/audio`,
      "GET",
      undefined,
      undefined,
    ],
    ["/jobs/" + audioA.id + "/audio", "GET", undefined, undefined],
    ["/jobs/" + audioA.id + "/audio?download=1", "GET", undefined, undefined],
    ["/jobs/" + audioA.id + "/audio", "DELETE", undefined, undefined],
    ["/voices/" + voiceA.voice_id, "DELETE", undefined, randomUUID()],
    [
      "/generations",
      "POST",
      { voiceId: voiceA.voice_id, text: "Tentativa" },
      randomUUID(),
    ],
  ] as const) {
    const response = await request(b, endpoint, method, body, key);
    assert.equal(response.status, 404, endpoint);
  }
  assert.equal(calls, before);
  const replay = await request(
    b,
    "/generations",
    "POST",
    { voiceId: voiceA.voice_id, text: "Áudio privado" },
    generationKey,
  );
  assert.equal(replay.status, 409);
  assert.ok(!JSON.stringify(await replay.json()).includes(audioA.id));
  assert.equal(
    (await (await request(b, "/jobs")).json()).some(
      (j: { id: string }) => j.id === audioA.id,
    ),
    false,
  );
  assert.equal(
    (await request(a, "/jobs/" + audioA.id + "/audio?download=1")).status,
    200,
  );
  // Sync only updates the caller’s voices, even though the provider account is shared.
  await db.query("UPDATE voices SET status='verification' WHERE id=$1", [
    voiceA.voice_id,
  ]);
  const reference = (
    await db.query("SELECT file_path FROM voice_samples WHERE voice_id=$1", [
      voiceA.voice_id,
    ])
  ).rows[0].file_path;
  const referenceBytes = await readFile(dataPath(c, reference));
  await rm(dataPath(c, reference));
  remoteVoices.find(
    (voice) => voice.voice_id === voicesA[0].elevenlabs_id,
  )!.samples = [{ sample_id: "private-reference", file_name: "private.mp3" }];
  const syncCalls = calls;
  assert.equal((await request(b, "/voices/sync", "POST")).status, 200);
  assert.equal(
    calls,
    syncCalls + 1,
    "sync must not attempt to download another user’s missing sample",
  );
  await writeFile(dataPath(c, reference), referenceBytes);
  assert.equal(
    (await db.query("SELECT status FROM voices WHERE id=$1", [voiceA.voice_id]))
      .rows[0].status,
    "verification",
  );
  assert.equal((await request(a, "/voices/sync", "POST")).status, 200);
  assert.equal(
    (await db.query("SELECT status FROM voices WHERE id=$1", [voiceA.voice_id]))
      .rows[0].status,
    "ready",
  );
  // An unknown client-supplied owner cannot redirect a clone into another library.
  const spoof = form("Dono forjado");
  spoof.set("owner_id", userA);
  const forged = await request(b, "/voices", "POST", spoof, randomUUID());
  assert.equal(forged.status, 202);
  const forgedVoice = await forged.json();
  await processNext();
  assert.equal(
    (
      await db.query("SELECT owner_id FROM voices WHERE id=$1", [
        forgedVoice.voice_id,
      ])
    ).rows[0].owner_id,
    userB,
  );
  assert.equal((await readdir(dataPath(c, "uploads"))).length, 0);
});

test("blocking, reactivation and password reset revoke sessions without deleting voices", async () => {
  assert.equal(
    (await request(admin, "/admin/users/" + userA, "PATCH", { active: false }))
      .status,
    200,
  );
  assert.equal((await request(a, "/voices")).status, 401);
  assert.equal(
    (
      await request(undefined, "/login", "POST", {
        username: "alice",
        password: "alice-password",
      })
    ).status,
    401,
  );
  assert.equal(
    (await request(admin, "/admin/users/" + userA, "PATCH", { active: true }))
      .status,
    200,
  );
  assert.equal((await request(a, "/session")).status, 401);
  a = await login("/login", { username: "alice", password: "alice-password" });
  assert.equal(
    (
      await request(admin, "/admin/users/" + userA, "PATCH", {
        password: "new-alice",
      })
    ).status,
    200,
  );
  assert.equal((await request(a, "/session")).status, 401);
  assert.equal(
    (
      await request(undefined, "/login", "POST", {
        username: "alice",
        password: "alice-password",
      })
    ).status,
    401,
  );
  a = await login("/login", { username: "alice", password: "new-alice" });
  assert.equal((await (await request(a, "/voices")).json()).length, 1);
});

test("legacy records stay quarantined until explicit admin assignment, which moves each voice exactly once", async () => {
  const voiceId = randomUUID(),
    jobId = randomUUID();
  await db.query(
    "INSERT INTO voices(id,name,status,elevenlabs_id,sample_path) VALUES($1,'Anterior','ready','legacy-provider',$2)",
    [voiceId, `samples/${voiceId}.mp3`],
  );
  await writeFile(dataPath(c, `samples/${voiceId}.mp3`), mp3);
  await db.query(
    "INSERT INTO jobs(id,kind,voice_id,status,payload,request_key,fingerprint,output_path) VALUES($1,'generate',$2,'completed','{}',$3,'legacy',$4)",
    [jobId, voiceId, randomUUID(), `outputs/${jobId}.mp3`],
  );
  await writeFile(dataPath(c, `outputs/${jobId}.mp3`), mp3);
  await migrate(db);
  await migrate(db);
  for (const client of [a, b]) {
    assert.equal(
      (await request(client, `/voices/${voiceId}/sample`)).status,
      404,
    );
    assert.equal((await request(client, `/jobs/${jobId}/audio`)).status, 404);
    assert.equal(
      (await request(client, `/admin/users/${userA}/claim-legacy`, "POST"))
        .status,
      403,
    );
  }
  const summary = await (await request(admin, "/admin/users")).json();
  assert.equal(summary.legacy.voices, 1);
  assert.equal(summary.legacy.audios, 1);
  const assigned = await request(
    admin,
    `/admin/users/${userA}/claim-legacy`,
    "POST",
  );
  assert.equal(assigned.status, 200);
  assert.equal((await assigned.json()).assignedVoices, 1);
  assert.equal((await request(a, `/voices/${voiceId}/sample`)).status, 200);
  assert.equal(
    (await request(a, `/jobs/${jobId}/audio?download=1`)).status,
    200,
  );
  assert.equal((await request(b, `/jobs/${jobId}/audio`)).status, 404);
  assert.equal(
    (
      await (
        await request(admin, `/admin/users/${userB}/claim-legacy`, "POST")
      ).json()
    ).assignedVoices,
    0,
  );
  assert.equal(
    (await db.query("SELECT owner_id FROM voices WHERE id=$1", [voiceId]))
      .rows[0].owner_id,
    userA,
  );
  const output = (
    await db.query("SELECT output_path FROM jobs WHERE id=$1", [jobId])
  ).rows[0].output_path;
  assert.ok((await readFile(dataPath(c, output))).length > 0);
});
