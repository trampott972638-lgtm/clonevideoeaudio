import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { testDb } from './helpers.js';
import { Zap } from '../server/zap.js';
import { ZapAvatars, trustedAvatarUrl } from '../server/zap-avatars.js';
import { parseConfig } from '../server/config.js';
import { ElevenLabs } from '../server/elevenlabs.js';
import { createApp } from '../server/app.js';
import { newSession, cookieName } from '../server/auth.js';

test('history/contact sync survives old batches, keeps chronological ordering and saved names, and stays isolated', async () => {
  const { db, engine } = await testDb();
  const root = await mkdtemp(path.join(tmpdir(), 'zap-mirror-'));
  const config = parseConfig({ DATABASE_URL: 'test', ADMIN_PASSWORD: 'test', APP_ORIGIN: 'http://localhost', DATA_DIR: root, ELEVENLABS_API_KEY: 'test' });
  const owners = [randomUUID(), randomUUID()];
  for (const [i, owner] of owners.entries()) await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)', [owner, `mirror${i}`, 'unused']);
  const provider = new ElevenLabs('test', async () => assert.fail('Mirroring must never call synthesis'));
  const zap = new Zap(db, config, provider);
  zap.connections.status = async () => ({ status: 'connected', code: null });
  zap.connections.downloadAudio = async () => assert.fail('Historical audio is downloaded only when requested');
  const requested: unknown[] = [];
  zap.connections.requestHistory = async (owner, key, timestamp) => { requested.push({ owner, key, timestamp }); return 'history-request'; };
  const server = createApp(db, config, provider, () => true, zap).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/zap`;
  const sessions = await Promise.all(owners.map(userId => newSession(db, { role: 'user', userId })));
  const request = (user: number, endpoint: string, method = 'GET') => fetch(base + endpoint, { method, headers: { cookie: `${cookieName}=${sessions[user].token}`, origin: config.APP_ORIGIN, 'x-csrf-token': sessions[user].csrf } });
  const now = Math.floor(Date.now() / 1000), a = '5511999999999@s.whatsapp.net', b = '5511888888888@s.whatsapp.net', c = '5511777777777@s.whatsapp.net';
  try {
    await zap.chat.capture(owners[0], { key: { id: 'recent', remoteJid: a }, pushName: 'Ana', messageTimestamp: now - 60, message: { conversation: 'Mais recente' } });
    await zap.connections.onHistory!(owners[0], { contacts: [{ id: a, name: 'Ana Agenda' }, { id: b, name: 'Bruna Agenda' }, { id: c, name: 'Carla sem conversa' }], chats: [{ id: a, conversationTimestamp: now - 60, unreadCount: 1 }, { id: b, conversationTimestamp: now - 3600 }], messages: [
      { key: { id: 'older-a', remoteJid: a }, pushName: 'Nome menos confiável', messageTimestamp: now - 86400, message: { conversation: 'Histórico antigo' } },
      { key: { id: 'older-b', remoteJid: b }, messageTimestamp: now - 3600, message: { conversation: 'Outra conversa' } },
      { key: { id: 'audio-old', remoteJid: a }, messageTimestamp: now - 172800, message: { audioMessage: { mimetype: 'audio/ogg' } } },
    ] });
    let state = await (await request(0, '/state')).json();
    assert.deepEqual(state.contacts.map((item: { name: string }) => item.name), ['Ana Agenda', 'Bruna Agenda', 'Carla sem conversa']);
    assert.equal(state.contacts[0].last_message, 'Mais recente');
    assert.equal(new Date(state.contacts[0].last_message_at).getTime(), (now - 60) * 1000);
    assert.equal(state.contacts[0].unread_count, 1, 'old history must not become a new unread burst');
    assert.equal(state.contacts[1].unread_count, 0);
    const ana = state.contacts[0].id;
    const history = await (await request(0, `/contacts/${ana}/messages`)).json();
    assert.deepEqual(history.map((message: { text: string }) => message.text), ['', 'Histórico antigo', 'Mais recente']);
    assert.equal(history[0].has_audio, true); assert.equal(history[0].audio_ready, false);
    await zap.connections.onHistory!(owners[0], { contacts: [], chats: [], messages: [{ key: { id: 'older-b', remoteJid: b }, messageTimestamp: now - 3600, message: { conversation: 'Duplicata' } }] });
    assert.equal((await db.query('SELECT id FROM zap_messages WHERE owner_id=$1', [owners[0]])).rows.length, 4);
    assert.deepEqual((await (await request(1, '/state')).json()).contacts, []);
    assert.equal((await request(1, `/contacts/${ana}/messages`)).status, 404);
    assert.equal((await request(1, `/contacts/${ana}/avatar`)).status, 404);
    const neutralPhoto = await request(0, `/contacts/${ana}/avatar`);
    assert.equal(neutralPhoto.status, 200); assert.match(neutralPhoto.headers.get('cache-control')!, /private/); assert.match(neutralPhoto.headers.get('vary')!, /Cookie/);
    assert.equal((await request(1, `/contacts/${ana}/history`, 'POST')).status, 404);
    assert.equal((await request(0, `/contacts/${ana}/history`, 'POST')).status, 202);
    assert.equal((await (await request(0, `/contacts/${ana}/history`, 'POST')).json()).requested, false);
    assert.deepEqual(requested, [{ owner: owners[0], key: { remoteJid: a, id: 'audio-old', fromMe: false }, timestamp: (now - 172800) * 1000 }]);
    await zap.connections.onContacts!(owners[0], [{ id: '12345678901234567@lid', phoneNumber: a, name: 'Ana Atualizada' }]);
    assert.equal((await (await request(0, '/state')).json()).contacts.length, 3);
    await zap.chat.capture(owners[0], { key: { id: 'newest-b', remoteJid: b }, messageTimestamp: now, message: { imageMessage: { caption: 'Uma imagem' } } });
    state = await (await request(0, '/state')).json();
    assert.equal(state.contacts[0].name, 'Bruna Agenda'); assert.match(state.contacts[0].last_message, /Imagem: Uma imagem/);
    await db.query('UPDATE users SET active=false WHERE id=$1', [owners[0]]);
    await zap.connections.onContacts!(owners[0], [{ id: '5511666666666@s.whatsapp.net', name: 'Não importar' }]);
    assert.equal((await db.query("SELECT id FROM zap_contacts WHERE name='Não importar'")).rows.length, 0);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await zap.stop(); await engine.close(); await rm(root, { recursive: true, force: true }); }
});

test('profile pictures are owner-scoped, cached and fetched only from trusted image hosts', async () => {
  const { db, engine } = await testDb(), owners = [randomUUID(), randomUUID()], ids = Array.from({ length: 5 }, () => randomUUID());
  for (const [i, owner] of owners.entries()) await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)', [owner, `avatar${i}`, 'unused']);
  for (const [i, id] of ids.entries()) await db.query('INSERT INTO zap_contacts(id,owner_id,name,phone) VALUES($1,$2,$3,$4)', [id, owners[0], `Contato ${i}`, `551199999999${i}`]);
  let profiles = 0, downloads = 0, active = 0, maximum = 0;
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a9sAAAAASUVORK5CYII=', 'base64');
  const photo = new ZapAvatars(db, async () => { profiles++; active++; maximum = Math.max(maximum, active); await new Promise(resolve => setTimeout(resolve, 5)); active--; return 'https://pps.whatsapp.net/avatar.jpg'; }, async () => { downloads++; return new Response(new Uint8Array(png), { headers: { 'content-type': 'application/octet-stream' } }); });
  try {
    const copies = await Promise.all(Array.from({ length: 5 }, () => photo.load(owners[0], ids[0])));
    assert.ok(copies.every(copy => copy.bytes.equals(png) && copy.mime === 'image/png')); assert.equal(profiles, 1); assert.equal(downloads, 1);
    await photo.load(owners[0], ids[0]); assert.equal(profiles, 1);
    await assert.rejects(photo.load(owners[1], ids[0]), /Contato não encontrado/);
    await Promise.all(ids.slice(1).map(id => photo.load(owners[0], id))); assert.ok(maximum <= 4);
    const missing = new ZapAvatars(db, async () => { throw { output: { statusCode: 403 } }; });
    await db.query('UPDATE zap_contacts SET avatar_checked_at=NULL WHERE id=$1', [ids[0]]);
    assert.equal((await missing.load(owners[0], ids[0])).mime, 'image/svg+xml');
    for (const url of ['http://pps.whatsapp.net/a', 'https://localhost/a', 'https://whatsapp.net.evil.test/a', 'https://user@pps.whatsapp.net/a', 'https://127.0.0.1/a']) assert.throws(() => trustedAvatarUrl(url));
    assert.equal(trustedAvatarUrl('https://pps.whatsapp.net/a').hostname, 'pps.whatsapp.net');
  } finally { await engine.close(); }
});

test('photo lookup retries temporary/legacy failures, follows only trusted redirects and preserves a valid old picture on outages', async () => {
  const { db, engine } = await testDb(), owner = randomUUID(), id = randomUUID();
  await db.query("INSERT INTO users(id,username,name,password_hash) VALUES($1,'avatar-retry','Retry','unused')", [owner]);
  await db.query("INSERT INTO zap_contacts(id,owner_id,name,phone,whatsapp_jid,avatar_checked_at) VALUES($1,$2,'Foto','5511999999999','12345678901234567@lid',now())", [id, owner]);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a9sAAAAASUVORK5CYII=', 'base64');
  let attempts = 0, failing = true, now = Date.now();
  const urls: string[] = [];
  const photos = new ZapAvatars(db, async (actualOwner, jid, phone) => {
    assert.equal(actualOwner, owner); assert.equal(jid, '12345678901234567@lid'); assert.equal(phone, '5511999999999');
    attempts++; if (failing) throw new Error('Temporary timeout'); return 'https://pps.whatsapp.net/old-location';
  }, async url => { urls.push(String(url)); return String(url).endsWith('old-location') ? new Response(null, { status: 302, headers: { location: 'https://cdn.example.fbcdn.net/photo' } }) : new Response(new Uint8Array(png)); }, () => now);
  try {
    assert.equal((await photos.load(owner, id)).mime, 'image/svg+xml', 'a legacy empty cache must be checked immediately');
    assert.equal(attempts, 1);
    await photos.load(owner, id); assert.equal(attempts, 1, 'brief backoff prevents a request burst');
    assert.equal((await db.query('SELECT avatar_mime FROM zap_contacts WHERE id=$1', [id])).rows[0].avatar_mime, 'retry');
    failing = false;
    now += 31000;
    const result = await photos.load(owner, id);
    assert.equal(result.mime, 'image/png'); assert.deepEqual(result.bytes, png);
    assert.deepEqual(urls, ['https://pps.whatsapp.net/old-location', 'https://cdn.example.fbcdn.net/photo']);
    failing = true;
    await db.query("UPDATE zap_contacts SET avatar_checked_at=now()-interval '7 hours' WHERE id=$1", [id]);
    assert.deepEqual((await photos.load(owner, id)).bytes, png, 'a network failure must not erase a valid photo');
    const blocked = new ZapAvatars(db, async () => 'https://pps.whatsapp.net/redirect', async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/private' } }));
    await db.query('UPDATE zap_contacts SET avatar_data=NULL,avatar_checked_at=NULL WHERE id=$1', [id]);
    assert.equal((await blocked.load(owner, id)).mime, 'image/svg+xml');
  } finally { await engine.close(); }
});
