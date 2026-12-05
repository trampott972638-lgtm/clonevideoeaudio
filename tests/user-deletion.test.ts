import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { testDb } from './helpers.js';
import { parseConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { ElevenLabs } from '../server/elevenlabs.js';
import { newSession, cookieName, hashToken } from '../server/auth.js';
import { AppError } from '../server/errors.js';
import { Zap } from '../server/zap.js';

async function fixture(processing = false) {
  const { db, engine } = await testDb();
  const root = await mkdtemp(path.join(tmpdir(), 'vox-delete-user-'));
  const config = parseConfig({ DATABASE_URL: 'test', ADMIN_PASSWORD: 'admin', APP_ORIGIN: 'http://localhost', DATA_DIR: root, ELEVENLABS_API_KEY: 'test' });
  const a = randomUUID(), b = randomUUID();
  const records: Record<string, { voice: string; job: string; pending: string; contact: string; sample: string; output: string; upload: string; zapFile: string }> = {};
  for (const [owner, username] of [[a, 'delete-a'], [b, 'keep-b']]) {
    await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$3,$4)', [owner, username, username, 'unused']);
    const voice = randomUUID(), job = randomUUID(), pending = randomUUID(), contact = randomUUID();
    const sample = `samples/${voice}-0.mp3`, output = `outputs/${job}.ogg`, upload = `uploads/${randomUUID()}.wav`, zapFile = `zap/${owner}/demo.ogg`;
    for (const file of [sample, output, upload, zapFile, `zap/${owner}/interrupted.ogg.part`, `outputs/${job}-restore-leftover.part`]) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), username);
    }
    await db.query("INSERT INTO voices(id,name,elevenlabs_id,status,owner_id,sample_path) VALUES($1,$2,$3,'ready',$4,$5)", [voice, username, 'remote-' + owner, owner, sample]);
    await db.query('INSERT INTO voice_samples(id,voice_id,position,file_name,file_path) VALUES($1,$2,0,$3,$4)', [randomUUID(), voice, 'sample.mp3', sample]);
    await db.query("INSERT INTO jobs(id,kind,voice_id,payload,request_key,fingerprint,status,output_path) VALUES($1,'generate',$2,$3,$4,$5,$6,$7)", [job, voice, JSON.stringify({ text: 'private' }), randomUUID(), 'fingerprint', processing && owner === a ? 'processing' : 'completed', output]);
    await db.query("INSERT INTO jobs(id,kind,voice_id,payload,request_key,fingerprint) VALUES($1,'clone',$2,$3,$4,$5)", [pending, voice, JSON.stringify({ files: [upload] }), randomUUID(), 'upload']);
    await db.query('INSERT INTO zap_contacts(id,owner_id,name,phone) VALUES($1,$2,$3,$4)', [contact, owner, username, '5511999999999']);
    for (const target of [contact, null]) await db.query('INSERT INTO zap_recordings(id,owner_id,contact_id,voice_id,voice_name,request_key,fingerprint,duration_seconds,source_data) VALUES($1,$2,$3,$4,$5,$6,$7,1,$8)', [randomUUID(), owner, target, 'remote-' + owner, username, randomUUID(), 'recording', Buffer.from('private recording')]);
    await db.query('INSERT INTO zap_messages(id,owner_id,contact_id,voice_id,text,request_key,fingerprint,audio_path) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [randomUUID(), owner, contact, 'remote-' + owner, 'private message', randomUUID(), 'message', zapFile]);
    await db.query('INSERT INTO zap_previews(id,owner_id,voice_id,audio_path,audio_data) VALUES($1,$2,$3,$4,$5)', [randomUUID(), owner, 'premade', zapFile, Buffer.from('private demo')]);
    await db.query('INSERT INTO zap_preferences(owner_id,voice_id) VALUES($1,$2)', [owner, 'premade']);
    await db.query('INSERT INTO zap_auth(owner_id,key,value) VALUES($1,$2,$3)', [owner, 'creds', '{}']);
    const reference=`uploads/environment-reference-${owner}.png`;
    await writeFile(path.join(root,reference),username);
    await db.query("INSERT INTO environment_jobs(id,owner_id,request_key,fingerprint,model,scene_path,face_path,reference_paths,status) VALUES($1,$2,$3,'environment','image-model',$4,$4,$5,'pending')",[randomUUID(),owner,randomUUID(),upload,JSON.stringify([reference])]);
    records[owner] = { voice, job, pending, contact, sample, output, upload, zapFile };
  }
  let providerFailure = false;
  const deletedRemote: string[] = [], revoked: string[] = [];
  const provider = new ElevenLabs('test');
  provider.delete = async voice => { if (providerFailure) throw new AppError(503, 'Provedor temporariamente indisponível.'); deletedRemote.push(voice); };
  const zap = new Zap(db, config, provider);
  const revoke = zap.connections.revoke.bind(zap.connections);
  zap.connections.revoke = async owner => { revoked.push(owner); await revoke(owner); };
  const admin = await newSession(db, { role: 'admin', adminVersion: config.ADMIN_SESSION_VERSION });
  const sa = await newSession(db, { role: 'user', userId: a }), sb = await newSession(db, { role: 'user', userId: b });
  const server = createApp(db, config, provider, () => true, zap).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  const request = (session: typeof sa | undefined, endpoint: string, method = 'GET', body?: unknown, csrf?: string) => fetch(base + endpoint, { method, headers: { origin: config.APP_ORIGIN, 'content-type': 'application/json', ...(session ? { cookie: `${cookieName}=${session.token}`, 'x-csrf-token': csrf ?? session.csrf } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { db, engine, root, config, provider, a, b, records, deletedRemote, revoked, admin, sa, sb, request, failProvider(value: boolean) { providerFailure = value; }, async close() { await new Promise<void>(resolve => server.close(() => resolve())); await zap.stop(); await engine.close(); await rm(root, { recursive: true, force: true }); } };
}

test('admin deletion removes all account data, remote clones and files without affecting the other user', async () => {
  const f = await fixture();
  const endpoint = '/admin/users/' + f.a;
  try {
    assert.equal((await f.request(undefined, endpoint, 'DELETE')).status, 401);
    assert.equal((await f.request(f.sb, endpoint, 'DELETE')).status, 403);
    assert.equal((await f.request(f.admin, endpoint, 'DELETE', undefined, 'invalid-csrf')).status, 403);
    assert.equal((await f.request(f.admin, '/admin/users/not-a-uuid', 'DELETE')).status, 422);
    assert.deepEqual(f.deletedRemote, []);
    const response = await f.request(f.admin, endpoint, 'DELETE');
    assert.equal(response.status, 204, await response.text());
    assert.deepEqual(f.deletedRemote, ['remote-' + f.a]); assert.deepEqual(f.revoked, [f.a]);
    assert.equal((await f.request(f.sa, '/session')).status, 401);
    assert.equal((await f.request(f.sb, '/session')).status, 200);
    for (const table of ['zap_messages', 'zap_recordings', 'zap_previews', 'zap_contacts', 'zap_preferences', 'zap_auth', 'voices']) {
      assert.equal((await f.db.query(`SELECT id FROM users WHERE id=$1`, [f.a])).rows.length, 0);
      assert.equal(Number((await f.db.query(`SELECT count(*) AS n FROM ${table} WHERE owner_id=$1`, [f.a])).rows[0].n), 0);
      assert.ok(Number((await f.db.query(`SELECT count(*) AS n FROM ${table} WHERE owner_id=$1`, [f.b])).rows[0].n) > 0);
    }
    assert.equal((await f.db.query('SELECT id FROM jobs WHERE voice_id=$1', [f.records[f.a].voice])).rows.length, 0);
    assert.equal((await f.db.query('SELECT id FROM voice_samples WHERE voice_id=$1', [f.records[f.a].voice])).rows.length, 0);
    for (const file of [f.records[f.a].sample, f.records[f.a].output, f.records[f.a].upload, `zap/${f.a}`, `outputs/${f.records[f.a].job}-restore-leftover.part`]) await assert.rejects(stat(path.join(f.root, file)), { code: 'ENOENT' });
    for (const file of [f.records[f.b].sample, f.records[f.b].output, f.records[f.b].upload, f.records[f.b].zapFile]) assert.equal(await readFile(path.join(f.root, file), 'utf8'), 'keep-b');
    await assert.rejects(stat(path.join(f.root,`uploads/environment-reference-${f.a}.png`)),{code:'ENOENT'});
    assert.equal(await readFile(path.join(f.root,`uploads/environment-reference-${f.b}.png`),'utf8'),'keep-b');
    const listed = await (await f.request(f.admin, '/admin/users')).json();
    assert.deepEqual(listed.users.map((u: { id: string }) => u.id), [f.b]); assert.equal(listed.legacy.voices, 0);
    const recreated = await f.request(f.admin, '/admin/users', 'POST', { name: 'Novo acesso', username: 'delete-a', password: 'new-password' });
    assert.equal(recreated.status, 201); assert.notEqual((await recreated.json()).id, f.a);
  } finally { await f.close(); }
});

test('processing jobs and provider failures keep a deletion pending, revoke access and allow safe completion on retry', async () => {
  const f = await fixture(true);
  const endpoint = '/admin/users/' + f.a;
  try {
    const processing = await f.request(f.admin, endpoint, 'DELETE');
    assert.equal(processing.status, 409); assert.match((await processing.json()).error, /andamento/);
    assert.equal((await f.request(f.sa, '/session')).status, 401);
    assert.equal((await f.db.query('SELECT status FROM jobs WHERE id=$1', [f.records[f.a].pending])).rows[0].status, 'failed');
    assert.deepEqual(f.deletedRemote, []);
    assert.equal((await f.request(f.admin, endpoint, 'PATCH', { active: true })).status, 404);
    await f.db.query("UPDATE jobs SET status='completed' WHERE id=$1", [f.records[f.a].job]);
    f.failProvider(true);
    assert.equal((await f.request(f.admin, endpoint, 'DELETE')).status, 503);
    assert.equal((await f.db.query('SELECT active,deleting_at FROM users WHERE id=$1', [f.a])).rows[0].active, false);
    assert.ok((await f.db.query('SELECT deleting_at FROM users WHERE id=$1', [f.a])).rows[0].deleting_at);
    assert.equal(await readFile(path.join(f.root, f.records[f.a].sample), 'utf8'), 'delete-a');
    f.failProvider(false);
    assert.equal((await f.request(f.admin, endpoint, 'DELETE')).status, 204);
    assert.equal((await f.db.query('SELECT id FROM users WHERE id=$1', [f.a])).rows.length, 0);
    assert.deepEqual(f.deletedRemote, ['remote-' + f.a]);
    assert.equal((await f.request(f.sb, '/session')).status, 200);
  } finally { await f.close(); }
});

test('a processing voice conversion blocks final deletion and its private drafts disappear when cleanup completes', async () => {
  const f = await fixture();
  try {
    const id = (await f.db.query('SELECT id FROM zap_recordings WHERE owner_id=$1 LIMIT 1', [f.a])).rows[0].id;
    await f.db.query("UPDATE zap_recordings SET status='processing' WHERE id=$1", [id]);
    const endpoint = '/admin/users/' + f.a;
    assert.equal((await f.request(f.admin, endpoint, 'DELETE')).status, 409);
    assert.equal((await f.request(f.sa, '/session')).status, 401);
    assert.equal((await f.db.query('SELECT status FROM zap_recordings WHERE id=$1', [id])).rows[0].status, 'processing');
    assert.deepEqual(f.deletedRemote, []);
    await f.db.query("UPDATE zap_recordings SET status='ready' WHERE id=$1", [id]);
    assert.equal((await f.request(f.admin, endpoint, 'DELETE')).status, 204);
    assert.equal((await f.db.query('SELECT id FROM zap_recordings WHERE owner_id=$1', [f.a])).rows.length, 0);
    assert.equal((await f.db.query('SELECT id FROM zap_recordings WHERE owner_id=$1', [f.b])).rows.length, 2);
  } finally { await f.close(); }
});

test('uncertain clones are identified by their exact application tag without deleting other remote voices', async () => {
  const f = await fixture();
  const unknown = randomUUID();
  try {
    await f.db.query("INSERT INTO voices(id,name,status,owner_id) VALUES($1,$2,'uncertain',$3)", [unknown, 'Interrupted clone', f.a]);
    f.provider.voices = async () => [
      { voice_id: 'recovered-remote', name: 'Interrupted clone', category: 'cloned', description: `Gerador Audio · ${unknown}` },
      { voice_id: 'unrelated-remote', name: 'Another user', category: 'cloned', description: `Gerador Audio · ${f.records[f.b].voice}` },
    ];
    assert.equal((await f.request(f.admin, '/admin/users/' + f.a, 'DELETE')).status, 204);
    assert.deepEqual(new Set(f.deletedRemote), new Set(['remote-' + f.a, 'recovered-remote']));
    assert.equal((await f.request(f.sb, '/session')).status, 200);
  } finally { await f.close(); }
});
