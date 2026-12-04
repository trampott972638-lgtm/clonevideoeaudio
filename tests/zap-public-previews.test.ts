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
import { Zap, ZAP_DEMO } from '../server/zap.js';
import { UserDeletion } from '../server/user-deletion.js';

test('all users reuse premade demos, old audio is promoted without generation, private demos stay isolated', async () => {
  const { db, engine } = await testDb();
  const root = await mkdtemp(path.join(tmpdir(), 'vox-public-demos-'));
  const c = parseConfig({ DATABASE_URL: 'test', ADMIN_PASSWORD: 'admin', APP_ORIGIN: 'http://localhost', DATA_DIR: root, ELEVENLABS_API_KEY: 'test', OPENROUTER_API_KEY: 'test' });
  const a = randomUUID(), b = randomUUID(), fresh = randomUUID();
  for (const [id, name] of [[a, 'demo-a'], [b, 'demo-b'], [fresh, 'demo-new']]) await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$3,$4)', [id, name, name, 'unused']);
  for (const [owner, voice] of [[a, 'private-a'], [b, 'private-b']]) await db.query("INSERT INTO voices(id,name,elevenlabs_id,status,owner_id) VALUES($1,$2,$3,'ready',$4)", [randomUUID(), voice, voice, owner]);
  const legacyId = randomUUID();
  await db.query('INSERT INTO zap_previews(id,owner_id,voice_id,audio_path,audio_data) VALUES($1,$2,$3,$4,$5)', [legacyId, a, 'old-public', `zap/${a}/old.ogg`, Buffer.from('old shared fixed-text demo')]);
  const provider = new ElevenLabs('test');
  provider.voices = async () => [
    { voice_id: 'old-public', name: 'Existing default', category: 'premade' },
    { voice_id: 'new-public', name: 'New default', category: 'premade' },
    { voice_id: 'private-a', name: 'Private A', category: 'cloned' },
    { voice_id: 'private-b', name: 'Private B', category: 'cloned' },
  ];
  const generated: string[] = [], deleted: string[] = [];
  provider.delete = async voice => { deleted.push(voice); };
  const zap = new Zap(db, c, provider);
  zap.synthesize = async (voice, text, relative) => {
    assert.equal(text, ZAP_DEMO); generated.push(voice);
    const file = path.join(root, relative); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, Buffer.from('audio-' + voice));
  };
  const server = createApp(db, c, provider, () => true, zap).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const sa = await newSession(db, { role: 'user', userId: a }), sb = await newSession(db, { role: 'user', userId: b });
  const get = (session: typeof sa, url: string) => fetch(base + url, { headers: { cookie: `${cookieName}=${session.token}` } });
  try {
    const first = await zap.preparePreviews(a);
    assert.ok(first.find(v => v.id === 'old-public')?.previewUrl);
    await zap.preparePreviews(b);
    for (let i = 0; i < 5; i++) await zap.processPreviewPreparation();
    assert.deepEqual(new Set(generated), new Set(['private-a', 'private-b', 'new-public']));
    assert.equal(generated.length, 3);
    const listA = await zap.voices(a), listB = await zap.voices(b);
    assert.equal(listA.find(v => v.id === 'private-a')?.source, 'mine');
    assert.equal(listA.find(v => v.id === 'private-a')?.name, 'private-a');
    assert.equal(listB.find(v => v.id === 'private-b')?.source, 'mine');
    for (const id of ['old-public', 'new-public']) {
      const sharedA = listA.find(v => v.id === id)!, sharedB = listB.find(v => v.id === id)!;
      assert.equal(sharedA.previewStatus, 'ready'); assert.equal(sharedA.previewUrl, sharedB.previewUrl);
      assert.equal(sharedA.source, 'premade');
      const response = await get(sb, sharedA.previewUrl!);
      assert.equal(response.status, 200); assert.ok((await response.arrayBuffer()).byteLength);
      const oldClient = await get(sb, `/api/zap/previews/${sharedA.previewId}/audio`);
      assert.equal(oldClient.status, 200, 'old URL must resolve shared IDs without per-user generation');
    }
    assert.equal(listB.some(v => v.id === 'private-a'), false);
    assert.equal((await get(sb, listA.find(v => v.id === 'private-a')!.previewUrl!)).status, 404);
    await db.query('UPDATE zap_previews SET audio_data=NULL WHERE id=$1', [legacyId]);
    const legacyPlayback = await get(sa, `/api/zap/previews/${legacyId}/audio`);
    assert.equal(legacyPlayback.status, 200);
    assert.equal(Buffer.from(await legacyPlayback.arrayBuffer()).toString(), 'old shared fixed-text demo');
    assert.equal((await get(sb, `/api/zap/previews/${legacyId}/audio`)).status, 404);
    assert.equal(generated.length, 3, 'compatibility playback must never synthesize');
    const restored = new Zap(db, c, provider);
    restored.synthesize = async () => { assert.fail('New users must not regenerate shared demos'); };
    const newUser = await restored.preparePreviews(fresh);
    assert.equal(newUser.length, 2); assert.ok(newUser.every(v => v.previewStatus === 'ready' && v.previewUrl));
    await restored.processPreviewPreparation();
    assert.equal((await db.query('SELECT id FROM zap_previews WHERE owner_id=$1', [fresh])).rows.length, 0);
    await new UserDeletion(db, c, provider, zap).remove(a);
    assert.deepEqual(deleted, ['private-a']);
    const shared = await get(sb, listB.find(v => v.id === 'old-public')!.previewUrl!);
    assert.equal(shared.status, 200); assert.equal(Buffer.from(await shared.arrayBuffer()).toString(), 'old shared fixed-text demo');
    await restored.stop();
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await zap.stop(); await engine.close(); await rm(root, { recursive: true, force: true }); }
});

