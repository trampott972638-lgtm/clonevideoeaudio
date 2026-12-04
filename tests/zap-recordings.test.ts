import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { testDb } from './helpers.js';
import { Zap } from '../server/zap.js';
import { parseConfig } from '../server/config.js';
import { ElevenLabs } from '../server/elevenlabs.js';
import { AppError } from '../server/errors.js';
import { createApp } from '../server/app.js';
import { newSession, cookieName } from '../server/auth.js';

test('Voice Changer sends audio directly with the STS model and never retries an uncertain paid request', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'sts-contract-'));
  const input = path.join(root, 'input.ogg'), output = path.join(root, 'output.mp3');
  await writeFile(input, 'original-recording');
  let calls = 0;
  try {
    const provider = new ElevenLabs('private-key', async (url, init) => {
      calls++;
      assert.equal(String(url), 'https://api.elevenlabs.io/v1/voice-changer/selected-voice?output_format=mp3_44100_128');
      assert.equal(init?.method, 'POST');
      assert.equal(new Headers(init?.headers).get('xi-api-key'), 'private-key');
      assert.ok(init?.body instanceof FormData);
      const form = init.body;
      assert.equal(form.get('model_id'), 'eleven_multilingual_sts_v2');
      assert.equal(form.get('file_format'), 'other');
      assert.equal(form.get('remove_background_noise'), 'false');
      assert.equal(form.has('text'), false, 'no transcription, punctuation adjustment or text-to-speech');
      assert.equal(await (form.get('audio') as Blob).text(), 'original-recording');
      assert.equal(JSON.parse(String(form.get('voice_settings'))).speed, 1);
      return new Response('converted-audio', { headers: { 'content-type': 'audio/mpeg' } });
    });
    await provider.convertVoice('selected-voice', input, output);
    assert.equal((await readFile(output)).toString(), 'converted-audio');
    assert.equal(calls, 1);
    let uncertainCalls = 0;
    const interrupted = new ElevenLabs('test', async () => { uncertainCalls++; throw new Error('network interrupted'); });
    await assert.rejects(interrupted.convertVoice('selected-voice', input, path.join(root, 'fail.mp3')), (error: unknown) => error instanceof AppError && error.uncertain);
    assert.equal(uncertainCalls, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('recording conversion is private, durable and idempotent; previews and WhatsApp sends reuse the converted bytes', async () => {
  const { db, engine } = await testDb();
  const root = await mkdtemp(path.join(tmpdir(), 'zap-recordings-'));
  const config = parseConfig({ DATABASE_URL: 'test', ADMIN_PASSWORD: 'admin', APP_ORIGIN: 'http://localhost', DATA_DIR: root, ELEVENLABS_API_KEY: 'test' });
  const wav = path.join(root, 'test.wav'), mp3 = path.join(root, 'test.mp3');
  await promisify(execFile)(config.FFMPEG_PATH, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-y', wav], { windowsHide: true });
  await promisify(execFile)(config.FFMPEG_PATH, ['-v', 'error', '-i', wav, '-y', mp3], { windowsHide: true });
  const source = await readFile(wav), converted = await readFile(mp3), owners = [randomUUID(), randomUUID()];
  for (const [i, owner] of owners.entries()) {
    await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)', [owner, `recording${i}`, 'unused']);
    await db.query("INSERT INTO voices(id,name,status,owner_id,elevenlabs_id) VALUES($1,$2,'ready',$3,$4)", [randomUUID(), `Minha voz ${i}`, owner, `clone-${i}`]);
  }
  const contacts = [randomUUID(), randomUUID(), randomUUID()];
  for (const [i, id] of contacts.entries()) await db.query('INSERT INTO zap_contacts(id,owner_id,name,phone) VALUES($1,$2,$3,$4)', [id, owners[i === 2 ? 1 : 0], `Contato ${i}`, `551199999999${i}`]);
  let conversions = 0, uncertain = false;
  const provider = new ElevenLabs('test', async url => {
    assert.equal(new URL(String(url)).pathname, '/v2/voices');
    return Response.json({ voices: [0, 1].map(i => ({ voice_id: `clone-${i}`, name: `Minha voz ${i}`, category: 'cloned' })), has_more: false });
  });
  provider.convertVoice = async (voice, input, output) => {
    conversions++; assert.equal(voice, 'clone-0');
    assert.equal((await readFile(input)).subarray(0, 4).toString(), 'OggS');
    if (uncertain) throw new AppError(502, 'Interrupted', true);
    await writeFile(output, converted, { flag: 'wx' });
  };
  const zap = new Zap(db, config, provider), sends: Buffer[] = [];
  zap.synthesize = async () => assert.fail('A prepared recording must not use text generation, V4 or AI adjustment');
  zap.connections.status = async () => ({ status: 'connected', code: null });
  zap.connections.ready = async () => {};
  zap.connections.send = async (owner, recipient, file, id) => { assert.equal(owner, owners[0]); assert.equal(recipient, '5511999999990'); sends.push(await readFile(file)); return id!; };
  const sessions = await Promise.all(owners.map(userId => newSession(db, { role: 'user', userId })));
  const server = createApp(db, config, provider, () => true, zap).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/zap`;
  const request = (user: number, endpoint: string, method = 'GET', body?: unknown, key = randomUUID(), extra = {}) => fetch(origin + endpoint, { method, headers: { cookie: `${cookieName}=${sessions[user].token}`, origin: config.APP_ORIGIN, 'x-csrf-token': sessions[user].csrf, 'idempotency-key': key, ...(body instanceof FormData ? {} : { 'content-type': 'application/json' }), ...extra }, body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined });
  const upload = (user = 0, contactId: string | undefined = contacts[0], voice = 'clone-0', bytes: Uint8Array = source, key = randomUUID()) => {
    const form = new FormData(); form.set('audio', new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'audio/wav' }), 'recording.wav'); form.set('voiceId', voice); if (contactId) form.set('contactId', contactId);
    return request(user, '/recordings', 'POST', form, key);
  };
  try {
    const key = randomUUID(), response = await upload(0, contacts[0], 'clone-0', source, key);
    assert.equal(response.status, 202, await response.clone().text());
    const draft = await response.json();
    assert.equal(draft.status, 'pending'); assert.equal(conversions, 0, 'upload does not repeat a paid request');
    assert.equal((await (await upload(0, contacts[0], 'clone-0', source, key)).json()).id, draft.id);
    assert.equal((await upload(0, contacts[0], 'clone-0', Buffer.from('changed'), key)).status, 409);
    assert.equal((await upload(0, contacts[0], 'clone-1')).status, 404);
    assert.equal((await upload(0, contacts[2])).status, 404);
    assert.equal((await upload(0, contacts[0], 'clone-0', Buffer.from('invalid audio'))).status, 422);
    const longWav = path.join(root, 'too-long.wav');
    await promisify(execFile)(config.FFMPEG_PATH, ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=8000:cl=mono', '-t', '301', '-y', longWav], { windowsHide: true });
    assert.equal((await upload(0, contacts[0], 'clone-0', await readFile(longWav))).status, 422, 'duration is checked before paid conversion');
    assert.equal(conversions, 0);
    assert.deepEqual(await readdir(path.join(root, 'uploads')), [], 'temporary uploads are always removed');
    for (const suffix of ['', '/audio', '/audio?original=1']) assert.equal((await request(1, `/recordings/${draft.id}${suffix}`)).status, 404);
    assert.equal((await request(1, `/recordings/${draft.id}`, 'DELETE')).status, 404);
    assert.deepEqual(await (await request(1, '/recordings')).json(), []);
    assert.equal((await request(0, '/messages', 'POST', { contactId: contacts[0], recordingId: draft.id })).status, 409);
    await zap.processNext();
    assert.equal(conversions, 1);
    assert.equal((await (await request(0, `/recordings/${draft.id}`)).json()).status, 'ready');
    const preview = await request(0, `/recordings/${draft.id}/audio`);
    assert.equal(preview.status, 200);
    const prepared = Buffer.from(await preview.arrayBuffer());
    assert.equal(prepared.subarray(0, 4).toString(), 'OggS');
    const range = await request(0, `/recordings/${draft.id}/audio`, 'GET', undefined, randomUUID(), { Range: 'bytes=0-3' });
    assert.equal(range.status, 206); assert.equal(Buffer.from(await range.arrayBuffer()).toString(), 'OggS');
    assert.equal((await (await upload(0, contacts[0], 'clone-0', source, key)).json()).id, draft.id);
    assert.equal(conversions, 1, 'reopening, playback and retrying the upload never convert again');
    await db.query('INSERT INTO zap_preferences(owner_id,voice_id) VALUES($1,$2)', [owners[0], 'a-new-default']);
    assert.equal((await request(0, '/messages', 'POST', { contactId: contacts[1], recordingId: draft.id })).status, 409);
    assert.equal((await request(1, '/messages', 'POST', { contactId: contacts[2], recordingId: draft.id })).status, 404);
    assert.equal((await request(0, '/messages', 'POST', { contactId: contacts[0], recordingId: draft.id, kind: 'text' })).status, 422);
    const sendKey = randomUUID(), body = { contactId: contacts[0], recordingId: draft.id }, queued = await request(0, '/messages', 'POST', body, sendKey);
    assert.equal(queued.status, 202, await queued.clone().text());
    const message = await queued.json();
    assert.equal((await (await request(0, '/messages', 'POST', body, sendKey)).json()).id, message.id);
    assert.equal((await (await request(0, '/messages', 'POST', body)).json()).id, message.id, 'a different request key still cannot send the same recording twice');
    await zap.processNext();
    assert.deepEqual(sends, [prepared]); assert.equal(conversions, 1);
    const sent = (await db.query('SELECT status,voice_id,audio_data,text FROM zap_messages WHERE id=$1', [message.id])).rows[0];
    assert.equal(sent.status, 'sent'); assert.equal(sent.voice_id, 'clone-0'); assert.equal(sent.text, '');
    assert.deepEqual(Buffer.from(sent.audio_data), prepared);
    assert.deepEqual(Buffer.from(await (await request(0, `/recordings/${draft.id}/audio`)).arrayBuffer()), prepared);
    assert.deepEqual(await (await request(0, `/recordings?contactId=${contacts[0]}`)).json(), []);
    assert.equal((await request(0, `/recordings/${draft.id}`, 'DELETE')).status, 409);
    const recoverable = await (await upload(0, contacts[1])).json();
    const query = db.query.bind(db);
    let failSave = true;
    db.query = (async (sql: string, params?: unknown[]) => {
      if (failSave && sql.startsWith("UPDATE zap_recordings SET status='ready'")) { failSave = false; throw new Error('Transient database failure after paid conversion'); }
      return query(sql, params);
    }) as typeof db.query;
    try { await zap.processNext(); } finally { db.query = query as typeof db.query; }
    assert.equal((await (await request(0, `/recordings/${recoverable.id}`)).json()).status, 'ready', 'a completed local result can be restored after a database failure');
    assert.equal(conversions, 2, 'recovery must not request another paid conversion');
    assert.equal((await request(0, `/recordings/${recoverable.id}`, 'DELETE')).status, 204);
    uncertain = true;
    const interrupted = await (await upload()).json();
    await zap.processNext();
    assert.equal((await (await request(0, `/recordings/${interrupted.id}`)).json()).status, 'uncertain');
    assert.equal(await zap.recordings.processNext(), false, 'uncertain conversions must never be retried automatically');
    assert.equal(conversions, 3);
    assert.equal((await request(0, `/recordings/${interrupted.id}`, 'DELETE')).status, 204);
    uncertain = false;
    const pending = await (await upload()).json();
    await db.query("UPDATE zap_recordings SET status='processing' WHERE id=$1", [pending.id]);
    assert.equal((await request(0, `/contacts/${contacts[0]}`, 'DELETE')).status, 409);
    assert.equal((await request(0, `/recordings/${pending.id}`, 'DELETE')).status, 409);
    await db.query("UPDATE zap_recordings SET status='pending' WHERE id=$1", [pending.id]);
    assert.equal((await request(0, `/contacts/${contacts[0]}`, 'DELETE')).status, 204);
    assert.equal((await db.query('SELECT id FROM zap_recordings WHERE id=ANY($1::uuid[])', [[draft.id, pending.id]])).rows.length, 0);
    assert.equal(conversions, 3);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await zap.stop(); await engine.close(); await rm(root, { recursive: true, force: true }); }
});
