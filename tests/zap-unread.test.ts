import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { testDb } from './helpers.js';
import { createApp } from '../server/app.js';
import { parseConfig } from '../server/config.js';
import { ElevenLabs } from '../server/elevenlabs.js';
import { Zap } from '../server/zap.js';
import { newSession, cookieName } from '../server/auth.js';
import { migrate } from '../server/db.js';

test('unread counts are durable, deduplicated, isolated and ordered; viewing a snapshot never clears later arrivals', async () => {
  const { db, engine } = await testDb();
  const root = await mkdtemp(path.join(tmpdir(), 'zap-unread-'));
  const config = parseConfig({ DATABASE_URL: 'test', ADMIN_PASSWORD: 'admin', APP_ORIGIN: 'http://localhost', DATA_DIR: root, ELEVENLABS_API_KEY: 'test' });
  const a = randomUUID(), b = randomUUID();
  for (const [id, username] of [[a, 'unread-a'], [b, 'unread-b']]) await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)', [id, username, 'unused']);
  const provider = new ElevenLabs('test', async () => { assert.fail('Unread tracking must not call the voice provider'); });
  const zap = new Zap(db, config, provider);
  zap.connections.status = async () => ({ status: 'connected', code: null });
  zap.connections.downloadAudio = async () => Buffer.from('cached audio');
  const server = createApp(db, config, provider, () => true, zap).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/zap`;
  const sessions = [await newSession(db, { role: 'user', userId: a }), await newSession(db, { role: 'user', userId: b })];
  const request = (user: number, endpoint: string, body?: unknown, csrf = sessions[user].csrf) => fetch(base + endpoint, { method: body ? 'POST' : 'GET', headers: { cookie: `${cookieName}=${sessions[user].token}`, origin: config.APP_ORIGIN, 'x-csrf-token': csrf, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const state = async (user = 0) => (await (await request(user, '/state')).json()).contacts as { id: string; name: string; unread_count: number }[];
  const pn = '5511999999999@s.whatsapp.net', otherPn = '5511888888888@s.whatsapp.net', time = Math.floor(Date.now() / 1000) - 60;
  const capture = (id: string, jid = pn, fromMe = false, timestamp = time) => zap.chat.capture(a, { key: { id, remoteJid: jid, fromMe }, pushName: jid === pn ? 'Ana' : 'Bia', messageTimestamp: timestamp, message: { conversation: id } });
  try {
    await capture('a-one');
    await zap.chat.capture(a, { key: { id: 'a-audio', remoteJid: pn }, messageTimestamp: time, message: { audioMessage: { mimetype: 'audio/ogg' } } });
    await capture('a-one');
    await capture('b-one', otherPn);
    let list = await state();
    assert.equal(list[0].name, 'Bia', 'same-second arrivals must still move the most recent conversation to the top');
    const ana = list.find(c => c.name === 'Ana')!, bia = list.find(c => c.name === 'Bia')!;
    assert.equal(ana.unread_count, 2); assert.equal(bia.unread_count, 1);
    assert.deepEqual(await state(1), []);
    const history = await (await request(0, `/contacts/${ana.id}/messages`)).json();
    const cursor = history[0].read_cursor;
    assert.equal((await state()).find(c => c.id === ana.id)!.unread_count, 2, 'fetching history alone must not mark it viewed');
    assert.equal((await request(1, `/contacts/${ana.id}/read`, { cursor })).status, 404);
    assert.equal((await request(0, `/contacts/${bia.id}/read`, { cursor })).status, 404, 'a cursor must belong to this contact');
    assert.equal((await request(0, `/contacts/${ana.id}/read`, { cursor }, '')).status, 403);
    await capture('arrived-between-load-and-read', pn, false, time - 20);
    assert.equal((await state())[0].id, bia.id, 'an older delayed message must not reorder the list above newer WhatsApp activity');
    const viewed = await request(0, `/contacts/${ana.id}/read`, { cursor });
    assert.equal(viewed.status, 200); assert.equal((await viewed.json()).unreadCount, 1, 'an older WhatsApp timestamp must not bypass the server receipt cursor');
    await capture('a-own-message', pn, true);
    await capture('a-one');
    assert.equal((await state()).find(c => c.id === ana.id)!.unread_count, 0, 'a reply from the phone acknowledges earlier messages');
    await capture('a-new');
    list = await state(); assert.equal(list[0].id, ana.id); assert.equal(list[0].unread_count, 1);
    await capture('a-own-message', pn, true);
    assert.equal((await state()).find(c => c.id === ana.id)!.unread_count, 1, 'a delayed duplicate reply cannot clear a newer same-second arrival');
    const refreshed = await (await request(0, `/contacts/${ana.id}/messages`)).json();
    const acknowledged = await request(0, `/contacts/${ana.id}/read`, { cursor: refreshed[0].read_cursor });
    assert.equal((await acknowledged.json()).unreadCount, 0);
    assert.equal((await state()).find(c => c.id === bia.id)!.unread_count, 1, 'viewing one conversation must not clear another');
    await capture('a-after-read');
    assert.equal((await (await request(0, `/contacts/${ana.id}/read`, { cursor: refreshed[0].read_cursor })).json()).unreadCount, 1);
    const pages = await (await request(0, `/contacts/${ana.id}/messages?before=${refreshed.at(-1).id}`)).json();
    assert.ok(pages.every((message: { read_cursor: string | null }) => message.read_cursor === null), 'older-page requests must not acknowledge newer unseen messages');
    assert.equal((await request(0, `/contacts/${ana.id}/read`, { cursor: '99999999999999999999999999' })).status, 422);
    const lid = '12345678901234567@lid';
    await zap.chat.capture(a, { key: { id: 'lid-unread', remoteJid: lid }, messageTimestamp: time, message: { conversation: 'Outra identidade' } });
    const oldLid = (await db.query('SELECT id FROM zap_contacts WHERE owner_id=$1 AND whatsapp_jid=$2', [a, lid])).rows[0].id;
    await zap.chat.capture(a, { key: { id: 'lid-linked-unread', remoteJid: lid, remoteJidAlt: pn }, messageTimestamp: time, message: { conversation: 'Identidade confirmada' } });
    assert.equal((await state()).find(c => c.id === ana.id)!.unread_count, 3, 'merging contacts must retain both unread histories');
    const merged = await (await request(0, `/contacts/${oldLid}/messages`)).json();
    assert.equal((await (await request(0, `/contacts/${oldLid}/read`, { cursor: merged[0].read_cursor })).json()).unreadCount, 0);
    assert.equal((await request(1, `/contacts/${oldLid}/read`, { cursor: merged[0].read_cursor })).status, 404);
    await zap.chat.capture(b, { key: { id: 'a-one', remoteJid: pn }, message: { conversation: 'Outro usuário' } });
    assert.equal((await state(1))[0].unread_count, 1);
    assert.equal((await state()).find(c => c.id === ana.id)!.unread_count, 0);
    await capture('phone-unread-one'); await capture('phone-unread-two');
    await zap.connections.onChats!(a, [{ id: pn, unreadCount: 1 }]);
    assert.equal((await state()).find(c => c.id === ana.id)!.unread_count, 2, 'live positive chat updates are increments, not absolute counts');
    await zap.connections.onChats!(a, [{ id: pn, unreadCount: 0 }]);
    assert.equal((await state()).find(c => c.id === ana.id)!.unread_count, 0, 'reading on the phone clears the badge without opening Zap');
    assert.equal((await state()).find(c => c.id === bia.id)!.unread_count, 1);
    assert.equal((await state(1))[0].unread_count, 1);
    await capture('after-phone-read');
    assert.equal((await state()).find(c => c.id === ana.id)!.unread_count, 1);
    await zap.connections.onChats!(a, [{ id: pn }]);
    assert.equal((await state()).find(c => c.id === ana.id)!.unread_count, 1, 'unrelated chat updates do not mark messages read');
    await zap.connections.onChats!(a, [{ id: pn, unreadCount: null }]);
    assert.equal((await state()).find(c => c.id === ana.id)!.unread_count, 0, 'initial phone read patches can use null');
    await capture('snapshot-old', pn, false, time - 10);
    await capture('snapshot-new', pn, false, time + 10);
    await zap.connections.onChats!(a, [{ id: pn, unreadCount: 0, conversationTimestamp: time }], true);
    assert.equal((await state()).find(c => c.id === ana.id)!.unread_count, 1, 'an older history snapshot must retain newer unread arrivals');
    await zap.chat.capture(a, { key: { id: 'historical-reply', remoteJid: pn, fromMe: true }, messageTimestamp: time + 20, message: { conversation: 'Old import' } }, false, true);
    assert.equal((await state()).find(c => c.id === ana.id)!.unread_count, 1, 'historical replies do not acknowledge new live messages');
    await capture('snapshot-extra', pn, false, time + 11);
    await zap.connections.onChats!(a, [{ id: pn, unreadCount: 1, conversationTimestamp: time + 15 }], true);
    assert.equal((await state()).find(c => c.id === ana.id)!.unread_count, 1, 'a timestamped full snapshot can reconcile excess known unread messages');
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await zap.stop(); await engine.close(); await rm(root, { recursive: true, force: true }); }
});

test('legacy badge reset clears only pre-fix incoming counters once, keeping newer unread and every message intact', async () => {
  const { db, engine } = await testDb();
  const owner = randomUUID(), contact = randomUUID();
  const cutoff = new Date(Date.now() - 3600000);
  const bytes = Buffer.from('saved original audio');
  try {
    await db.query("INSERT INTO users(id,username,name,password_hash) VALUES($1,'legacy-badges','Legado','unused')", [owner]);
    await db.query("INSERT INTO zap_contacts(id,owner_id,name,phone) VALUES($1,$2,'Contato','5511999999999')", [contact, owner]);
    await db.query('UPDATE schema_migrations SET applied_at=$1 WHERE version=18', [cutoff]);
    for (let i = 0; i < 42; i++) await db.query("INSERT INTO zap_messages(id,owner_id,contact_id,text,status,direction,kind,created_at,viewed_at) VALUES($1,$2,$3,$4,'sent','incoming','text',$5,NULL)", [randomUUID(), owner, contact, `old-${i}`, new Date(cutoff.getTime() - 1000)]);
    await db.query("UPDATE zap_messages SET kind='audio',audio_data=$2,audio_mime='audio/ogg' WHERE owner_id=$1 AND text='old-0'", [owner, bytes]);
    for (const [text, time, direction, viewed] of [
      ['at-cutoff', cutoff, 'incoming', null],
      ['newer', new Date(cutoff.getTime() + 1000), 'incoming', null],
      ['old-outgoing', new Date(cutoff.getTime() - 1000), 'outgoing', null],
      ['already-viewed', new Date(cutoff.getTime() - 1000), 'incoming', new Date(cutoff.getTime() - 500)],
    ]) await db.query("INSERT INTO zap_messages(id,owner_id,contact_id,text,status,direction,kind,created_at,viewed_at) VALUES($1,$2,$3,$4,'sent',$5,'text',$6,$7)", [randomUUID(), owner, contact, text, direction, time, viewed]);
    const unread = async () => (await db.query("SELECT text FROM zap_messages WHERE owner_id=$1 AND direction='incoming' AND viewed_at IS NULL ORDER BY text", [owner])).rows.map(row => row.text);
    assert.equal((await unread()).length, 44);
    const before = (await db.query('SELECT id,text,status,direction,kind,created_at,audio_data,audio_mime FROM zap_messages ORDER BY id')).rows;
    await db.query('DELETE FROM schema_migrations WHERE version=19');
    await migrate(db);
    assert.deepEqual(await unread(), ['at-cutoff', 'newer']);
    assert.deepEqual((await db.query('SELECT id,text,status,direction,kind,created_at,audio_data,audio_mime FROM zap_messages ORDER BY id')).rows, before, 'all messages, audio bytes and delivery information survive');
    assert.equal((await db.query("SELECT viewed_at FROM zap_messages WHERE text='old-outgoing'")).rows[0].viewed_at, null);
    assert.equal(new Date((await db.query("SELECT viewed_at FROM zap_messages WHERE text='already-viewed'")).rows[0].viewed_at).getTime(), cutoff.getTime() - 500);
    await db.query("INSERT INTO zap_messages(id,owner_id,contact_id,text,status,direction,kind,created_at,viewed_at) VALUES($1,$2,$3,'later-delayed','sent','incoming','text',$4,NULL)", [randomUUID(), owner, contact, new Date(cutoff.getTime() - 2000)]);
    await migrate(db);
    assert.deepEqual(await unread(), ['at-cutoff', 'later-delayed', 'newer'], 'restarting does not run the cleanup again or erase later arrivals');
    assert.equal((await db.query('SELECT id FROM zap_contacts WHERE owner_id=$1', [owner])).rows.length, 1);
  } finally { await engine.close(); }
});

test('unread repair clears answered messages once, retaining newer unread and other accounts', async () => {
  const { db, engine } = await testDb();
  const owners = [randomUUID(), randomUUID()], contacts = [randomUUID(), randomUUID()];
  try {
    for (const [i, owner] of owners.entries()) {
      await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)', [owner, `repair-${i}`, 'unused']);
      await db.query("INSERT INTO zap_contacts(id,owner_id,name,phone) VALUES($1,$2,'Contato','5511999999999')", [contacts[i], owner]);
    }
    const add = async (owner: number, direction: string, age: number, text: string) => db.query("INSERT INTO zap_messages(id,owner_id,contact_id,text,status,direction,kind,created_at,viewed_at) VALUES($1,$2,$3,$4,'sent',$5,'text',now()+($6 * interval '1 second'),NULL)", [randomUUID(), owners[owner], contacts[owner], text, direction, age]);
    await add(0, 'incoming', -30, 'answered');
    await add(1, 'incoming', -30, 'other-account');
    await add(0, 'outgoing', -20, 'reply');
    await add(0, 'incoming', -10, 'new-unread');
    await add(0, 'incoming', -25, 'delayed-arrival');
    await db.query('DELETE FROM schema_migrations WHERE version=17');
    await migrate(db);
    const unread = async () => (await db.query("SELECT text FROM zap_messages WHERE direction='incoming' AND viewed_at IS NULL ORDER BY text")).rows.map(row => row.text);
    assert.deepEqual(await unread(), ['delayed-arrival', 'new-unread', 'other-account']);
    await add(0, 'incoming', -40, 'later-old-arrival');
    await migrate(db);
    assert.deepEqual(await unread(), ['delayed-arrival', 'later-old-arrival', 'new-unread', 'other-account'], 'the repair runs only once');
  } finally { await engine.close(); }
});

test('unread migration preserves existing history order, initializes it viewed once and retains later unread messages', async () => {
  const { db, engine } = await testDb();
  const owner = randomUUID(), contact = randomUUID(), older = randomUUID(), newer = randomUUID();
  try {
    await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)', [owner, 'legacy-unread', 'unused']);
    await db.query("INSERT INTO zap_contacts(id,owner_id,name,phone) VALUES($1,$2,'Legado','5511999999999')", [contact, owner]);
    await db.query("INSERT INTO zap_messages(id,owner_id,contact_id,text,status,direction,kind,created_at) VALUES($1,$2,$3,'Mais nova','sent','incoming','text',now())", [newer, owner, contact]);
    await db.query("INSERT INTO zap_messages(id,owner_id,contact_id,text,status,direction,kind,created_at) VALUES($1,$2,$3,'Mais antiga','sent','incoming','text',now()-interval '1 day')", [older, owner, contact]);
    await engine.exec('ALTER TABLE zap_messages DROP COLUMN viewed_at; ALTER TABLE zap_messages DROP COLUMN inbox_seq; DELETE FROM schema_migrations WHERE version=14;');
    await migrate(db);
    const rows = (await db.query('SELECT id,viewed_at FROM zap_messages ORDER BY inbox_seq')).rows;
    assert.deepEqual(rows.map(row => row.id), [older, newer]);
    assert.ok(rows.every(row => row.viewed_at));
    const fresh = randomUUID();
    await db.query("INSERT INTO zap_messages(id,owner_id,contact_id,text,status,direction,kind,viewed_at) VALUES($1,$2,$3,'Nova não vista','sent','incoming','text',NULL)", [fresh, owner, contact]);
    await migrate(db);
    assert.equal((await db.query('SELECT viewed_at FROM zap_messages WHERE id=$1', [fresh])).rows[0].viewed_at, null);
    assert.equal((await db.query('SELECT id FROM zap_messages ORDER BY inbox_seq DESC LIMIT 1')).rows[0].id, fresh);
  } finally { await engine.close(); }
});
