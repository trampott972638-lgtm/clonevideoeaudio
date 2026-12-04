import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID, randomBytes, createCipheriv } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DisconnectReason, getMediaKeys, DEFAULT_CONNECTION_CONFIG, generateLoginNode, generateRegistrationNode, proto, type SocketConfig } from '@whiskeysockets/baileys';
import { WhatsAppConnections } from '../server/zap-whatsapp.js';
import { testDb } from './helpers.js';

async function until(check: () => boolean) {
  for (let i = 0; i < 200; i++) { if (check()) return; await delay(10); }
  assert.fail('Expected socket activity');
}

test('pairing waits for the WhatsApp handshake, isolates sessions and reports expired codes', async () => {
  const { db, engine } = await testDb();
  const owners = [randomUUID(), randomUUID()];
  for (const [i, owner] of owners.entries()) await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$3,$4)', [owner, `zap${i}`, `Zap ${i}`, 'unused']);
  const sockets: { ev: EventEmitter; config: SocketConfig; requested: number; ready: boolean; ended: boolean }[] = [];
  const outbound: { jid: string; content: unknown; messageId?: string }[] = [];
  const profileLookups: string[] = [];
  let previewMissing = false, privacy = false;
  const factory = ((config: SocketConfig) => {
    const item = { ev: new EventEmitter(), config, requested: 0, ready: false, ended: false };
    sockets.push(item);
    return {
      ev: item.ev,
      waitForSocketOpen: async () => {},
      requestPairingCode: async () => {
        assert.ok(item.ready, 'must not request pairing on transport opening alone');
        item.requested++;
        item.ev.emit('creds.update', {});
        return 'ABCD1234';
      },
      end: () => { item.ended = true; },
      logout: async () => {},
      profilePictureUrl: async (jid: string, type: string) => {
        profileLookups.push(`${jid}:${type}`);
        if (privacy) throw { output: { statusCode: 403 } };
        if (previewMissing && type === 'preview') throw { output: { statusCode: 404 } };
        return 'https://pps.whatsapp.net/photo.jpg';
      },
      sendMessage: async (jid: string, content: unknown, options: { messageId?: string }) => { outbound.push({ jid, content, messageId: options.messageId }); return { key: { id: options.messageId || 'mock-id' } }; },
    };
  }) as unknown as ConstructorParameters<typeof WhatsAppConnections>[1];
  const connections = new WhatsAppConnections(db, factory);
  const received: string[] = [];
  connections.onMessages = async (owner, messages) => { for (const message of messages) received.push(`${owner}:${message.key.id}`); };
  try {
    const pairing = connections.pair(owners[0], '5511999999999');
    await until(() => sockets.length === 1);
    sockets[0].ev.emit('connection.update', { connection: 'connecting' });
    await delay(5);
    assert.equal(sockets[0].requested, 0);
    await assert.rejects(connections.pair(owners[0], '5511888888888'), /Aguarde/);
    assert.deepEqual(sockets[0].config.browser, ['Ubuntu', 'Chrome', '22.04.4']);
    assert.equal(sockets[0].config.syncFullHistory, true);
    // Validate the real Baileys wire payload: merely accepting configuration in
    // a mock socket did not catch the Desktop/DARWIN 428 regression.
    const wireConfig = { ...DEFAULT_CONNECTION_CONFIG, ...sockets[0].config };
    const registration = generateRegistrationNode(wireConfig.auth.creds, wireConfig);
    assert.equal(registration.webInfo?.webSubPlatform, proto.ClientPayload.WebInfo.WebSubPlatform.WEB_BROWSER);
    const props = proto.DeviceProps.decode(registration.devicePairingData!.deviceProps!);
    assert.equal(props.platformType, proto.DeviceProps.PlatformType.CHROME);
    assert.equal(props.requireFullSync, true);
    const login = generateLoginNode('5511999999999:1@s.whatsapp.net', wireConfig);
    assert.equal(login.webInfo?.webSubPlatform, proto.ClientPayload.WebInfo.WebSubPlatform.WEB_BROWSER);
    assert.equal(sockets[0].config.qrTimeout, 180000);
    sockets[0].ready = true;
    sockets[0].ev.emit('connection.update', { qr: 'private-challenge-not-displayed' });
    assert.deepEqual(await pairing, { status: 'pairing', code: 'ABCD1234' });
    assert.equal((await connections.status(owners[0])).code, 'ABCD1234');
    assert.equal((await connections.status(owners[1])).code, null);
    const second = connections.pair(owners[1], '5511888888888');
    await until(() => sockets.length === 2);
    sockets[1].ready = true;
    sockets[1].ev.emit('connection.update', { qr: 'second-challenge' });
    await second;
    sockets[0].ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { id: 'one' } }, { key: { id: 'two' } }] });
    sockets[1].ev.emit('messaging-history.set', { messages: [{ key: { id: 'offline' } }] });
    await until(() => received.length === 3);
    assert.deepEqual(new Set(received), new Set([`${owners[0]}:one`, `${owners[0]}:two`, `${owners[1]}:offline`]));
    const firstKeys = sockets[0].config.auth.keys, secondKeys = sockets[1].config.auth.keys;
    await firstKeys.set({ session: { example: Buffer.from('private session') } });
    assert.deepEqual(await secondKeys.get('session', ['example']), {});
    assert.deepEqual((await firstKeys.get('session', ['example'])).example, Buffer.from('private session'));
    sockets[0].ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: DisconnectReason.timedOut } } } });
    const expired = await connections.status(owners[0]);
    assert.equal(expired.code, null); assert.equal(expired.status, 'disconnected'); assert.match(expired.error!, /expirou/);
    assert.equal((await connections.status(owners[1])).code, 'ABCD1234');
    const restored = new WhatsAppConnections(db, factory);
    assert.equal((await restored.status(owners[0])).status, 'disconnected', 'incomplete pairing must not restore as a registered session');
    await restored.stop();
    sockets[1].ev.emit('connection.update', { connection: 'open' });
    const lid = '12345678901234567@lid';
    assert.equal(await connections.profilePhoto(owners[1], lid, '5511888888888'), 'https://pps.whatsapp.net/photo.jpg');
    assert.deepEqual(profileLookups, ['5511888888888@s.whatsapp.net:preview']);
    previewMissing = true; profileLookups.length = 0;
    await connections.profilePhoto(owners[1], lid, '5511888888888');
    assert.deepEqual(profileLookups, ['5511888888888@s.whatsapp.net:preview', `${lid}:preview`, '5511888888888@s.whatsapp.net:image']);
    privacy = true; profileLookups.length = 0;
    await assert.rejects(connections.profilePhoto(owners[1], lid, '5511888888888'));
    assert.equal(profileLookups.length, 1, 'a privacy refusal must stop further lookup attempts');
    assert.equal(await connections.sendText(owners[1], '12345678901234567@lid', 'Resposta escrita', 'TEXT-ID'), 'TEXT-ID');
    assert.equal(await connections.send(owners[1], '5511888888888', 'saved.ogg', 'AUDIO-ID'), 'AUDIO-ID');
    assert.deepEqual(outbound, [
      { jid: '12345678901234567@lid', content: { text: 'Resposta escrita' }, messageId: 'TEXT-ID' },
      { jid: '5511888888888@s.whatsapp.net', content: { audio: { url: 'saved.ogg' }, mimetype: 'audio/ogg; codecs=opus', ptt: true }, messageId: 'AUDIO-ID' },
    ]);
    const order: string[] = [];
    let releaseHistory!: () => void, historyStarted = false;
    const blockedHistory = new Promise<void>(resolve => { releaseHistory = resolve; });
    connections.onHistory = async () => { historyStarted = true; await blockedHistory; };
    connections.onMessages = async (_owner, messages) => { order.push(...messages.map(message => message.key.id!)); };
    connections.onChats = async (_owner, _chats, snapshot) => { assert.equal(snapshot, false); order.push('phone-read'); };
    try {
      sockets[1].ev.emit('messaging-history.set', { contacts: [], chats: [], messages: [] });
      await until(() => historyStarted);
      sockets[1].ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { id: 'before-read' } }] });
      sockets[1].ev.emit('chats.update', [{ id: '5511888888888@s.whatsapp.net', unreadCount: 0 }]);
      sockets[1].ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { id: 'after-read' } }] });
      await until(() => order.length === 3);
      assert.deepEqual(order, ['before-read', 'phone-read', 'after-read'], 'phone reads must stay ordered with live messages even during slow history imports');
    } finally { releaseHistory(); }
  } finally { await connections.stop(); await engine.close(); }
});

