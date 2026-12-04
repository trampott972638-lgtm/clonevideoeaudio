import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { BufferJSON, DEFAULT_CONNECTION_CONFIG, DisconnectReason, initAuthCreds, type SocketConfig, type WAVersion } from '@whiskeysockets/baileys';
import { WhatsAppWebVersion, whatsappRetryDelay } from '../server/zap-whatsapp-version.js';
import { WhatsAppConnections } from '../server/zap-whatsapp.js';
import { testDb } from './helpers.js';
import { AppError } from '../server/errors.js';

async function until(check: () => boolean) {
  for (let i = 0; i < 250; i++) { if (check()) return; await delay(10); }
  assert.fail('Expected reconnect activity');
}

test('WhatsApp Web version lookup is shared/cached and a 405 forces a new authoritative lookup', async () => {
  let calls = 0, now = 1000;
  const first: WAVersion = [2, 3000, 1100000001], next: WAVersion = [2, 3000, 1100000002];
  const versions = new WhatsAppWebVersion(async () => { calls++; await delay(5); return { version: calls === 1 ? first : next, isLatest: true }; }, () => now);
  const all = await Promise.all(Array.from({ length: 10 }, () => versions.get()));
  assert.equal(calls, 1); all.forEach(version => assert.deepEqual(version, first));
  assert.deepEqual(await versions.get(), first); assert.equal(calls, 1);
  versions.reject(first);
  assert.deepEqual(await versions.get(), next); assert.equal(calls, 2);
  now += 600001;
  await versions.get(); assert.equal(calls, 3);
});

test('failed live lookup is bounded and never falls back to a protocol already rejected with 405', async () => {
  let calls = 0, now = 1000;
  const version = DEFAULT_CONNECTION_CONFIG.version;
  const versions = new WhatsAppWebVersion(async () => { calls++; return { version, isLatest: false }; }, () => now);
  assert.deepEqual(await versions.get(), version);
  versions.reject(version);
  await assert.rejects(versions.get(), /sessão foi mantida/);
  assert.equal(calls, 1, 'polling must not bypass the failed-lookup cooldown');
  now += 30001;
  await assert.rejects(versions.get(), /sessão foi mantida/); assert.equal(calls, 2);
});

test('reconnect delay grows, caps at five minutes, and only the first required restart is immediate', () => {
  assert.deepEqual([1, 2, 3, 4, 7, 30].map(attempt => whatsappRetryDelay(attempt, 503, () => 0)), [5000, 10000, 20000, 40000, 300000, 300000]);
  assert.equal(whatsappRetryDelay(1, 515), 1000);
  assert.equal(whatsappRetryDelay(2, 515, () => 0), 10000);
  assert.equal(whatsappRetryDelay(1, 405, () => 1), 6000);
});

