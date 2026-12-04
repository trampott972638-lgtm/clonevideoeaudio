import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { testDb } from './helpers.js';
import { ZapChat, trustedChatAudio } from '../server/zap-chat.js';
import { Zap } from '../server/zap.js';
import { parseConfig } from '../server/config.js';
import { ElevenLabs } from '../server/elevenlabs.js';
import { createApp } from '../server/app.js';
import { newSession, cookieName } from '../server/auth.js';

test('received media downloads use only valid WhatsApp HTTPS addresses', () => {
  for (const url of ['http://mmg.whatsapp.net/a', 'https://localhost/a', 'https://mmg.whatsapp.net.evil.test/a', 'https://user@mmg.whatsapp.net/a']) assert.throws(() => trustedChatAudio({ key: {}, message: { audioMessage: { url } } }), /inválido/);
  for (const directPath of ['//evil.test/a', '@evil.test/a', '/\\evil.test/a']) assert.throws(() => trustedChatAudio({ key: {}, message: { audioMessage: { directPath } } }), /inválido/);
  assert.equal(trustedChatAudio({ key: {}, message: { audioMessage: { directPath: '/v/example', url: 'https://evil.test/a' } } }).message!.audioMessage!.url, 'https://mmg.whatsapp.net/v/example');
});