test('socket closure before or during code generation never returns an invalid pairing code', async () => {
  const { db, engine } = await testDb();
  const owner = randomUUID();
  await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$3,$4)', [owner, 'closed', 'Closed', 'unused']);
  let ev: EventEmitter | undefined;
  let requestCount = 0;
  const factory = (() => {
    ev = new EventEmitter();
    return { ev, end() {}, logout: async () => {}, requestPairingCode: async () => {
      requestCount++;
      ev!.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 428 } } } });
      return 'INVALID1';
    } };
  }) as unknown as ConstructorParameters<typeof WhatsAppConnections>[1];
  const connections = new WhatsAppConnections(db, factory);
  try {
    const early = assert.rejects(connections.pair(owner, '5511999999999'), /interrompida/);
    await until(() => !!ev);
    ev!.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 428 } } } });
    await early;
    assert.equal(requestCount, 0);
    ev = undefined;
    const during = assert.rejects(connections.pair(owner, '5511999999999'), /interrompida/);
    await until(() => !!ev);
    (ev as unknown as EventEmitter).emit('connection.update', { qr: 'challenge' });
    await during;
    assert.equal(requestCount, 1);
    assert.equal((await connections.status(owner)).code, null);
  } finally { await connections.stop(); await engine.close(); }
});