test('405 refreshes version, 503 preserves auth, repeated/late closes cannot multiply sockets and only stable sessions reset backoff', async () => {
  const { db, engine } = await testDb(), owner = randomUUID();
  await db.query("INSERT INTO users(id,username,name,password_hash) VALUES($1,'reconnect','Reconnect','unused')", [owner]);
  const creds = initAuthCreds(); creds.registered = true;
  await db.query("INSERT INTO zap_auth(owner_id,key,value) VALUES($1,'creds',$2)", [owner, JSON.stringify(creds, BufferJSON.replacer)]);
  await db.query("INSERT INTO zap_auth(owner_id,key,value) VALUES($1,'session:private',$2)", [owner, JSON.stringify(Buffer.from('private-key'), BufferJSON.replacer)]);
  const sockets: { ev: EventEmitter; config: SocketConfig; ended: number; logouts: number }[] = [];
  const factory = ((config: SocketConfig) => {
    const item = { ev: new EventEmitter(), config, ended: 0, logouts: 0 }; sockets.push(item);
    return { ev: item.ev, end: () => { item.ended++; item.ev.emit('connection.update', { connection: 'close' }); }, logout: async () => { item.logouts++; } };
  }) as unknown as ConstructorParameters<typeof WhatsAppConnections>[1];
  let revision = 1, now = 1000;
  const rejected: string[] = [], attempts: number[] = [];
  const connections = new WhatsAppConnections(db, factory, undefined, {
    versions: { get: async () => [2, 3000, 1100000000 + revision], reject: version => { rejected.push(version!.join('.')); revision++; } },
    now: () => now,
    retryDelay: attempt => { attempts.push(attempt); return 10; },
  });
  const close = (index: number, code: number) => sockets[index].ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: code } } } });
  try {
    await connections.ensure(owner);
    assert.deepEqual(sockets[0].config.version, [2, 3000, 1100000001]);
    close(0, 405); close(0, 405);
    sockets[0].ev.emit('connection.update', { connection: 'open' });
    assert.equal((await connections.status(owner)).status, 'connecting', 'a late open from a closed socket must not pretend it is connected');
    assert.deepEqual(attempts, [1]);
    await until(() => sockets.length === 2);
    assert.deepEqual(rejected, ['2.3000.1100000001']);
    assert.deepEqual(sockets[1].config.version, [2, 3000, 1100000002]);
    assert.equal(sockets[0].ended, 1);
    sockets[1].ev.emit('connection.update', { connection: 'open' }); now += 5000;
    close(1, 503);
    assert.match((await connections.status(owner)).error!, /sessão foi mantida/);
    await until(() => sockets.length === 3);
    assert.deepEqual(attempts, [1, 2], 'a five-second successful connection is still flapping');
    assert.equal((await db.query('SELECT key FROM zap_auth WHERE owner_id=$1', [owner])).rows.length, 2, 'transient disconnects must not erase credentials or keys');
    assert.ok(sockets.every(socket => socket.logouts === 0));
    sockets[2].ev.emit('connection.update', { connection: 'open' }); now += 61000;
    close(2, 408);
    await until(() => sockets.length === 4);
    assert.deepEqual(attempts, [1, 2, 1]);
    close(3, DisconnectReason.connectionReplaced);
    await delay(40);
    assert.equal(sockets.length, 4); assert.equal((await connections.status(owner)).status, 'disconnected');
    assert.match((await connections.status(owner)).error!, /Outra conexão/);
    assert.equal((await db.query('SELECT key FROM zap_auth WHERE owner_id=$1', [owner])).rows.length, 2);
  } finally { await connections.stop(); await engine.close(); }
});

test('a failed reconnection remains scheduled, while logout and server stop cancel reconnection', async () => {
  const { db, engine } = await testDb(), owner = randomUUID();
  await db.query("INSERT INTO users(id,username,name,password_hash) VALUES($1,'retry-failure','Retry','unused')", [owner]);
  const creds = initAuthCreds(); creds.registered = true;
  await db.query("INSERT INTO zap_auth(owner_id,key,value) VALUES($1,'creds',$2)", [owner, JSON.stringify(creds, BufferJSON.replacer)]);
  const sockets: EventEmitter[] = []; let lookups = 0;
  const factory = (() => { const ev = new EventEmitter(); sockets.push(ev); return { ev, end() {}, logout: async () => {} }; }) as unknown as ConstructorParameters<typeof WhatsAppConnections>[1];
  const connections = new WhatsAppConnections(db, factory, undefined, { versions: { get: async () => { if (++lookups === 2) throw new AppError(503, 'Temporary version lookup failure'); return [2, 3000, 1100000001]; }, reject() {} }, retryDelay: () => 10 });
  try {
    await connections.ensure(owner);
    sockets[0].emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 405 } } } });
    await until(() => sockets.length === 2);
    assert.equal(lookups, 3, 'a failed lookup must not strand the connection forever');
    sockets[1].emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } });
    await delay(30);
    assert.equal(sockets.length, 2); assert.equal((await db.query('SELECT key FROM zap_auth WHERE owner_id=$1', [owner])).rows.length, 0);
    await connections.stop(); await delay(30); assert.equal(sockets.length, 2);
  } finally { await connections.stop(); await engine.close(); }
});

