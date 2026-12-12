import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {testDb} from './helpers.js';
import {migrate} from '../server/db.js';
import {parseConfig} from '../server/config.js';
import {createApp} from '../server/app.js';
import {ElevenLabs} from '../server/elevenlabs.js';
import {newSession,cookieName,adminCookieName} from '../server/auth.js';

test('menu preferences: preserve existing accounts, persist selections and expose only each user’s own settings',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'chokito-menus-'));
  const c=parseConfig({DATABASE_URL:'test',ELEVENLABS_API_KEY:'fake',ADMIN_PASSWORD:'admin',APP_ORIGIN:'http://localhost',DATA_DIR:root});
  const {db,engine}=await testDb();
  const id=randomUUID(),all={voice:true,zap:true,video:true};
  await db.query("INSERT INTO users(id,username,name,password_hash) VALUES($1,'existing','Existing','unchanged')",[id]);
  const user=await newSession(db,{role:'user',userId:id}),admin=await newSession(db,{role:'admin',adminVersion:c.ADMIN_SESSION_VERSION});
  const server=createApp(db,c,new ElevenLabs('fake',async()=>{throw new Error('No AI calls');})).listen(0,'127.0.0.1');
  await new Promise<void>(resolve=>server.once('listening',resolve));
  const origin='http://127.0.0.1:'+(server.address() as {port:number}).port;
  const request=(endpoint:string,method='GET',body?:unknown,session=admin,isAdmin=true,csrf=session.csrf)=>fetch(origin+'/api'+endpoint,{method,headers:{origin:c.APP_ORIGIN,'content-type':'application/json',cookie:`${isAdmin?adminCookieName:cookieName}=${session.token}`,'x-csrf-token':csrf},body:body===undefined?undefined:JSON.stringify(body)});
  try {
    await t.test('migration defaults existing users to all menus and is safe to rerun',async()=>{
      await db.query('ALTER TABLE users DROP COLUMN menu_access');await db.query('DELETE FROM schema_migrations WHERE version=28');
      await migrate(db);await migrate(db);
      assert.deepEqual((await db.query('SELECT menu_access FROM users WHERE id=$1',[id])).rows[0].menu_access,all);
      assert.deepEqual((await (await request('/session','GET',undefined,user,false)).json()).user.menuAccess,all);
    });
    await t.test('all eight group combinations survive creation, login session and admin list',async()=>{
      for(let mask=0;mask<8;mask++) {
        const menuAccess={voice:!!(mask&1),zap:!!(mask&2),video:!!(mask&4)};
        const created=await request('/admin/users','POST',{username:'menus'+mask,password:'password',menuAccess});
        assert.equal(created.status,201,await created.clone().text());const saved=await created.json();assert.deepEqual(saved.menuAccess,menuAccess);
        const session=await newSession(db,{role:'user',userId:saved.id});
        const own=await (await request('/session','GET',undefined,session,false)).json();assert.deepEqual(own.user.menuAccess,menuAccess);
        assert.equal(own.user.id,saved.id);
        assert.equal((await request('/voices','GET',undefined,session,false)).status,200,'feature APIs intentionally retain their existing behavior');
      }
      const listed=await (await request('/admin/users')).json();assert.equal(listed.users.length,9);
      assert.deepEqual(listed.users.find((u:any)=>u.username==='menus4').menuAccess,{voice:false,zap:false,video:true});
    });
    await t.test('only administrators with valid CSRF can save complete boolean selections',async()=>{
      for(const menuAccess of [{voice:true},{voice:'false',zap:true,video:false},{...all,admin:true}]) {
        assert.equal((await request('/admin/users','POST',{username:'invalid',password:'password',menuAccess})).status,422);
        assert.equal((await request('/admin/users/'+id,'PATCH',{menuAccess})).status,422);
      }
      assert.equal((await request('/admin/users/'+id,'PATCH',{menuAccess:all},user,false)).status,403);
      assert.equal((await request('/admin/users/'+id,'PATCH',{menuAccess:all},admin,true,'wrong')).status,403);
    });
    await t.test('editing menus preserves credentials, active sessions, library and other accounts',async()=>{
      const voice=randomUUID();await db.query("INSERT INTO voices(id,owner_id,name,status) VALUES($1,$2,'Existing voice','ready')",[voice,id]);
      const menuAccess={voice:false,zap:true,video:false};
      assert.equal((await request('/admin/users/'+id,'PATCH',{menuAccess})).status,200);
      const own=await (await request('/session','GET',undefined,user,false)).json();assert.deepEqual(own.user.menuAccess,menuAccess);
      const row=(await db.query('SELECT password_hash,active FROM users WHERE id=$1',[id])).rows[0];assert.equal(row.password_hash,'unchanged');assert.equal(row.active,true);
      assert.equal((await db.query('SELECT id FROM voices WHERE id=$1',[voice])).rows.length,1);
      assert.deepEqual((await db.query("SELECT menu_access FROM users WHERE username='menus7'")).rows[0].menu_access,all);
      assert.equal((await request('/admin/users/'+id,'PATCH',{active:true})).status,200);
      assert.deepEqual((await db.query('SELECT menu_access FROM users WHERE id=$1',[id])).rows[0].menu_access,menuAccess);
    });
  } finally {await new Promise<void>(resolve=>server.close(()=>resolve()));await engine.close();await rm(root,{recursive:true,force:true});}
});
