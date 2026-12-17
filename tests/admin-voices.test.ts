import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {testDb} from './helpers.js';
import {parseConfig} from '../server/config.js';
import {dataPath,prepareStorage} from '../server/audio.js';
import {ElevenLabs} from '../server/elevenlabs.js';
import {createApp} from '../server/app.js';
import {newSession,cookieName,adminCookieName} from '../server/auth.js';
import {runJob} from '../server/worker.js';

test('Admin user details and selective voice removal: historical totals, ownership, queue safety and provider failures',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'admin-voices-'));
  const c=parseConfig({DATABASE_URL:'test',APP_ORIGIN:'http://localhost',ADMIN_PASSWORD:'test',ELEVENLABS_API_KEY:'fake',DATA_DIR:root});
  const {db,engine}=await testDb();await prepareStorage(c);
  const owner=randomUUID(),other=randomUUID(),ids=Array.from({length:5},()=>randomUUID());
  for(const [id,name] of [[owner,'alpha'],[other,'beta']])await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)',[id,name,'unused']);
  for(const [i,id] of ids.entries())await db.query('INSERT INTO voices(id,owner_id,name,status,elevenlabs_id,duration_seconds) VALUES($1,$2,$3,$4,$5,$6)',[id,i===4?other:owner,'Voz '+i,['ready','verification','failed','deleted','ready'][i],i===2?null:'remote-'+i,[90,30,120,null,500][i]]);
  for(const [i,duration] of [[0,90],[3,60]])await db.query("INSERT INTO jobs(id,kind,voice_id,status,payload,request_key,fingerprint) VALUES($1,'clone',$2,'completed',$3,$4,'fixture')",[randomUUID(),ids[i],JSON.stringify({duration_seconds:duration}),randomUUID()]);
  for(let position=0;position<2;position++){
    const file=`samples/${ids[0]}-${position}.mp3`;await writeFile(dataPath(c,file),'sample');
    await db.query('INSERT INTO voice_samples(id,voice_id,position,file_name,file_path,duration_seconds) VALUES($1,$2,$3,$4,$5,45)',[randomUUID(),ids[0],position,'sample',file]);
  }
  const saved=`outputs/${randomUUID()}.ogg`;await writeFile(dataPath(c,saved),'saved result');
  for(const [duration,status,deleted] of [[30,'completed',false],[45,'completed',true],[99,'failed',false]] as const)await db.query("INSERT INTO jobs(id,kind,voice_id,status,payload,request_key,fingerprint,duration_seconds,output_path,deleted_at) VALUES($1,'generate',$2,$3,'{}',$4,'fixture',$5,$6,$7)",[randomUUID(),ids[0],status,randomUUID(),duration,deleted?null:saved,deleted?new Date():null]);
  const deleted:string[]=[];let rejectRemote=false,remoteMissing=false;
  const api=new ElevenLabs('fake',async(url,init)=>{
    assert.equal(init?.method,'DELETE');deleted.push(new URL(String(url)).pathname);
    return rejectRemote?Response.json({detail:{code:'missing_permissions'}},{status:403}):remoteMissing?Response.json({detail:{code:'voice_not_found'}},{status:404}):Response.json({status:'ok'});
  });
  const admin=await newSession(db,{role:'admin',adminVersion:c.ADMIN_SESSION_VERSION}),user=await newSession(db,{role:'user',userId:owner});
  const server=createApp(db,c,api).listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));
  const base='http://127.0.0.1:'+(server.address() as {port:number}).port+'/api/admin/users/';
  const request=(url:string,init:RequestInit={},asUser=false)=>fetch(base+url,{...init,headers:{origin:c.APP_ORIGIN,cookie:(asUser?cookieName:adminCookieName)+'='+(asUser?user:admin).token,'x-csrf-token':(asUser?user:admin).csrf,'content-type':'application/json',...init.headers}});
  const detail=async(id=owner)=>await (await request(id+'/voices')).json();
  const remove=(voiceIds:string[],key=randomUUID(),id=owner)=>request(id+'/voices/delete',{method:'POST',body:JSON.stringify({voiceIds}),headers:{'idempotency-key':key}});
  const status=async(id:string)=>(await db.query('SELECT status FROM voices WHERE id=$1',[id])).rows[0].status;
  const jobs=async()=>(await db.query("SELECT * FROM jobs WHERE kind='delete' ORDER BY created_at,id")).rows;
  try{
    await t.test('statistics count successful clones once, retain history and exclude failed output and other owners',async()=>{
      const data=await detail();assert.equal(data.user.cloned_count,2);assert.equal(data.user.total_clone_seconds,180);assert.equal(data.user.generated_count,2);assert.equal(data.user.total_generated_seconds,75);
      assert.deepEqual(new Set(data.voices.map((v:any)=>v.id)),new Set(ids.slice(0,3)));assert.equal(data.voices.find((v:any)=>v.id===ids[0]).sample_count,2);assert.equal(deleted.length,0);
    });
    await t.test('admin authentication, CSRF, owner boundaries and strict selections protect all voices',async()=>{
      assert.equal((await request(owner+'/voices',{},true)).status,403);
      assert.equal((await request(owner+'/voices/delete',{method:'POST',body:JSON.stringify({voiceIds:[ids[0]]}),headers:{'idempotency-key':randomUUID(),'x-csrf-token':'bad'}})).status,403);
      assert.equal((await remove([ids[0],ids[4]])).status,404);assert.equal((await remove([ids[3]])).status,404);
      assert.equal((await remove([])).status,422);assert.equal((await remove([ids[0],ids[0]])).status,422);
      assert.equal((await request(randomUUID()+'/voices')).status,404);assert.equal((await jobs()).length,0);assert.equal(await status(ids[0]),'ready');
    });
    await t.test('busy voice or a full queue rejects the whole selection without partial deletion',async()=>{
      const pending=randomUUID();await db.query("INSERT INTO jobs(id,kind,voice_id,payload,request_key,fingerprint) VALUES($1,'generate',$2,'{}',$3,'busy')",[pending,ids[0],randomUUID()]);
      assert.equal((await detail()).voices.find((v:any)=>v.id===ids[0]).can_delete,false);
      assert.equal((await remove([ids[0],ids[1]])).status,409);assert.equal(await status(ids[1]),'verification');await db.query('DELETE FROM jobs WHERE id=$1',[pending]);
      const limit=c.MAX_PENDING_JOBS;c.MAX_PENDING_JOBS=1;assert.equal((await remove([ids[0],ids[1]])).status,429);c.MAX_PENDING_JOBS=limit;
      assert.equal((await jobs()).length,0);
    });
    await t.test('video speech using a selected voice blocks deletion until it finishes',async()=>{
      const id=randomUUID();await db.query("INSERT INTO talking_photo_jobs(id,owner_id,request_key,fingerprint,kind,voice_id,voice_name,resolution,image_path) VALUES($1,$2,$3,'busy','audio','remote-0','Voz 0','720p','uploads/scene.png')",[id,owner,randomUUID()]);
      assert.equal((await remove([ids[0]])).status,409);await db.query('DELETE FROM talking_photo_jobs WHERE id=$1',[id]);
    });
    await t.test('selected deletion is durable and idempotent, supports blocked users and keeps other voices and generated files',async()=>{
      await db.query('UPDATE users SET active=false WHERE id=$1',[owner]);
      const key=randomUUID(),response=await remove([ids[0],ids[1]],key);assert.equal(response.status,202,await response.clone().text());assert.deepEqual(await response.json(),{queued:2,existing:false});
      assert.deepEqual(await (await remove([ids[1],ids[0]],key)).json(),{queued:2,existing:true});assert.equal((await remove([ids[0]],key)).status,409);
      assert.equal((await jobs()).length,2);assert.equal(deleted.length,0);assert.equal(await status(ids[2]),'failed');assert.equal(await status(ids[4]),'ready');
      const all=await jobs(),first=all.find(j=>j.voice_id===ids[0]);
      await db.query("UPDATE jobs SET status='processing' WHERE id=$1",[first.id]);await runJob(db,c,api,first);
      assert.equal(await status(ids[0]),'deleted');assert.equal((await db.query('SELECT * FROM voice_samples WHERE voice_id=$1',[ids[0]])).rows.length,0);
      assert.equal((await readFile(dataPath(c,saved))).toString(),'saved result');assert.equal((await detail()).user.total_clone_seconds,180);
      rejectRemote=true;const second=all.find(j=>j.voice_id===ids[1]);await runJob(db,c,api,second);rejectRemote=false;
      assert.equal(await status(ids[1]),'verification');assert.match((await detail()).voices.find((v:any)=>v.id===ids[1]).delete_error,/HTTP 403/);
      const before=deleted.length;assert.equal((await remove([ids[0],ids[1]],key)).status,202);assert.equal(deleted.length,before);
      remoteMissing=true;assert.equal((await remove([ids[1]])).status,202);
      const retry=(await jobs()).find(j=>j.voice_id===ids[1]&&j.status==='pending');await runJob(db,c,api,retry);
      assert.equal(await status(ids[1]),'deleted');assert.equal((await detail()).user.cloned_count,0);assert.equal((await detail()).user.total_generated_seconds,75);
      assert.deepEqual(new Set(deleted),new Set(['/v1/voices/remote-0','/v1/voices/remote-1']));
    });
  }finally{await new Promise<void>(r=>server.close(()=>r()));await engine.close();await rm(root,{recursive:true,force:true});}
});
