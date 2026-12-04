import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { encodeSyncdPatch, newLTHashState, proto, type WASocket, type BinaryNode } from '@whiskeysockets/baileys';
import { ZapReadState, whatsappReadState } from '../server/zap-read-state.js';
import { ZapChat } from '../server/zap-chat.js';
import { ZapMirror } from '../server/zap-mirror.js';
import { testDb } from './helpers.js';

test('read-state repair decodes authenticated WhatsApp patches without changing socket auth or remote read status', async () => {
  const keyId = randomBytes(8).toString('base64'), key = { keyData: randomBytes(32) };
  const now = Math.floor(Date.now() / 1000) - 60;
  const jid = '5511999999999@s.whatsapp.net', other = '5511888888888@s.whatsapp.net';
  let state = newLTHashState();
  const patches: proto.ISyncdPatch[] = [];
  for (const [address, read] of [[jid, true], [other, true], [other, false]] as const) {
    const result = await encodeSyncdPatch({ type: 'regular_low', apiVersion: 3, operation: proto.SyncdMutation.SyncdOperation.SET, index: ['markChatAsRead', address], syncAction: { markChatAsReadAction: { read, messageRange: { lastMessageTimestamp: now } } } }, keyId, state, async () => key);
    state = result.state; patches.push({ ...result.patch, version: { version: state.version } });
  }
  const requests: BinaryNode[] = [];
  const socket = {
    query: async (node: BinaryNode) => {
      requests.push(node);
      return { tag: 'iq', attrs: {}, content: [{ tag: 'sync', attrs: {}, content: [{ tag: 'collection', attrs: { name: 'regular_low', has_more_patches: 'false' }, content: patches.map(patch => ({ tag: 'patch', attrs: {}, content: Buffer.from(proto.SyncdPatch.encode(patch).finish()) })) }] }] };
    },
    authState: { keys: { get: async (type: string, ids: string[]) => { assert.equal(type, 'app-state-sync-key'); assert.ok(ids.every(id => id === keyId)); return { [keyId]: key }; }, set: async () => assert.fail('Repair must never rewrite socket auth state') } },
  } as unknown as Pick<WASocket, 'query' | 'authState'>;
  assert.deepEqual(await whatsappReadState(socket), [{ jid, timestamp: new Date(now * 1000) }]);
  assert.equal(requests.length, 1);
  const sync = requests[0].content as BinaryNode[], collection = sync[0].content as BinaryNode[];
  assert.deepEqual(collection[0].attrs, { name: 'regular_low', version: '0', return_snapshot: 'true' });
  const malformed = { ...socket, query: async () => ({ tag: 'iq', attrs: {}, content: [] }) } as unknown as Pick<WASocket, 'query' | 'authState'>;
  await assert.rejects(whatsappReadState(malformed), /unavailable/);
});

