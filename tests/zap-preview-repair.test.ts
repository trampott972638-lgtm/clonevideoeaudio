import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { testDb } from './helpers.js';
import { parseConfig } from '../server/config.js';
import { ZapPublicPreviews } from '../server/zap-public-previews.js';
import type { RemoteVoice } from '../server/elevenlabs.js';

async function setup(catalogue: RemoteVoice[]) {
  const { db, engine } = await testDb();
  const root = await mkdtemp(path.join(tmpdir(), 'vox-approved-repair-'));
  const config = parseConfig({ DATABASE_URL: 'test', ADMIN_PASSWORD: 'admin', APP_ORIGIN: 'http://localhost', DATA_DIR: root, ELEVENLABS_API_KEY: 'test', OPENROUTER_API_KEY: 'test' });
  for (const voice of catalogue) await db.query("INSERT INTO zap_public_previews(id,voice_id,status,error) VALUES($1,$2,'uncertain','Old sample unavailable')", [randomUUID(), voice.voice_id]);
  return { db, root, config, previews: new ZapPublicPreviews(db, config), async close() { await engine.close(); await rm(root, { recursive: true, force: true }); } };
}
const catalogue: RemoteVoice[] = [
  { voice_id: 'public-lily', name: 'Lily - Velvety Actress', category: 'premade' },
  { voice_id: 'public-adam', name: 'Adam - Dominant, Firm', category: 'premade' },
  { voice_id: 'public-george', name: 'George - Storyteller', category: 'premade' },
  { voice_id: 'public-sarah', name: 'Sarah - Reassuring', category: 'premade' },
];

test('the authorized repair queues only Lily and Adam once and preserves all other demonstrations', async () => {
  const f = await setup(catalogue);
  const generated: string[] = [];
  const synthesize = async (voice: string, relative: string) => {
    generated.push(voice); const file = path.join(f.root, relative);
    await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, 'audio-' + voice);
  };
  try {
    await f.db.query("UPDATE zap_public_previews SET status='ready',audio_data=$1,error=NULL WHERE voice_id='public-sarah'", [Buffer.from('original-sarah')]);
    await f.previews.prepare(catalogue); await f.previews.prepare(catalogue);
    assert.deepEqual((await f.db.query("SELECT voice_id FROM zap_public_previews WHERE status='pending' ORDER BY voice_id")).rows.map(r => r.voice_id), ['public-adam', 'public-lily']);
    for (let i = 0; i < 4; i++) await f.previews.process(synthesize);
    assert.deepEqual(new Set(generated), new Set(['public-lily', 'public-adam']));
    assert.equal(generated.length, 2);
    const restarted = new ZapPublicPreviews(f.db, f.config);
    await restarted.prepare(catalogue); await restarted.process(synthesize);
    assert.equal(generated.length, 2, 'deployment or restart must not repeat the repair');
    const sarah = (await f.db.query("SELECT audio_data,status FROM zap_public_previews WHERE voice_id='public-sarah'")).rows[0];
    assert.equal(Buffer.from(sarah.audio_data).toString(), 'original-sarah'); assert.equal(sarah.status, 'ready');
    assert.equal((await f.db.query("SELECT status FROM zap_public_previews WHERE voice_id='public-george'")).rows[0].status, 'uncertain');
    assert.equal((await f.db.query('SELECT repair_key FROM zap_public_preview_repairs')).rows.length, 2);
  } finally { await f.close(); }
});

test('failed repairs cannot consume more credits by retrying and already-ready targets are left alone', async () => {
  const f = await setup(catalogue); let attempts = 0;
  const fail = async () => { attempts++; throw new Error('Connection lost after provider request'); };
  try {
    await f.db.query("UPDATE zap_public_previews SET status='ready',audio_data=$1,error=NULL WHERE voice_id='public-adam'", [Buffer.from('original-adam')]);
    await f.previews.prepare(catalogue);
    await f.previews.process(fail);
    assert.equal(attempts, 1);
    const restarted = new ZapPublicPreviews(f.db, f.config);
    for (let i = 0; i < 3; i++) { await restarted.prepare(catalogue); await restarted.process(fail); }
    assert.equal(attempts, 1);
    assert.equal((await f.db.query("SELECT status FROM zap_public_previews WHERE voice_id='public-lily'")).rows[0].status, 'uncertain');
    assert.equal(Buffer.from((await f.db.query("SELECT audio_data FROM zap_public_previews WHERE voice_id='public-adam'")).rows[0].audio_data).toString(), 'original-adam');
    // The unused allowance must not apply to an unrelated failure in the future.
    await f.db.query("UPDATE zap_public_previews SET status='uncertain',audio_data=NULL WHERE voice_id='public-adam'");
    await restarted.prepare(catalogue); await restarted.process(fail);
    assert.equal(attempts, 1);
  } finally { await f.close(); }
});

test('ambiguous names, private clones and similarly named voices are never authorized by this repair', async () => {
  const voices: RemoteVoice[] = [
    { voice_id: 'lily-one', name: 'Lily - First', category: 'premade' },
    { voice_id: 'lily-two', name: 'Lily - Second', category: 'premade' },
    { voice_id: 'private-adam', name: 'Adam', category: 'cloned' },
    { voice_id: 'adamant', name: 'Adamant - Similar name', category: 'premade' },
  ];
  const f = await setup(voices);
  try {
    await f.previews.prepare(voices);
    await f.previews.process(async () => assert.fail('This voice was not authorized'));
    assert.equal((await f.db.query('SELECT repair_key FROM zap_public_preview_repairs')).rows.length, 0);
    assert.equal((await f.db.query("SELECT id FROM zap_public_previews WHERE status='pending'")).rows.length, 0);
  } finally { await f.close(); }
});
