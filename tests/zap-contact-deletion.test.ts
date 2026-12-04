import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { testDb } from './helpers.js';
import { createApp } from '../server/app.js';
import { parseConfig } from '../server/config.js';
import { ElevenLabs } from '../server/elevenlabs.js';
import { Zap } from '../server/zap.js';
import { newSession, cookieName } from '../server/auth.js';

test('contact deletion isolates users, blocks processing sends and removes only the selected contact, history and local files', async () => {
  const { db, engine } = await testDb();
  const root = await mkdtemp(path.join(tmpdir(), 'zap-delete-contact-'));
  const config = parseConfig({ DATABASE_URL: 'test', ADMIN_PASSWORD: 'admin', APP_ORIGIN: 'http://localhost', DATA_DIR: root, ELEVENLABS_API_KEY: 'test' });
  const a = randomUUID(), b = randomUUID(), contacts = [randomUUID(), randomUUID(), randomUUID()], ids = [randomUUID(), randomUUID(), randomUUID()];
  for (const [owner, username] of [[a, 'delete-a'], [b, 'delete-b']]) await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)', [owner, username, 'unused']);
  await db.query('INSERT INTO zap_preferences(owner_id,voice_id) VALUES($1,$2)', [a, 'saved-voice']);
  await db.query("INSERT INTO zap_auth(owner_id,key,value) VALUES($1,'test-key','keep')", [a]);
  await db.query("INSERT INTO voices(id,name,status,owner_id) VALUES($1,'Minha voz','ready',$2)", [randomUUID(), a]);
  const files: string[] = [];
  for (const [i, contact] of contacts.entries()) {
    const owner = i === 2 ? b : a, relative = `zap/${owner}/${ids[i]}.ogg`;
    await db.query('INSERT INTO zap_contacts(id,owner_id,name,phone,whatsapp_jid) VALUES($1,$2,$3,$4,$5)', [contact, owner, `Contato ${i}`, `551199999999${i}`, `551199999999${i}@s.whatsapp.net`]);
    await db.query("INSERT INTO zap_messages(id,owner_id,contact_id,text,status,kind,audio_path,audio_data) VALUES($1,$2,$3,'Mensagem','sent','audio',$4,$5)", [ids[i], owner, contact, relative, Buffer.from('saved audio')]);
    const file = path.join(root, relative); files.push(file); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, 'saved audio');
  }
  const pending = randomUUID(), oldAlias = randomUUID();
  await db.query("INSERT INTO zap_messages(id,owner_id,contact_id,text,status,kind) VALUES($1,$2,$3,'Não enviar','pending','text')", [pending, a, contacts[0]]);
  await db.query('INSERT INTO zap_contact_redirects(owner_id,old_id,contact_id) VALUES($1,$2,$3)', [a, oldAlias, contacts[0]]);
  const provider = new ElevenLabs('test', async () => { assert.fail('Contact deletion must not call the voice provider'); });
  const zap = new Zap(db, config, provider);
  zap.connections.revoke = async () => { assert.fail('Deleting a contact must not disconnect WhatsApp'); };
  const server = createApp(db, config, provider, () => true, zap).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/zap/contacts/`;
  const sa = await newSession(db, { role: 'user', userId: a }), sb = await newSession(db, { role: 'user', userId: b });
  const remove = (session: typeof sa, id: string, csrf = session.csrf) => fetch(origin + id, { method: 'DELETE', headers: { cookie: `${cookieName}=${session.token}`, origin: config.APP_ORIGIN, 'x-csrf-token': csrf } });
  try {
    assert.equal((await remove(sb, contacts[0])).status, 404);
    assert.equal((await remove(sb, oldAlias)).status, 404);
    assert.equal((await remove(sa, contacts[0], '')).status, 403);
    await db.query("UPDATE zap_messages SET status='processing' WHERE id=$1", [pending]);
    assert.equal((await remove(sa, contacts[0])).status, 409);
    assert.equal((await db.query('SELECT id FROM zap_contacts WHERE id=$1', [contacts[0]])).rows.length, 1);
    assert.equal((await readFile(files[0])).toString(), 'saved audio');
    await db.query("UPDATE zap_messages SET status='pending' WHERE id=$1", [pending]);
    assert.equal((await remove(sa, oldAlias)).status, 204);
    assert.equal((await db.query('SELECT id FROM zap_contacts WHERE id=$1', [contacts[0]])).rows.length, 0);
    assert.equal((await db.query('SELECT id FROM zap_messages WHERE contact_id=$1', [contacts[0]])).rows.length, 0);
    assert.equal((await db.query('SELECT old_id FROM zap_contact_redirects WHERE owner_id=$1', [a])).rows.length, 0);
    await assert.rejects(readFile(files[0]), { code: 'ENOENT' });
    for (const file of files.slice(1)) assert.equal((await readFile(file)).toString(), 'saved audio');
    assert.equal((await db.query('SELECT id FROM zap_contacts')).rows.length, 2);
    assert.equal((await db.query('SELECT id FROM voices WHERE owner_id=$1', [a])).rows.length, 1);
    assert.equal((await db.query('SELECT voice_id FROM zap_preferences WHERE owner_id=$1', [a])).rows[0].voice_id, 'saved-voice');
    assert.equal((await db.query('SELECT value FROM zap_auth WHERE owner_id=$1', [a])).rows[0].value, 'keep');
    assert.equal((await remove(sa, contacts[0])).status, 404);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await zap.stop(); await engine.close(); await rm(root, { recursive: true, force: true }); }
});
