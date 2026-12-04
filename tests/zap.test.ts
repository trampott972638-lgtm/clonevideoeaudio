import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { testDb } from './helpers.js';
import { parseConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { ElevenLabs } from '../server/elevenlabs.js';
import { newSession, cookieName } from '../server/auth.js';
import { Zap, ZAP_DEMO } from '../server/zap.js';

test('Zap isolates users, preserves clones, snapshots voice, prevents duplicate sends and records uncertain delivery', async () => {
  const { db, engine } = await testDb();
  const root = await mkdtemp(path.join(tmpdir(), 'zap-test-'));
  const config = parseConfig({ DATABASE_URL: 'test', ADMIN_PASSWORD: 'admin', APP_ORIGIN: 'http://localhost', DATA_DIR: root, ELEVENLABS_API_KEY: 'test', OPENROUTER_API_KEY: 'test' });
  const a = randomUUID(), b = randomUUID();
  for (const [id, name] of [[a, 'a'], [b, 'b']]) await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$3,$4)', [id, name, name, 'unused']);
  for (const [owner, remote] of [[a, 'clone-a'], [b, 'clone-b']]) await db.query("INSERT INTO voices(id,name,status,owner_id,elevenlabs_id) VALUES($1,$2,'ready',$3,$4)", [randomUUID(), remote, owner, remote]);
  const provider = new ElevenLabs('test', async () => Response.json({ voices: [
    { voice_id: 'clone-a', name: 'A', category: 'cloned' }, { voice_id: 'clone-b', name: 'B', category: 'cloned' },
    { voice_id: 'premade', name: 'Pronta', category: 'premade' }, { voice_id: 'external-clone', name: 'Private', category: 'cloned' },
  ], has_more: false }));
  const zap = new Zap(db, config, provider);
  const paired: string[] = [], disconnected: string[] = [], sends: string[] = [];
  zap.connections.status = async () => ({ status: 'connected', code: null });
  zap.connections.ready = async () => {};
  zap.connections.pair = async (owner, phone) => { paired.push(owner + ':' + phone); return { status: 'pairing', code: '12345678' }; };
  zap.connections.disconnect = async owner => { disconnected.push(owner); };
  zap.connections.send = async owner => { sends.push(owner); return 'wa-id'; };
  const synthesis: { voice: string; text: string }[] = [];
  zap.synthesize = async (voice, text, relative) => { synthesis.push({ voice, text }); const out = path.join(root, relative); await mkdir(path.dirname(out), { recursive: true }); await writeFile(out, 'test-audio'); };
  const server = createApp(db, config, provider, () => true, zap).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/zap`;
  const sa = await newSession(db, { role: 'user', userId: a }), sb = await newSession(db, { role: 'user', userId: b });
  const request = (session: typeof sa, endpoint: string, method = 'GET', body?: unknown, key?: string) => fetch(base + endpoint, { method, headers: { cookie: `${cookieName}=${session.token}`, origin: config.APP_ORIGIN, 'x-csrf-token': session.csrf, 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) }, body: body ? JSON.stringify(body) : undefined });
  try {
    assert.deepEqual((await (await request(sa, '/voices')).json()).map((v: { id: string }) => v.id), ['clone-a', 'premade']);
    assert.equal((await request(sb, '/voice', 'PUT', { voiceId: 'clone-a' })).status, 404);
    assert.equal((await request(sa, '/voice', 'PUT', { voiceId: 'clone-a' })).status, 204);
    assert.equal((await (await request(sb, '/state')).json()).voiceId, null);
    await request(sa, '/pair', 'POST', { phone: '+55 (11) 99999-9999' });
    assert.deepEqual(paired, [`${a}:5511999999999`]);
    await request(sb, '/connection', 'DELETE'); assert.deepEqual(disconnected, [b]);
    const preview = await (await request(sa, '/preview', 'POST', { voiceId: 'clone-a' })).json();
    assert.equal((await request(sb, `/previews/${preview.id}/audio`)).status, 404);
    assert.equal((await request(sa, `/previews/${preview.id}/audio`)).status, 200);
    const listed = await (await request(sa, '/voices')).json();
    assert.equal(listed.find((v: { id: string }) => v.id === 'clone-a').previewId, preview.id);
    assert.equal((await (await request(sb, '/voices')).json()).some((v: { previewId?: string }) => v.previewId === preview.id), false);
    await request(sa, '/preview', 'POST', { voiceId: 'clone-a' });
    assert.equal(synthesis.length, 1); assert.equal(synthesis[0].text, ZAP_DEMO);
    const body = { name: 'Contato', phone: '+55 11 98888-7777', text: 'Oi, tudo bem?', speechVersion: 'v2', adjustText: false };
    const key = randomUUID();
    const result = await (await request(sa, '/messages', 'POST', body, key)).json();
    assert.ok(result.id);
    const duplicate = await (await request(sa, '/messages', 'POST', body, key)).json(); assert.equal(duplicate.id, result.id);
    assert.equal((await request(sa, '/messages', 'POST', { ...body, text: 'Outro' }, key)).status, 409);
    assert.deepEqual((await (await request(sb, '/state')).json()).contacts, []);
    assert.equal((await request(sb, `/contacts/${result.contactId}/messages`)).status, 404);
    assert.equal((await request(sb, `/messages/${result.id}/audio`)).status, 404);
    await request(sa, '/voice', 'PUT', { voiceId: 'premade' });
    await zap.processNext();
    assert.equal(synthesis[1].voice, 'clone-a'); assert.deepEqual(sends, [a]);
    assert.equal((await (await request(sa, `/contacts/${result.contactId}/messages`)).json())[0].status, 'sent');
    assert.equal((await request(sa, `/messages/${result.id}/audio`)).status, 200);
    assert.equal((await request(sb, `/messages/${result.id}/audio`)).status, 404);
    const second = await (await request(sa, '/messages', 'POST', body, randomUUID())).json();
    zap.connections.send = async () => { throw new Error('lost acknowledgement'); };
    await zap.processNext();
    assert.equal((await db.query('SELECT status FROM zap_messages WHERE id=$1', [second.id])).rows[0].status, 'uncertain');
    assert.equal((await db.query('SELECT count(*) AS n FROM zap_contacts WHERE owner_id=$1', [a])).rows[0].n, 1);
    assert.equal((await db.query('SELECT count(*) AS n FROM voices')).rows[0].n, 2);
    await db.query('UPDATE users SET active=false WHERE id=$1', [a]);
    assert.equal((await request(sa, '/state')).status, 401);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await zap.stop(); await engine.close(); await rm(root, { recursive: true, force: true }); }
});

test('saved previews bypass the provider after restart, concurrent clicks synthesize once and missing files never trigger paid regeneration', async () => {
  const { db, engine } = await testDb();
  const root = await mkdtemp(path.join(tmpdir(), 'zap-preview-cache-'));
  const config = parseConfig({ DATABASE_URL: 'test', ADMIN_PASSWORD: 'admin', APP_ORIGIN: 'http://localhost', DATA_DIR: root, ELEVENLABS_API_KEY: 'test', OPENROUTER_API_KEY: 'test' });
  const owner = randomUUID(), other = randomUUID();
  for (const [id, name] of [[owner, 'preview-a'], [other, 'preview-b']]) await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$3,$4)', [id, name, name, 'unused']);
  let lookups = 0, generated = 0;
  const provider = new ElevenLabs('test');
  provider.voices = async () => { lookups++; return [{ voice_id: 'public', name: 'Pronta', category: 'premade' }]; };
  const zap = new Zap(db, config, provider);
  zap.synthesize = async (_voice, _text, relative) => { generated++; const out = path.join(root, relative); await mkdir(path.dirname(out), { recursive: true }); await writeFile(out, 'saved sample'); };
  try {
    const ids = await Promise.all(Array.from({ length: 8 }, () => zap.preview(owner, 'public')));
    assert.equal(new Set(ids).size, 1); assert.equal(generated, 1); assert.equal(lookups, 1);
    provider.voices = async () => { throw new Error('Provider unavailable'); };
    const restored = new Zap(db, { ...config, OPENROUTER_API_KEY: undefined }, provider);
    restored.synthesize = async () => { assert.fail('Saved playback must never synthesize'); };
    assert.equal(await restored.preview(owner, 'public'), ids[0]);
    await assert.rejects(restored.preview(other, 'public'), /Provider unavailable/);
    const row = (await db.query('SELECT audio_path FROM zap_previews WHERE owner_id=$1', [owner])).rows[0];
    await rm(path.join(root, row.audio_path));
    assert.equal(await restored.preview(owner, 'public'), ids[0], 'database copy survives loss of local cache');
    await db.query('UPDATE zap_previews SET audio_data=NULL WHERE owner_id=$1', [owner]);
    await assert.rejects(restored.preview(owner, 'public'), /armazenamento/);
    assert.equal(generated, 1);
    provider.voices = async () => { lookups++; return [{ voice_id: 'uncertain', name: 'Interrompida', category: 'premade' }]; };
    const changedCatalogue = new Zap(db, config, provider);
    changedCatalogue.synthesize = async () => { generated++; throw new Error('Lost provider response'); };
    await assert.rejects(changedCatalogue.preview(owner, 'uncertain'), /consumo/);
    const previousLookups = lookups;
    await assert.rejects(restored.preview(owner, 'uncertain'), /interrompida/);
    assert.equal(generated, 2); assert.equal(lookups, previousLookups);
    provider.voices = async () => [{ voice_id: 'missing-key', name: 'Sem chave', category: 'premade' }];
    await assert.rejects(restored.preview(owner, 'missing-key'), /chave/);
    assert.equal((await db.query('SELECT id FROM zap_previews WHERE owner_id=$1 AND voice_id=$2', [owner, 'missing-key'])).rows.length, 0);
    await restored.stop();
  } finally { await zap.stop(); await engine.close(); await rm(root, { recursive: true, force: true }); }
});

test('Zap always calls text adjustment and speech synthesis with V4 and natural delivery', async () => {
  const { db, engine } = await testDb();
  const root = await mkdtemp(path.join(tmpdir(), 'zap-v4-'));
  const config = parseConfig({ DATABASE_URL: 'test', ADMIN_PASSWORD: 'admin', APP_ORIGIN: 'http://localhost', DATA_DIR: root, ELEVENLABS_API_KEY: 'test', OPENROUTER_API_KEY: 'test' });
  // A provider rejection after adjustment checks the contract without paid synthesis or FFmpeg.
  const original = globalThis.fetch;
  let adjusted = false, generated = false;
  const provider = new ElevenLabs('test');
  provider.generate = async (_voice, _text, _output, natural, version) => { assert.equal(natural, true); assert.equal(version, 'v4'); assert.ok(adjusted); generated = true; throw new Error('test end'); };
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    assert.match(JSON.stringify(body.messages), /eleven_v4/);
    adjusted = true;
    return Response.json({ choices: [{ message: { content: JSON.stringify({ text: 'Olá!', delivery: 'neutral' }) } }] });
  };
  try { await assert.rejects(new Zap(db, config, provider).synthesize('premade', 'Olá!', 'zap/test.ogg')); assert.ok(generated); }
  finally { globalThis.fetch = original; await engine.close(); await rm(root, { recursive: true, force: true }); }
});