test('expired media returned as a Boom HTTP error is reuploaded once and decrypted without generating voice', async () => {
  const { db, engine } = await testDb();
  const owner = randomUUID();
  await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)', [owner, 'expired-audio', 'unused']);
  const mediaKey = randomBytes(32), keys = await getMediaKeys(mediaKey, 'audio');
  const plaintext = Buffer.from('original WhatsApp voice message');
  const cipher = createCipheriv('aes-256-cbc', keys.cipherKey, keys.iv);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final(), Buffer.alloc(10)]);
  const message = { key: { remoteJid: '5511999999999@s.whatsapp.net', id: 'MEDIA' }, message: { audioMessage: { url: 'https://mmg.whatsapp.net/v/expired', directPath: '/v/expired', mediaKey } } };
  let ev: EventEmitter | undefined, renewals = 0, requests = 0;
  const factory = (() => {
    ev = new EventEmitter();
    return { ev, end() {}, logout: async () => {}, requestPairingCode: async () => 'CODE1234', updateMediaMessage: async () => { renewals++; return { ...message, message: { audioMessage: { ...message.message.audioMessage, directPath: '/v/fresh', url: 'https://mmg.whatsapp.net/v/fresh' } } }; } };
  }) as unknown as ConstructorParameters<typeof WhatsAppConnections>[1];
  const connections = new WhatsAppConnections(db, factory), originalFetch = globalThis.fetch;
  try {
    const pairing = connections.pair(owner, '5511888888888');
    await until(() => !!ev); ev!.emit('connection.update', { qr: 'challenge' }); await pairing;
    ev!.emit('connection.update', { connection: 'open' });
    globalThis.fetch = async input => { requests++; return String(input).endsWith('/expired') ? new Response('', { status: 410 }) : new Response(new Uint8Array(encrypted)); };
    assert.deepEqual(await connections.downloadAudio(owner, message), plaintext);
    assert.equal(renewals, 1); assert.equal(requests, 2);
    globalThis.fetch = async () => new Response('', { status: 500 });
    await assert.rejects(connections.downloadAudio(owner, message));
    assert.equal(renewals, 1, 'server failures must not trigger repeated reupload');
  } finally { globalThis.fetch = originalFetch; await connections.stop(); await engine.close(); }
});
