import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { testDb } from './helpers.js';
import { parseConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { ElevenLabs } from '../server/elevenlabs.js';
import { newSession, cookieName } from '../server/auth.js';
import { Zap } from '../server/zap.js';

test('legacy demo playback backfills database audio, survives missing files, preserves ranges and never synthesizes', async () => {
  const { db, engine } = await testDb();
  const root = await mkdtemp(path.join(tmpdir(), 'zap-old-audio-'));
  const config = parseConfig({ DATABASE_URL: 'test', ADMIN_PASSWORD: 'admin', APP_ORIGIN: 'http://localhost', DATA_DIR: root, ELEVENLABS_API_KEY: 'test' });
  const owner = randomUUID(), other = randomUUID(), id = randomUUID(), missingId = randomUUID();
  for (const [uid, name] of [[owner, 'old-audio-a'], [other, 'old-audio-b']]) await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$3,$4)', [uid, name, name, 'unused']);
  const relative = `zap/${owner}/preview-${id}.ogg`, bytes = Buffer.from('OggS preserved original demonstration bytes');
  await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
  await writeFile(path.join(root, relative), bytes);
  for (const [previewId, voice, file] of [[id, 'legacy', relative], [missingId, 'missing', `zap/${owner}/preview-${missingId}.ogg`]]) {
    await db.query('INSERT INTO zap_previews(id,owner_id,voice_id,audio_path) VALUES($1,$2,$3,$4)', [previewId, owner, voice, file]);
  }
  let providerCalls = 0;
  const provider = new ElevenLabs('test', async () => { providerCalls++; throw new Error('Playback must not contact provider'); });
  const zap = new Zap(db, config, provider);
  zap.synthesize = async () => assert.fail('Playback must never synthesize');
  const a = await newSession(db, { role: 'user', userId: owner }), b = await newSession(db, { role: 'user', userId: other });
  const server = createApp(db, config, provider, () => true, zap).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/zap/previews`;
  const request = (session: typeof a, previewId = id, range?: string, method = 'GET') => fetch(`${base}/${previewId}/audio`, { method, headers: { cookie: `${cookieName}=${session.token}`, ...(range ? { range } : {}) } });
  try {
    const first = await request(a);
    assert.equal(first.status, 200); assert.equal(first.headers.get('content-type'), 'audio/ogg');
    assert.deepEqual(Buffer.from(await first.arrayBuffer()), bytes);
    const saved = (await db.query('SELECT audio_data FROM zap_previews WHERE id=$1', [id])).rows[0];
    assert.deepEqual(Buffer.from(saved.audio_data), bytes);
    await rm(path.join(root, relative));
    const restored = await request(a);
    assert.equal(restored.status, 200); assert.deepEqual(Buffer.from(await restored.arrayBuffer()), bytes);
    const partial = await request(a, id, 'bytes=0-3');
    assert.equal(partial.status, 206); assert.equal(partial.headers.get('content-range'), `bytes 0-3/${bytes.length}`);
    assert.deepEqual(Buffer.from(await partial.arrayBuffer()), bytes.subarray(0, 4));
    const suffix = await request(a, id, 'bytes=-5');
    assert.equal(suffix.status, 206); assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), bytes.subarray(-5));
    const invalid = await request(a, id, 'bytes=999999-');
    assert.equal(invalid.status, 416); assert.equal(invalid.headers.get('content-range'), `bytes */${bytes.length}`);
    const head = await request(a, id, undefined, 'HEAD');
    assert.equal(head.status, 200); assert.equal(head.headers.get('content-length'), String(bytes.length));
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    assert.equal((await request(b)).status, 404);
    const missing = await request(a, missingId);
    assert.equal(missing.status, 404); assert.match((await missing.json()).error, /armazenamento/);
    assert.equal(providerCalls, 0);
    assert.equal((await db.query('SELECT audio_data FROM zap_previews WHERE id=$1', [missingId])).rows[0].audio_data, null);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await zap.stop(); await engine.close(); await rm(root, { recursive: true, force: true }); }
});