test('lost and uncertain public demos never trigger repeated paid generation across new users', async () => {
  const { db, engine } = await testDb();
  const root = await mkdtemp(path.join(tmpdir(), 'vox-uncertain-public-'));
  const c = parseConfig({ DATABASE_URL: 'test', ADMIN_PASSWORD: 'admin', APP_ORIGIN: 'http://localhost', DATA_DIR: root, ELEVENLABS_API_KEY: 'test', OPENROUTER_API_KEY: 'test' });
  const a = randomUUID(), b = randomUUID();
  for (const [id, name] of [[a, 'uncertain-a'], [b, 'uncertain-b']]) await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$3,$4)', [id, name, name, 'unused']);
  await db.query('INSERT INTO zap_previews(id,owner_id,voice_id,audio_path) VALUES($1,$2,$3,$4)', [randomUUID(), a, 'lost', `zap/${a}/missing.ogg`]);
  const provider = new ElevenLabs('test');
  provider.voices = async () => [{ voice_id: 'lost', name: 'Lost', category: 'premade' }, { voice_id: 'uncertain', name: 'Uncertain', category: 'premade' }];
  const zap = new Zap(db, c, provider); let generated = 0;
  zap.synthesize = async () => { generated++; throw new Error('Uncertain provider response'); };
  try {
    await zap.preparePreviews(a);
    for (let i = 0; i < 3; i++) await zap.processPreviewPreparation();
    assert.equal(generated, 1);
    const restarted = new Zap(db, c, provider);
    restarted.synthesize = async () => { assert.fail('No retry after uncertain result'); };
    const list = await restarted.preparePreviews(b);
    assert.ok(list.every(v => v.previewStatus === 'uncertain' && !v.previewUrl));
    await restarted.processPreviewPreparation(); assert.equal(generated, 1);
    await restarted.stop();
  } finally { await zap.stop(); await engine.close(); await rm(root, { recursive: true, force: true }); }
});