test('chat receives text/audio once, isolates history/media/cursors and sends plain text without voice or paid generation', async () => {
  const { db, engine } = await testDb();
  const root = await mkdtemp(path.join(tmpdir(), 'zap-inbox-'));
  const config = parseConfig({ DATABASE_URL: 'test', ADMIN_PASSWORD: 'admin', APP_ORIGIN: 'http://localhost', DATA_DIR: root, ELEVENLABS_API_KEY: 'test' });
  const owners = [randomUUID(), randomUUID()];
  for (const [i, owner] of owners.entries()) await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)', [owner, `chat${i}`, 'unused']);
  const provider = new ElevenLabs('test', async () => { assert.fail('Text and playback must not call the voice provider'); });
  const zap = new Zap(db, config, provider);
  let downloads = 0;
  zap.connections.downloadAudio = async owner => { downloads++; return Buffer.from(owner === owners[0] ? 'private-audio-a' : 'private-audio-b'); };
  zap.connections.status = async () => ({ status: 'connected', code: null });
  zap.connections.ready = async () => {};
  zap.synthesize = async () => { assert.fail('Plain text must never synthesize'); };
  zap.connections.send = async () => { assert.fail('Plain text must not use the audio transport'); };
  const sent: { owner: string; recipient: string; text: string }[] = [];
  zap.connections.sendText = async (owner, recipient, text, messageId) => {
    sent.push({ owner, recipient, text });
    // Baileys may echo a send before sendMessage resolves: this must not add a bubble.
    await zap.chat.capture(owner, { key: { id: messageId!, remoteJid: recipient, fromMe: true }, message: { conversation: text } });
    return messageId!;
  };
  const server = createApp(db, config, provider, () => true, zap).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/zap`;
  const sessions = await Promise.all(owners.map(owner => newSession(db, { role: 'user', userId: owner })));
  const request = (user: number, endpoint: string, method = 'GET', body?: unknown, key = randomUUID(), headers = {}) => fetch(origin + endpoint, { method, headers: { cookie: `${cookieName}=${sessions[user].token}`, origin: config.APP_ORIGIN, 'x-csrf-token': sessions[user].csrf, 'content-type': 'application/json', 'idempotency-key': key, ...headers }, body: body ? JSON.stringify(body) : undefined });
  const jid = '5511999999999@s.whatsapp.net', time = Math.floor(Date.now() / 1000) - 120;
  try {
    await zap.connections.onMessages!(owners[0], [
      { key: { id: 'rx-text', remoteJid: jid }, pushName: 'Ana', messageTimestamp: time, message: { extendedTextMessage: { text: 'Olá! Pode me ajudar?' } } },
      { key: { id: 'rx-audio', remoteJid: jid }, messageTimestamp: time + 1, message: { audioMessage: { mimetype: 'audio/mpeg', fileLength: 14 } } },
      { key: { id: 'group', remoteJid: '123@g.us', remoteJidAlt: jid }, message: { conversation: 'Do not import groups' } },
      { key: { id: 'status', remoteJid: 'status@broadcast' }, message: { conversation: 'Do not import status' } },
    ]);
    await zap.connections.onMessages!(owners[0], [{ key: { id: 'rx-audio', remoteJid: jid }, message: { audioMessage: { mimetype: 'audio/mpeg' } } }]);
    await zap.chat.drainMedia();
    assert.equal(downloads, 1);
    const state = await (await request(0, '/state')).json(), contact = state.contacts[0];
    assert.equal(state.contacts.length, 1); assert.equal(contact.name, 'Ana'); assert.equal(contact.last_kind, 'audio');
    assert.deepEqual((await (await request(1, '/state')).json()).contacts, []);
    const history = await (await request(0, `/contacts/${contact.id}/messages`)).json();
    assert.deepEqual(history.map((m: { kind: string; direction: string }) => [m.kind, m.direction]), [['text', 'incoming'], ['audio', 'incoming']]);
    assert.equal(history[0].text, 'Olá! Pode me ajudar?');
    assert.equal((await request(1, `/contacts/${contact.id}/messages`)).status, 404);
    const audioId = history[1].id;
    assert.equal((await request(1, `/messages/${audioId}/audio`)).status, 404);
    const audio = await request(0, `/messages/${audioId}/audio`, 'GET', undefined, randomUUID(), { Range: 'bytes=2-6' });
    assert.equal(audio.status, 206); assert.match(audio.headers.get('content-type')!, /audio\/mpeg/);
    assert.equal(Buffer.from(await audio.arrayBuffer()).toString(), 'ivate');
    assert.equal(downloads, 1);
    const body = { contactId: contact.id, text: 'Claro, pode falar.', kind: 'text' }, key = randomUUID();
    const queued = await request(0, '/messages', 'POST', body, key);
    assert.equal(queued.status, 202);
    const result = await queued.json();
    assert.equal((await (await request(0, '/messages', 'POST', body, key)).json()).id, result.id);
    assert.equal((await request(0, '/messages', 'POST', { ...body, kind: 'audio' }, key)).status, 409);
    assert.equal((await request(1, '/messages', 'POST', body)).status, 404);
    assert.equal((await request(0, '/messages', 'POST', { ...body, kind: 'audio' })).status, 409, 'audio still requires the saved voice');
    await zap.processNext();
    assert.deepEqual(sent, [{ owner: owners[0], recipient: jid, text: body.text }]);
    assert.equal((await db.query('SELECT id FROM zap_messages WHERE owner_id=$1', [owners[0]])).rows.length, 3, 'no duplicate outgoing echo');
    const row = (await db.query('SELECT * FROM zap_messages WHERE id=$1', [result.id])).rows[0];
    assert.equal(row.kind, 'text'); assert.equal(row.voice_id, null); assert.equal(row.audio_data, null); assert.equal(row.status, 'sent');
    await zap.connections.onReceipts!(owners[0], [{ key: { id: row.provider_id, remoteJid: jid, fromMe: true }, update: { status: 4 } }]);
    await zap.connections.onReceipts!(owners[0], [{ key: { id: row.provider_id, remoteJid: jid, fromMe: true }, update: { status: 2 } }]);
    assert.equal((await db.query('SELECT delivery_state FROM zap_messages WHERE id=$1', [row.id])).rows[0].delivery_state, 'read');
    await zap.chat.capture(owners[1], { key: { id: 'rx-audio', remoteJid: jid }, message: { audioMessage: { mimetype: 'audio/mpeg' } } });
    assert.equal(downloads, 2, 'identical WhatsApp IDs in different accounts stay isolated');
    assert.equal((await request(1, `/messages/${audioId}/audio`)).status, 404);
    await db.query("INSERT INTO zap_messages(id,owner_id,contact_id,text,status,direction,kind,created_at) SELECT gen_random_uuid(),$1,$2,'Página '||g,'sent','incoming','text',now()+(g*interval '1 second') FROM generate_series(1,103) g", [owners[0], contact.id]);
    const latest = await (await request(0, `/contacts/${contact.id}/messages`)).json();
    assert.equal(latest.length, 100); assert.equal(latest[0].text, 'Página 4'); assert.equal(latest.at(-1).text, 'Página 103');
    const olderResponse = await request(0, `/contacts/${contact.id}/messages?before=${latest[0].id}`);
    assert.equal(olderResponse.status, 200);
    const older = await olderResponse.json();
    assert.equal(older.length, 6);
    assert.equal((await request(1, `/contacts/${(await (await request(1, '/state')).json()).contacts[0].id}/messages?before=${latest[0].id}`)).status, 404);
    await db.query("UPDATE zap_messages SET audio_data=NULL,error='Áudio temporariamente indisponível.' WHERE id=$1", [audioId]);
    const checksBefore = downloads;
    const audioCheck = await request(0, `/messages/${audioId}/audio?check=1`);
    assert.deepEqual(await audioCheck.json(), { ready: false, error: 'Áudio temporariamente indisponível.' });
    assert.equal(downloads, checksBefore, 'diagnostics must not initiate another media download');
    assert.equal((await request(1, `/messages/${audioId}/audio?check=1`)).status, 404);
    await db.query('UPDATE users SET active=false WHERE id=$1', [owners[0]]);
    await zap.chat.capture(owners[0], { key: { id: 'revoked', remoteJid: jid }, message: { conversation: 'Must not be stored' } });
    assert.equal((await db.query("SELECT id FROM zap_messages WHERE provider_id='revoked'")).rows.length, 0);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await zap.stop(); await engine.close(); await rm(root, { recursive: true, force: true }); }
});

test('LID contacts stay replyable and merge with their phone identity; failed media can retry and cached audio survives transport loss', async () => {
  const { db, engine } = await testDb();
  const owner = randomUUID();
  await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)', [owner, 'lids', 'unused']);
  let attempts = 0, fail = true;
  const transport = { resolvePhone: async () => undefined, downloadAudio: async () => { attempts++; if (fail) throw new Error('media temporarily unavailable'); return Buffer.from('saved voice message'); } };
  const chat = new ZapChat(db, transport), pn = '5511888888888@s.whatsapp.net', lid = '12345678901234567@lid';
  try {
    await chat.capture(owner, { key: { id: 'pn', remoteJid: pn }, pushName: 'Bia', message: { conversation: 'Primeira mensagem' } });
    await chat.capture(owner, { key: { id: 'lid', remoteJid: lid }, pushName: 'Bia', message: { conversation: 'Outra mensagem' } });
    const anonymous = (await db.query('SELECT id,phone,whatsapp_jid FROM zap_contacts WHERE owner_id=$1 AND whatsapp_jid=$2', [owner, lid])).rows[0];
    assert.equal(anonymous.phone, null); assert.equal(anonymous.whatsapp_jid, lid);
    await chat.capture(owner, { key: { id: 'linked', remoteJid: lid, remoteJidAlt: pn }, message: { audioMessage: { mimetype: 'audio/ogg; codecs=opus' } } });
    const contacts = (await db.query('SELECT * FROM zap_contacts WHERE owner_id=$1', [owner])).rows;
    assert.equal(contacts.length, 1); assert.equal(contacts[0].phone, '5511888888888');
    assert.equal((await db.query('SELECT id FROM zap_messages WHERE contact_id=$1', [contacts[0].id])).rows.length, 3);
    const audio = (await db.query("SELECT id,error FROM zap_messages WHERE owner_id=$1 AND provider_id='linked'", [owner])).rows[0];
    assert.ok(audio.error); assert.equal(attempts, 1);
    fail = false;
    assert.equal((await chat.loadAudio(owner, audio.id)).toString(), 'saved voice message');
    fail = true;
    assert.equal((await new ZapChat(db, transport).loadAudio(owner, audio.id)).toString(), 'saved voice message');
    assert.equal(attempts, 2, 'saved audio does not require another download');
    assert.equal((await db.query('SELECT error FROM zap_messages WHERE id=$1', [audio.id])).rows[0].error, null);
  } finally { await engine.close(); }
});

test('slow audio downloads do not block text reception and background media concurrency stays bounded', async () => {
  const { db, engine } = await testDb();
  const owner = randomUUID();
  await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)', [owner, 'slow-media', 'unused']);
  let release!: () => void, active = 0, maxActive = 0, downloaded = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const chat = new ZapChat(db, { resolvePhone: async () => undefined, downloadAudio: async () => { active++; maxActive = Math.max(maxActive, active); await gate; active--; downloaded++; return Buffer.from('cached audio'); } });
  try {
    for (let i = 0; i < 5; i++) await chat.capture(owner, { key: { id: `slow-${i}`, remoteJid: '5511999999999@s.whatsapp.net' }, message: { audioMessage: { mimetype: 'audio/ogg' } } }, false);
    await chat.capture(owner, { key: { id: 'text-after-audio', remoteJid: '5511999999999@s.whatsapp.net' }, message: { conversation: 'Chegou sem esperar os downloads' } }, false);
    assert.equal((await db.query("SELECT text FROM zap_messages WHERE provider_id='text-after-audio'")).rows[0].text, 'Chegou sem esperar os downloads');
    assert.equal(downloaded, 0);
    release(); await chat.drainMedia();
    assert.equal(downloaded, 5); assert.equal(maxActive, 2);
    assert.equal((await db.query('SELECT id FROM zap_messages WHERE audio_data IS NOT NULL')).rows.length, 5);
  } finally { release(); await chat.stop(); await engine.close(); }
});

test('merging phone and LID preserves open conversation URLs and an already-processing send', async () => {
  const { db, engine } = await testDb();
  const root = await mkdtemp(path.join(tmpdir(), 'zap-merge-'));
  const config = parseConfig({ DATABASE_URL: 'test', ADMIN_PASSWORD: 'admin', APP_ORIGIN: 'http://localhost', DATA_DIR: root, ELEVENLABS_API_KEY: 'test' });
  const owner = randomUUID(), other = randomUUID();
  for (const [id, username] of [[owner, 'merge'], [other, 'other-merge']]) await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)', [id, username, 'unused']);
  const provider = new ElevenLabs('test', async () => { assert.fail('Text must not call synthesis'); }), zap = new Zap(db, config, provider);
  const pn = '5511888888888@s.whatsapp.net', lid = '12345678901234567@lid';
  const sent: string[] = [];
  zap.connections.status = async () => ({ status: 'connected', code: null });
  zap.connections.sendText = async (_owner, recipient, _text, id) => { sent.push(recipient); return id!; };
  let oldLid = '';
  zap.connections.ready = async () => {
    await zap.chat.capture(owner, { key: { id: 'unknown-lid', remoteJid: lid }, pushName: 'Nome alternativo', message: { conversation: 'Outra resposta' } });
    oldLid = (await db.query('SELECT id FROM zap_contacts WHERE owner_id=$1 AND whatsapp_jid=$2', [owner, lid])).rows[0].id;
    await zap.chat.capture(owner, { key: { id: 'identity-linked', remoteJid: lid, remoteJidAlt: pn }, message: { conversation: 'Identidade confirmada' } });
  };
  const server = createApp(db, config, provider, () => true, zap).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/zap`;
  const sa = await newSession(db, { role: 'user', userId: owner }), sb = await newSession(db, { role: 'user', userId: other });
  const request = (session: typeof sa, endpoint: string, body?: unknown) => fetch(base + endpoint, { method: body ? 'POST' : 'GET', headers: { cookie: `${cookieName}=${session.token}`, origin: config.APP_ORIGIN, 'x-csrf-token': session.csrf, 'idempotency-key': randomUUID(), 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  try {
    await zap.chat.capture(owner, { key: { id: 'known-pn', remoteJid: pn }, pushName: 'Nome cadastrado', message: { conversation: 'Primeiro contato' } });
    const original = (await db.query('SELECT id FROM zap_contacts WHERE owner_id=$1', [owner])).rows[0].id;
    const queued = await request(sa, '/messages', { contactId: original, text: 'Resposta em andamento', kind: 'text' });
    assert.equal(queued.status, 202); const queuedId = (await queued.json()).id;
    await zap.processNext();
    assert.equal((await db.query('SELECT status FROM zap_messages WHERE id=$1', [queuedId])).rows[0].status, 'sent');
    assert.deepEqual(sent, [lid]);
    assert.equal((await db.query('SELECT name FROM zap_contacts WHERE owner_id=$1', [owner])).rows[0].name, 'Nome cadastrado');
    for (const id of [original, oldLid]) {
      assert.equal((await request(sa, `/contacts/${id}/messages`)).status, 200, 'previously opened conversation must remain readable');
      assert.equal((await request(sb, `/contacts/${id}/messages`)).status, 404);
    }
    assert.equal((await request(sa, '/messages', { contactId: oldLid, text: 'Continua na mesma conversa', kind: 'text' })).status, 202);
    assert.equal((await request(sb, '/messages', { contactId: oldLid, text: 'Proibido', kind: 'text' })).status, 404);
    await db.query('DELETE FROM zap_messages WHERE owner_id=$1', [owner]);
    await db.query('DELETE FROM zap_contacts WHERE owner_id=$1', [owner]);
    assert.equal((await db.query('SELECT old_id FROM zap_contact_redirects WHERE owner_id=$1', [owner])).rows.length, 0, 'contact deletion must clean up old aliases');
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await zap.stop(); await engine.close(); await rm(root, { recursive: true, force: true }); }
});
