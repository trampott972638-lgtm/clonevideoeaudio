import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { prepareWAMessageMedia, proto } from '@whiskeysockets/baileys';
import { parseConfig } from '../server/config.js';
import { voiceNoteMetadata } from '../server/zap-voice-note.js';
import { WhatsAppConnections } from '../server/zap-whatsapp.js';
import { testDb } from './helpers.js';

const exec = promisify(execFile);
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'zap-waveform-'));
  const config = parseConfig({ DATABASE_URL: 'test', ADMIN_PASSWORD: 'admin', APP_ORIGIN: 'http://localhost', DATA_DIR: root, ELEVENLABS_API_KEY: 'test' });
  const file = path.join(root, 'voice.ogg');
  await exec(config.FFMPEG_PATH, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1', '-filter_complex', '[0:a]asplit=2[a][b];[a]volume=0.05[quiet];[quiet][b]concat=n=2:v=0:a=1[out]', '-map', '[out]', '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-y', file]);
  return { root, config, file };
}

test('real OGG/Opus produces 64 amplitude samples and duration; Baileys retains them on the encoded WhatsApp message', async () => {
  const f = await fixture();
  try {
    const original = createHash('sha256').update(await readFile(f.file)).digest('hex');
    const metadata = await voiceNoteMetadata(f.config, f.file);
    assert.equal(metadata.seconds, 2); assert.equal(metadata.waveform.length, 64);
    assert.ok([...metadata.waveform].every(value => value >= 0 && value <= 100));
    const average = (values: Uint8Array) => values.reduce((sum, value) => sum + value, 0) / values.length;
    assert.ok(average(metadata.waveform.slice(32)) > average(metadata.waveform.slice(0, 28)) * 3, 'the waveform must reflect actual quiet/loud portions');
    let uploads = 0;
    const prepared = await prepareWAMessageMedia({ audio: { url: f.file }, mimetype: 'audio/ogg; codecs=opus', ptt: true, ...metadata }, { upload: async () => { uploads++; return { mediaUrl: 'https://mmg.whatsapp.net/v/test', directPath: '/v/test' }; } });
    const encoded = proto.Message.decode(proto.Message.encode(prepared).finish()).audioMessage!;
    assert.equal(encoded.ptt, true); assert.equal(encoded.seconds, 2);
    assert.deepEqual(Buffer.from(encoded.waveform!), Buffer.from(metadata.waveform));
    assert.equal(uploads, 1);
    assert.equal(createHash('sha256').update(await readFile(f.file)).digest('hex'), original, 'metadata extraction must preserve the original audio bytes');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('silence and short audio produce finite metadata; invalid files are rejected', async () => {
  const f = await fixture();
  try {
    const silence = path.join(f.root, 'silence.wav'), invalid = path.join(f.root, 'invalid.ogg');
    await exec(f.config.FFMPEG_PATH, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=8000:cl=mono', '-t', '0.05', '-c:a', 'pcm_s16le', '-y', silence]);
    const metadata = await voiceNoteMetadata(f.config, silence);
    assert.equal(metadata.seconds, 1); assert.deepEqual([...metadata.waveform], Array(64).fill(0));
    await writeFile(invalid, 'invalid audio');
    await assert.rejects(voiceNoteMetadata(f.config, invalid));
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('Zap transport attaches waveform to voice notes, leaves text unchanged and can send if visual metadata fails', async () => {
  const f = await fixture(), { db, engine } = await testDb();
  const owner = randomUUID();
  await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)', [owner, 'waveform', 'unused']);
  let created!: () => void, events!: EventEmitter;
  const ready = new Promise<void>(resolve => { created = resolve; });
  const payloads: Record<string, unknown>[] = [];
  const factory = (() => {
    events = new EventEmitter(); created();
    return { ev: events, end() {}, logout: async () => {}, requestPairingCode: async () => 'CODE1234', sendMessage: async (_jid: string, content: Record<string, unknown>, options: { messageId: string }) => { payloads.push(content); return { key: { id: options.messageId } }; } };
  }) as unknown as ConstructorParameters<typeof WhatsAppConnections>[1];
  const connections = new WhatsAppConnections(db, factory, f.config);
  try {
    const pairing = connections.pair(owner, '5511999999999');
    await ready; events.emit('connection.update', { qr: 'challenge' }); await pairing;
    events.emit('connection.update', { connection: 'open' });
    await connections.send(owner, '5511888888888', f.file, 'VOICE');
    assert.equal(payloads[0].ptt, true); assert.equal(payloads[0].seconds, 2);
    assert.equal((payloads[0].waveform as Uint8Array).length, 64);
    assert.equal(payloads[0].mimetype, 'audio/ogg; codecs=opus');
    assert.deepEqual(payloads[0].audio, { url: f.file });
    await connections.sendText(owner, '5511888888888', 'Texto normal', 'TEXT');
    assert.deepEqual(payloads[1], { text: 'Texto normal' });
    await connections.send(owner, '5511888888888', path.join(f.root, 'missing.ogg'), 'FALLBACK');
    assert.equal(payloads[2].ptt, true); assert.equal(payloads[2].waveform, undefined);
  } finally { await connections.stop(); await engine.close(); await rm(f.root, { recursive: true, force: true }); }
});