test('shutdown cancels a pending reconnect without logging out; a restored session stays usable and explicit disconnect clears it', async () => {
  const { db, engine } = await testDb(), owner = randomUUID();
  await db.query("INSERT INTO users(id,username,name,password_hash) VALUES($1,'stop-reconnect','Stop','unused')", [owner]);
  const creds = initAuthCreds(); creds.registered = true;
  await db.query("INSERT INTO zap_auth(owner_id,key,value) VALUES($1,'creds',$2)", [owner, JSON.stringify(creds, BufferJSON.replacer)]);
  const events: EventEmitter[] = []; let logouts = 0;
  const factory = (() => { const ev = new EventEmitter(); events.push(ev); return { ev, end() {}, logout: async () => { logouts++; } }; }) as unknown as ConstructorParameters<typeof WhatsAppConnections>[1];
  const first = new WhatsAppConnections(db, factory, undefined, { retryDelay: () => 10 });
  const restored = new WhatsAppConnections(db, factory, undefined, { retryDelay: () => 10 });
  try {
    await first.ensure(owner);
    events[0].emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 503 } } } });
    await first.stop(); await delay(30);
    assert.equal(events.length, 1); assert.equal(logouts, 0);
    assert.equal((await db.query('SELECT key FROM zap_auth WHERE owner_id=$1', [owner])).rows.length, 1);
    await restored.restore(); assert.equal(events.length, 2);
    events[1].emit('connection.update', { connection: 'open' });
    assert.equal((await restored.status(owner)).status, 'connected');
    await restored.disconnect(owner); await delay(30);
    assert.equal(events.length, 2); assert.equal(logouts, 1);
    assert.equal((await db.query('SELECT key FROM zap_auth WHERE owner_id=$1', [owner])).rows.length, 0);
    assert.equal((await restored.status(owner)).status, 'disconnected');
  } finally { await first.stop(); await restored.stop(); await engine.close(); }
});

test('explicit disconnect cancels an in-flight restore and old authentication callbacks cannot resurrect credentials', async () => {
  const { db, engine } = await testDb(), owner = randomUUID();
  await db.query("INSERT INTO users(id,username,name,password_hash) VALUES($1,'reset-race','Reset','unused')", [owner]);
  const creds = initAuthCreds(); creds.registered = true;
  const saveCreds = () => db.query("INSERT INTO zap_auth(owner_id,key,value) VALUES($1,'creds',$2)", [owner, JSON.stringify(creds, BufferJSON.replacer)]);
  await saveCreds();
  const configs: SocketConfig[] = []; let release!: () => void, lookupStarted = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const factory = ((config: SocketConfig) => { configs.push(config); return { ev: new EventEmitter(), end() {}, logout: async () => {} }; }) as unknown as ConstructorParameters<typeof WhatsAppConnections>[1];
  const opening = new WhatsAppConnections(db, factory, undefined, { versions: { get: async () => { lookupStarted = true; await gate; return [2, 3000, 1100000001]; }, reject() {} } });
  const active = new WhatsAppConnections(db, factory);
  const query = db.query.bind(db);
  let releaseSave!: () => void;
  try {
    const restore = opening.ensure(owner); await until(() => lookupStarted);
    const disconnect = opening.disconnect(owner); release();
    await restore; await disconnect;
    assert.equal(configs.length, 0, 'a cancelled lookup must not open a new socket');
    await saveCreds(); await active.ensure(owner);
    let saving = false;
    const savingGate = new Promise<void>(resolve => { releaseSave = resolve; });
    db.query = (async (sql: string, params?: unknown[]) => {
      if (sql.startsWith('INSERT INTO zap_auth') && params?.[1] === 'session:pending') { saving = true; await savingGate; }
      return query(sql, params);
    }) as typeof db.query;
    const write = configs[0].auth.keys.set({ session: { pending: Buffer.from('pending-key') } });
    await until(() => saving);
    let closed = false;
    const reset = active.disconnect(owner).then(() => { closed = true; });
    await delay(10); assert.equal(closed, false, 'cleanup must drain the in-flight authentication write');
    releaseSave(); await write; await reset;
    assert.equal((await db.query('SELECT key FROM zap_auth WHERE owner_id=$1', [owner])).rows.length, 0);
    await configs[0].auth.keys.set({ session: { stale: Buffer.from('must-not-return') } });
    assert.deepEqual(await configs[0].auth.keys.get('session', ['stale']), {});
    assert.equal((await db.query('SELECT key FROM zap_auth WHERE owner_id=$1', [owner])).rows.length, 0);
  } finally { release(); releaseSave?.(); db.query = query as typeof db.query; await opening.stop(); await active.stop(); await engine.close(); }
});
