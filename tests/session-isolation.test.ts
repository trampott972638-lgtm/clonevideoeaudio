import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { testDb } from './helpers.js';
import { parseConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { ElevenLabs } from '../server/elevenlabs.js';
import { adminCookieName, cookieName, hashToken } from '../server/auth.js';

test('admin and user logins use independent cookies and CSRF tokens; logging out one preserves the other', async () => {
  const { db, engine } = await testDb();
  const env = { DATABASE_URL: 'test', ADMIN_PASSWORD: 'admin-stable', APP_ORIGIN: 'http://localhost', ELEVENLABS_API_KEY: 'test' };
  const c = parseConfig(env), provider = new ElevenLabs('test');
  const server = createApp(db, c, provider).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  const jar = new Map<string, string>();
  const request = (url: string, method = 'GET', body?: unknown, csrf?: string, cookieOverride?: string) => fetch(base + url, { method, headers: { origin: c.APP_ORIGIN, 'content-type': 'application/json', cookie: cookieOverride ?? [...jar].map(([name, value]) => `${name}=${value}`).join('; '), ...(csrf ? { 'x-csrf-token': csrf } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const login = async (url: string, body: unknown) => {
    const res = await request(url, 'POST', body); assert.equal(res.status, 200);
    const [cookie] = res.headers.get('set-cookie')!.split(';'); const separator = cookie.indexOf('=');
    jar.set(cookie.slice(0, separator), cookie.slice(separator + 1));
    return (await res.json()).csrf as string;
  };
  try {
    const adminCsrf = await login('/admin/login', { password: env.ADMIN_PASSWORD });
    assert.ok(jar.has(adminCookieName)); assert.equal(jar.has(cookieName), false);
    const created = await request('/admin/users', 'POST', { username: 'only-login', password: 'user-password' }, adminCsrf);
    assert.equal(created.status, 201); assert.equal((await created.json()).name, 'only-login');
    const userCsrf = await login('/login', { username: 'only-login', password: 'user-password' });
    assert.ok(jar.has(adminCookieName) && jar.has(cookieName)); assert.notEqual(adminCsrf, userCsrf);
    assert.equal((await (await request('/session')).json()).role, 'user');
    assert.equal((await (await request('/admin/session')).json()).role, 'admin');
    assert.equal((await request('/admin/users')).status, 200);
    assert.equal((await request('/voices')).status, 200);
    assert.equal((await request('/admin/users', 'POST', { username: 'wrong-csrf', password: 'x' }, userCsrf)).status, 403);
    assert.equal((await request('/admin/users', 'GET', undefined, undefined, `${cookieName}=${jar.get(cookieName)}`)).status, 403);
    assert.equal((await request('/voices', 'GET', undefined, undefined, `${adminCookieName}=${jar.get(adminCookieName)}`)).status, 403);
    const userLogout = await request('/logout', 'POST', undefined, userCsrf);
    assert.equal(userLogout.status, 204); assert.match(userLogout.headers.get('set-cookie')!, /^vox_session_v2=;/);
    jar.delete(cookieName);
    assert.equal((await request('/admin/session')).status, 200);
    const nextUserCsrf = await login('/login', { username: 'only-login', password: 'user-password' });
    const adminLogout = await request('/admin/logout', 'POST', undefined, adminCsrf);
    assert.equal(adminLogout.status, 204); assert.match(adminLogout.headers.get('set-cookie')!, /^vox_admin_session_v1=;/);
    jar.delete(adminCookieName);
    assert.equal((await request('/voices')).status, 200);
    assert.equal((await request('/logout', 'POST', undefined, nextUserCsrf)).status, 204);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await engine.close(); }
});

test('admin sessions survive a process restart with the same password and are revoked when that password changes', async () => {
  const { db, engine } = await testDb();
  const env = { DATABASE_URL: 'test', ADMIN_PASSWORD: 'same-password', APP_ORIGIN: 'http://localhost', ELEVENLABS_API_KEY: 'test' };
  const first = parseConfig(env), restarted = parseConfig(env), changed = parseConfig({ ...env, ADMIN_PASSWORD: 'changed-password' });
  let server: Server | undefined;
  const listen = async (c: typeof first) => {
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    server = createApp(db, c, new ElevenLabs('test')).listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server!.once('listening', resolve));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  };
  try {
    let base = await listen(first);
    const login = await fetch(base + '/admin/login', { method: 'POST', headers: { origin: first.APP_ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ password: env.ADMIN_PASSWORD }) });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    const token = cookie.split('=')[1];
    assert.notEqual(first.ADMIN_PASSWORD_HASH, restarted.ADMIN_PASSWORD_HASH);
    base = await listen(restarted);
    assert.equal((await fetch(base + '/admin/session', { headers: { cookie } })).status, 200);
    assert.equal((await fetch(base + '/admin/users', { headers: { cookie } })).status, 200);
    base = await listen(changed);
    assert.equal((await fetch(base + '/admin/session', { headers: { cookie } })).status, 401);
    await db.query("UPDATE sessions SET expires_at=now()-interval '1 second' WHERE token_hash=$1", [hashToken(token)]);
    base = await listen(restarted);
    assert.equal((await fetch(base + '/admin/session', { headers: { cookie } })).status, 401);
  } finally { if (server) await new Promise<void>(resolve => server!.close(() => resolve())); await engine.close(); }
});