test('phone read receipts, read replays and persisted read boundaries remove stale counts while preserving later messages', async () => {
  const { db, engine } = await testDb();
  const owners = [randomUUID(), randomUUID()], jid = '5511999999999@s.whatsapp.net', time = Math.floor(Date.now() / 1000) - 60;
  for (const [i, owner] of owners.entries()) await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)', [owner, `phone-read-${i}`, 'unused']);
  const chat = new ZapChat(db, { resolvePhone: async () => undefined, downloadAudio: async () => assert.fail('No audio downloads') });
  const mirror = new ZapMirror(db, chat);
  const capture = (id: string, timestamp = time, status?: number, owner = owners[0]) => chat.capture(owner, { key: { id, remoteJid: jid, fromMe: false }, messageTimestamp: timestamp, status, message: { conversation: id } });
  const unread = async (owner = owners[0]) => (await db.query("SELECT text FROM zap_messages WHERE owner_id=$1 AND direction='incoming' AND viewed_at IS NULL ORDER BY text", [owner])).rows.map(row => row.text);
  try {
    await capture('old-one'); await capture('old-two', time + 1); await capture('newer', time + 2);
    await capture('same-second-after', time + 1);
    await capture('other-user', time, undefined, owners[1]);
    await chat.receipts(owners[0], [{ key: { remoteJid: jid, id: 'old-two', fromMe: false }, update: { status: proto.WebMessageInfo.Status.DELIVERY_ACK } }]);
    assert.equal((await unread()).length, 4, 'delivery is not reading');
    await chat.receipts(owners[0], [{ key: { remoteJid: jid, id: 'old-two', fromMe: false }, update: { status: proto.WebMessageInfo.Status.READ, messageTimestamp: time + 100 } }]);
    assert.deepEqual(await unread(), ['newer', 'same-second-after'], 'read-self preserves later same-second messages and ignores the receipt timestamp');
    assert.deepEqual(await unread(owners[1]), ['other-user']);
    await capture('late-old', time - 10);
    assert.deepEqual(await unread(), ['newer', 'same-second-after'], 'a delayed already-read message cannot resurrect the badge');
    await capture('newer', time + 2, proto.WebMessageInfo.Status.READ);
    assert.deepEqual(await unread(), [], 'a replay with READ also repairs an existing unread record');
    await capture('read-at-arrival', time + 3, proto.WebMessageInfo.Status.READ);
    assert.deepEqual(await unread(), []);
    await capture('snapshot-old', time + 4); await capture('snapshot-new', time + 5);
    await mirror.chats(owners[0], [{ id: jid, conversationTimestamp: time + 4 }], true);
    assert.deepEqual(await unread(), ['snapshot-new'], 'a full snapshot omitting zero unread clears old messages only');
    await mirror.chats(owners[0], [{ id: jid, conversationTimestamp: time + 5 }]);
    assert.deepEqual(await unread(), ['snapshot-new'], 'an omitted unread field on a partial live update does nothing');
    const anotherChat = new ZapChat(db, { resolvePhone: async () => undefined, downloadAudio: async () => Buffer.alloc(0) });
    await anotherChat.capture(owners[0], { key: { remoteJid: jid, id: 'late-after-restart' }, messageTimestamp: time + 3, message: { conversation: 'late-after-restart' } });
    assert.deepEqual(await unread(), ['snapshot-new'], 'the read boundary survives service restarts');
    await anotherChat.stop();
  } finally { await chat.stop(); await engine.close(); }
});

test('existing badges are repaired from WhatsApp read state once per account, without clearing actual unread messages', async () => {
  const { db, engine } = await testDb();
  const owners = [randomUUID(), randomUUID()], time = Math.floor(Date.now() / 1000) - 60, jid = '5511999999999@s.whatsapp.net';
  for (const [i, owner] of owners.entries()) await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)', [owner, `old-badge-${i}`, 'unused']);
  const chat = new ZapChat(db, { resolvePhone: async () => undefined, downloadAudio: async () => Buffer.alloc(0) });
  const add = (owner: string, id: string, timestamp: number) => chat.capture(owner, { key: { id, remoteJid: jid }, messageTimestamp: timestamp, message: { conversation: id } });
  let queries = 0;
  const repair = new ZapReadState(db, async owner => {
    queries++; assert.equal(owner, owners[0]);
    await add(owner, 'during-repair', time);
    return [{ jid, timestamp: new Date(time * 1000) }];
  });
  try {
    await add(owners[0], 'old-false-unread', time - 1); await add(owners[0], 'still-unread', time + 1); await add(owners[1], 'separate-account', time - 1);
    repair.prepare(owners[0]); repair.prepare(owners[0]); await repair.stop();
    const unread = (await db.query("SELECT text FROM zap_messages WHERE viewed_at IS NULL ORDER BY text")).rows.map(row => row.text);
    assert.deepEqual(unread, ['during-repair', 'separate-account', 'still-unread']); assert.equal(queries, 1);
    const restarted = new ZapReadState(db, async () => assert.fail('Successful repair must not repeatedly download the full state'));
    restarted.prepare(owners[0]); await restarted.stop();
    const failed = new ZapReadState(db, async () => { throw new Error('Network down'); });
    failed.prepare(owners[1]); await failed.stop();
    assert.equal((await db.query("SELECT key FROM zap_auth WHERE owner_id=$1 AND key='zap-read-state-v1'", [owners[1]])).rows.length, 0, 'a failed repair remains eligible for retry');
    assert.equal((await db.query("SELECT text FROM zap_messages WHERE owner_id=$1 AND viewed_at IS NULL", [owners[1]])).rows[0].text, 'separate-account', 'network failure must not clear anything');
  } finally { await repair.stop(); await chat.stop(); await engine.close(); }
});
