import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Server } from "node:http";
import { testDb } from "./helpers.js";
import { parseConfig, type Config } from "../server/config.js";
import { prepareStorage, dataPath } from "../server/audio.js";
import { ElevenLabs } from "../server/elevenlabs.js";
import { AudioRecovery, audioExists } from "../server/audio-recovery.js";
import { createApp } from "../server/app.js";
import { AppError } from "../server/errors.js";
import { passwordHash } from "../server/auth.js";
const ownerId = randomUUID();

let root: string,
  c: Config,
  db: Awaited<ReturnType<typeof testDb>>["db"],
  engine: Awaited<ReturnType<typeof testDb>>["engine"],
  mp3: Buffer;
before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "vox-recovery-"));
  c = parseConfig({
    NODE_ENV: "test",
    DATABASE_URL: "test",
    APP_ORIGIN: "http://localhost",
    ADMIN_PASSWORD: "123",
    ELEVENLABS_API_KEY: "test-key",
    DATA_DIR: root,
  });
  await prepareStorage(c);
  ({ db, engine } = await testDb());
  await db.query(
    "INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$3,$4)",
    [ownerId, "recovery", "Recovery", await passwordHash("123")],
  );
  const fixture = path.join(root, "fixture.mp3");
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
  mp3 = await readFile(fixture);
});
after(async () => {
  await engine.close();
  await rm(root, { recursive: true, force: true });
});
async function voice(samples = 1) {
  const id = randomUUID(),
    remote = "remote-" + id;
  await db.query(
    "INSERT INTO voices(id,name,status,elevenlabs_id,sample_path,owner_id) VALUES($1,'Recuperar','ready',$2,$3,$4)",
    [id, remote, `samples/${id}-0.mp3`, ownerId],
  );
  const refs = [];
  for (let position = 0; position < samples; position++) {
    const sampleId = randomUUID(),
      file = `samples/${id}-${position}.mp3`;
    await db.query(
      "INSERT INTO voice_samples(id,voice_id,position,file_name,file_path) VALUES($1,$2,$3,$4,$5)",
      [sampleId, id, position, `referência-${position + 1}.mp3`, file],
    );
    refs.push({ id: sampleId, file });
  }
  return { id, remote, refs };
}
async function job(text = "oi como você tá", adjusted?: string) {
  const v = await voice(),
    id = randomUUID(),
    file = `outputs/${id}.mp3`;
  await db.query(
    "INSERT INTO jobs(id,kind,voice_id,status,payload,request_key,fingerprint,output_path,finished_at,adjusted_text) VALUES($1,'generate',$2,'completed',$3,$4,'restore',$5,now(),$6)",
    [id, v.id, JSON.stringify({ text }), randomUUID(), file, adjusted || null],
  );
  return { id, file, voice: v, text: adjusted || text };
}
function item(j: Awaited<ReturnType<typeof job>>, id = "history-1") {
  return {
    history_item_id: id,
    voice_id: j.voice.remote,
    model_id: "eleven_multilingual_v2",
    source: "TTS",
    text: j.text,
    date_unix: Math.floor(Date.now() / 1000),
  };
}
test("missing modern samples restore all references through authenticated playback, preserving IDs and byte ranges", async () => {
  const v = await voice(2),
    calls: string[] = [];
  const api = new ElevenLabs("test-key", async (url, init) => {
    const u = new URL(String(url));
    calls.push(u.pathname);
    assert.equal(init?.method, "GET");
    assert.equal(new Headers(init?.headers).get("xi-api-key"), "test-key");
    if (u.pathname === `/v1/voices/${v.remote}`)
      return Response.json({
        voice_id: v.remote,
        samples: [
          { sample_id: "a", file_name: "a.mp3" },
          { sample_id: "b", file_name: "b.mp3" },
        ],
      });
    assert.match(u.pathname, /\/samples\/[ab]\/audio$/);
    return new Response(new Uint8Array(mp3), {
      headers: { "content-type": "audio/mpeg" },
    });
  });
  const server = createApp(db, c, api).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const base =
    "http://127.0.0.1:" + (server.address() as { port: number }).port;
  try {
    const unauth = await fetch(
      `${base}/api/voices/${v.id}/samples/${v.refs[0].id}/audio`,
    );
    assert.equal(unauth.status, 401);
    assert.equal(calls.length, 0);
    const login = await fetch(base + "/api/login", {
      method: "POST",
      headers: { origin: c.APP_ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ username: "recovery", password: "123" }),
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    const get = (sampleId: string) =>
      fetch(`${base}/api/voices/${v.id}/samples/${sampleId}/audio`, {
        headers: { cookie, range: "bytes=0-99" },
      });
    const responses = await Promise.all([
      get(v.refs[0].id),
      get(v.refs[1].id),
      get(v.refs[0].id),
    ]);
    for (const res of responses) {
      assert.equal(res.status, 206);
      assert.equal((await res.arrayBuffer()).byteLength, 100);
    }
    assert.equal(calls.length, 3);
    const again = await get(v.refs[1].id);
    assert.equal(again.status, 206);
    await again.arrayBuffer();
    assert.equal(calls.length, 3);
    const references = (
      await db.query(
        "SELECT * FROM voice_samples WHERE voice_id=$1 ORDER BY position",
        [v.id],
      )
    ).rows;
    assert.deepEqual(
      references.map((r) => r.id),
      v.refs.map((r) => r.id),
    );
    for (const reference of references) {
      assert.equal(await audioExists(c, reference.file_path), true);
      assert.ok(reference.duration_seconds > 0);
    }
    // A later repair must not delete newly restored files when cleaning up the
    // previous recovery; sample URLs must remain stable on every repair.
    await rm(dataPath(c, references[0].file_path));
    const repairedAgain = await get(v.refs[0].id);
    assert.equal(repairedAgain.status, 206);
    await repairedAgain.arrayBuffer();
    assert.equal(calls.length, 6);
    const finalReferences = (
      await db.query(
        "SELECT id,file_path FROM voice_samples WHERE voice_id=$1 ORDER BY position",
        [v.id],
      )
    ).rows;
    assert.deepEqual(
      finalReferences.map((reference) => reference.id),
      v.refs.map((reference) => reference.id),
    );
    for (const reference of finalReferences)
      assert.equal(await audioExists(c, reference.file_path), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
test("missing generated audio is downloaded once from matching history, retaining original text and generation status", async () => {
  const j = await job("oi como você tá", "oi, como você tá?"),
    calls: string[] = [];
  const api = new ElevenLabs("test-key", async (url, init) => {
    assert.equal(init?.method, "GET");
    const u = new URL(String(url));
    calls.push(u.pathname);
    if (u.pathname === "/v1/history") {
      assert.equal(u.searchParams.get("voice_id"), j.voice.remote);
      assert.equal(u.searchParams.get("source"), "TTS");
      return Response.json({
        history: [
          item(j),
          { ...item(j, "wrong-voice"), voice_id: "another" },
          { ...item(j, "wrong-text"), text: "oi tudo bem" },
        ],
        has_more: false,
      });
    }
    assert.equal(u.pathname, "/v1/history/history-1/audio");
    return new Response(new Uint8Array(mp3), {
      headers: { "content-type": "audio/mpeg" },
    });
  });
  const recovery = new AudioRecovery(db, c, api);
  await Promise.all([
    recovery.output(j.id, j.file),
    recovery.output(j.id, j.file),
  ]);
  assert.equal(calls.length, 2);
  assert.deepEqual(await readFile(dataPath(c, j.file)), mp3);
  await recovery.output(j.id, j.file);
  assert.equal(calls.length, 2);
  const saved = (await db.query("SELECT * FROM jobs WHERE id=$1", [j.id]))
    .rows[0];
  assert.equal(saved.payload.text, "oi como você tá");
  assert.equal(saved.status, "completed");
  assert.ok(saved.duration_seconds > 0);
});
test("ambiguous, absent and unauthorized history never triggers paid generation and uses a short failure cooldown", async () => {
  for (const mode of ["ambiguous", "absent", "unauthorized"]) {
    const j = await job(),
      calls: string[] = [];
    const api = new ElevenLabs("test-key", async (url, init) => {
      assert.equal(init?.method, "GET");
      const u = new URL(String(url));
      calls.push(u.pathname);
      assert.equal(u.pathname, "/v1/history");
      return mode === "unauthorized"
        ? new Response("", { status: 403 })
        : Response.json({
            history: mode === "absent" ? [] : [item(j, "a"), item(j, "b")],
            has_more: false,
          });
    });
    const recovery = new AudioRecovery(db, c, api);
    for (let attempt = 0; attempt < 2; attempt++)
      await assert.rejects(
        () => recovery.output(j.id, j.file),
        (e) =>
          e instanceof AppError &&
          (mode === "unauthorized"
            ? e.status === 503 && e.message.includes("Histórico")
            : e.status === 404),
      );
    assert.equal(calls.length, 1);
    assert.equal(await audioExists(c, j.file), false);
  }
});
test("a deleted job cannot be resurrected by an in-flight history download", async () => {
  const j = await job();
  const api = new ElevenLabs("test-key", async (url, init) => {
    assert.equal(init?.method, "GET");
    if (new URL(String(url)).pathname === "/v1/history")
      return Response.json({ history: [item(j)], has_more: false });
    await db.query("UPDATE jobs SET deleted_at=now() WHERE id=$1", [j.id]);
    return new Response(new Uint8Array(mp3), {
      headers: { "content-type": "audio/mpeg" },
    });
  });
  await assert.rejects(
    () => new AudioRecovery(db, c, api).output(j.id, j.file),
    (e) => e instanceof AppError && e.status === 404,
  );
  assert.equal(await audioExists(c, j.file), false);
  assert.equal(
    (await readdir(dataPath(c, "outputs"))).some((name) =>
      name.startsWith(j.id),
    ),
    false,
  );
});
test("available files never call the provider during playback", async () => {
  const j = await job();
  await writeFile(dataPath(c, j.file), mp3);
  let calls = 0;
  const api = new ElevenLabs("test-key", async () => {
    calls++;
    throw new Error("must not call");
  });
  await new AudioRecovery(db, c, api).output(j.id, j.file);
  assert.equal(calls, 0);
});

test("legacy MP3 upgrades to real mono OGG/Opus once without calling the provider", async () => {
  const j = await job();
  await writeFile(dataPath(c, j.file), mp3);
  let calls = 0;
  const api = new ElevenLabs("test-key", async () => {
    calls++;
    throw new Error("must not call");
  });
  const recovery = new AudioRecovery(db, c, api);
  await Promise.all([
    recovery.playableOutput(j.id, j.file),
    recovery.playableOutput(j.id, j.file),
  ]);
  const saved = (
    await db.query(
      "SELECT output_path,duration_seconds FROM jobs WHERE id=$1",
      [j.id],
    )
  ).rows[0];
  assert.ok(saved.output_path.endsWith(".ogg"));
  const bytes = await readFile(dataPath(c, saved.output_path));
  assert.equal(bytes.subarray(0, 4).toString(), "OggS");
  assert.ok(bytes.includes(Buffer.from("OpusHead")));
  const { stdout } = await promisify(execFile)(c.FFPROBE_PATH, [
    "-v",
    "error",
    "-show_entries",
    "stream=codec_name,channels,sample_rate",
    "-of",
    "json",
    dataPath(c, saved.output_path),
  ]);
  const stream = JSON.parse(stdout).streams[0];
  assert.equal(stream.codec_name, "opus");
  assert.equal(stream.channels, 1);
  assert.equal(stream.sample_rate, "48000");
  assert.ok(saved.duration_seconds > 0);
  assert.equal(calls, 0);
  assert.equal(await audioExists(c, j.file), false);
  await recovery.playableOutput(j.id, saved.output_path);
  assert.equal(calls, 0);
});

test("a lost OGG is restored from MP3 history with actual Opus encoding", async () => {
  const j = await job(),
    output = `outputs/${j.id}.ogg`;
  await db.query("UPDATE jobs SET output_path=$2 WHERE id=$1", [j.id, output]);
  const api = new ElevenLabs("test-key", async (url, init) => {
    assert.equal(init?.method, "GET");
    if (new URL(String(url)).pathname === "/v1/history")
      return Response.json({ history: [item(j)], has_more: false });
    return new Response(new Uint8Array(mp3), {
      headers: { "content-type": "audio/mpeg" },
    });
  });
  await new AudioRecovery(db, c, api).playableOutput(j.id, output);
  const bytes = await readFile(dataPath(c, output));
  assert.equal(bytes.subarray(0, 4).toString(), "OggS");
  assert.ok(bytes.includes(Buffer.from("OpusHead")));
});

test("V4 recovery matches a single dialogue turn and selected model, never a different voice or V2 result", async () => {
  const j = await job(),
    output = `outputs/${j.id}.ogg`;
  await db.query(
    "UPDATE jobs SET output_path=$2,speech_version='v4' WHERE id=$1",
    [j.id, output],
  );
  let downloads = 0;
  const api = new ElevenLabs("test-key", async (url, init) => {
    assert.equal(init?.method, "GET");
    const u = new URL(String(url));
    if (u.pathname === "/v1/history") {
      assert.equal(u.searchParams.get("model_id"), "eleven_v4");
      assert.equal(u.searchParams.has("voice_id"), false);
      const base = {
        ...item(j, "v4-match"),
        model_id: "eleven_v4",
        voice_id: null,
        text: null,
        dialogue: [{ voice_id: j.voice.remote, text: j.text }],
      };
      return Response.json({
        has_more: false,
        history: [
          item(j, "wrong-model"),
          {
            ...base,
            history_item_id: "wrong-voice",
            dialogue: [{ voice_id: "foreign-voice", text: j.text }],
          },
          {
            ...base,
            history_item_id: "multiple-turns",
            dialogue: [...base.dialogue, ...base.dialogue],
          },
          base,
        ],
      });
    }
    assert.equal(u.pathname, "/v1/history/v4-match/audio");
    downloads++;
    return new Response(new Uint8Array(mp3), {
      headers: { "content-type": "audio/mpeg" },
    });
  });
  await new AudioRecovery(db, c, api).playableOutput(j.id, output);
  const bytes = await readFile(dataPath(c, output));
  assert.equal(bytes.subarray(0, 4).toString(), "OggS");
  assert.equal(downloads, 1);
});
