import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm, stat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { testDb } from './helpers.js';
import { parseConfig } from '../server/config.js';
import { prepareStorage, dataPath } from '../server/audio.js';
import { createApp } from '../server/app.js';
import { ElevenLabs } from '../server/elevenlabs.js';
import { newSession, cookieName } from '../server/auth.js';
import { EnvironmentImage, ENVIRONMENT_MODEL, sceneOutputSize, ENVIRONMENT_PROMPT } from '../server/environment-image.js';
import { environmentTick, recoverEnvironmentJobs } from '../server/environment-worker.js';
import { AppError } from '../server/errors.js';

test('environment: provider contract, independent uploads, ownership, durable result and recovery', async t => {
  const root=await mkdtemp(path.join(tmpdir(),'vox-environment-'));
  const c=parseConfig({DATABASE_URL:'test',APP_ORIGIN:'http://localhost',ADMIN_PASSWORD:'test',ELEVENLABS_API_KEY:'fake',OPENROUTER_API_KEY:'fake-router',DATA_DIR:root});
  const {db,engine}=await testDb();
  await prepareStorage(c);
  const sceneFile=path.join(root,'scene.png'),faceFile=path.join(root,'face.png');
  for (const [file,color] of [[sceneFile,'blue'],[faceFile,'red']])
    await promisify(execFile)(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i',`color=c=${color}:s=640x360`,'-frames:v','1','-y',file]);
  const png=await readFile(sceneFile),facePng=await readFile(faceFile);
  const owners=[randomUUID(),randomUUID()];
  for (const [index,owner] of owners.entries()) await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)',[owner,'env'+index,c.ADMIN_PASSWORD_HASH]);
  const sessions=await Promise.all(owners.map(userId => newSession(db,{role:'user',userId})));
  const server=createApp(db,c,new ElevenLabs('fake',async () => {throw new Error('No audio calls');})).listen(0,'127.0.0.1');
  await new Promise<void>(resolve => server.once('listening',resolve));
  const base='http://127.0.0.1:'+(server.address() as {port:number}).port;
  const request=(endpoint:string,options:RequestInit={},who=0,key?:string) => fetch(base+'/api/environments'+endpoint,{...options,headers:{origin:c.APP_ORIGIN,...(who>=0?{cookie:`${cookieName}=${sessions[who].token}`,'x-csrf-token':sessions[who].csrf}:{}),...(key?{'idempotency-key':key}:{}),...options.headers}});
  const form=(scene=png) => {const body=new FormData();body.set('scene',new Blob([new Uint8Array(scene)],{type:'image/png'}),'scene.png');body.set('face',new Blob([new Uint8Array(facePng)],{type:'image/png'}),'face.png');return body;};
  let id:string='';
  const row=async () => (await db.query('SELECT * FROM environment_jobs WHERE id=$1',[id])).rows[0];
  try {
    await t.test('provider uses documented image endpoint, correct reference order and explicit high quality',async () => {
      const provider=new EnvironmentImage('secret',async (url,init) => {
        assert.equal(url,'https://openrouter.ai/api/v1/images');
        const body=JSON.parse(init!.body as string);
        assert.equal(body.model,ENVIRONMENT_MODEL);assert.equal(body.quality,'high');assert.equal(body.n,1);
        assert.equal(body.size,'2048x1152');assert.equal(body.aspect_ratio,undefined);
        assert.deepEqual(body.input_references.map((v:any) => v.image_url.url),['scene','face']);
        assert.ok(body.prompt.includes('SCENE LOCK'));assert.ok(body.prompt.includes('IDENTITY'));
        return Response.json({data:[{b64_json:png.toString('base64'),media_type:'image/png'}]});
      });
      assert.deepEqual(await provider.generate('scene','face',ENVIRONMENT_MODEL,'2048x1152'),png);
      assert.equal(await sceneOutputSize(c,sceneFile),'2048x1152');
      for (const status of [402,422,500]) {
        let calls=0;
        const failing=new EnvironmentImage('secret',async () => {calls++;return new Response('',{status});});
        await assert.rejects(failing.generate('s','f',ENVIRONMENT_MODEL),(e:unknown) => e instanceof AppError && e.uncertain===(status>=500));
        assert.equal(calls,1);
      }
      await assert.rejects(new EnvironmentImage('secret',async () => Response.json({data:[]})).generate('s','f',ENVIRONMENT_MODEL),/imagem válida/);
    });
    await t.test('authentication, CSRF, optional configuration and actual image validation',async () => {
      assert.equal((await request('',{},-1)).status,401);
      assert.equal((await request('',{method:'POST',body:form(),headers:{'x-csrf-token':'wrong'}},0,randomUUID())).status,403);
      c.OPENROUTER_API_KEY=undefined;
      assert.equal((await request('/config')).status,200);
      assert.equal((await request('',{method:'POST',body:form()},0,randomUUID())).status,503);
      c.OPENROUTER_API_KEY='fake-router';
      assert.equal((await request('',{method:'POST',body:form(Buffer.from('not an image'))},0,randomUUID())).status,422);
      assert.equal((await request('',{method:'POST',body:form()},0)).status,422);
    });
    await t.test('idempotent admission, single active request, isolated list and output',async () => {
      const key=randomUUID();
      const accepted=await request('',{method:'POST',body:form()},0,key);
      assert.equal(accepted.status,202,await accepted.clone().text());id=(await accepted.json()).id;
      assert.equal((await (await request('',{method:'POST',body:form()},0,key)).json()).id,id);
      assert.equal((await request('',{method:'POST',body:form(facePng)},0,key)).status,409);
      assert.equal((await request('',{method:'POST',body:form()},0,randomUUID())).status,409);
      assert.deepEqual(await (await request('',{},1)).json(),[]);
      assert.equal((await request(`/${id}/image`,{},1)).status,404);
      let calls=0;
      const before=await row();
      await environmentTick(db,c,{generate:async (scene,face,model,size) => {
        calls++;assert.ok(scene.endsWith(png.toString('base64')));assert.ok(face.endsWith(facePng.toString('base64')));assert.equal(model,ENVIRONMENT_MODEL);assert.equal(size,'2048x1152');return png;
      }});
      assert.equal(calls,1);assert.equal((await row()).status,'completed');
      assert.equal(await stat(dataPath(c,before.face_path)).catch(() => null),null);
      const download=await request(`/${id}/image?download=1`);
      assert.equal(download.status,200);assert.ok(download.headers.get('content-disposition')?.includes('ambiente-preparado.png'));
      assert.deepEqual(Buffer.from(await download.arrayBuffer()),png);
      assert.equal((await request(`/${id}/image`,{},1)).status,404);
      await environmentTick(db,c,{generate:async () => {throw new Error('Must not resend');}});
      assert.equal((await db.query('SELECT count(*) AS n FROM video_jobs')).rows[0].n,0);
    });
    await t.test('lost paid responses never auto retry; interrupted completed checkpoints recover',async () => {
      id=(await (await request('',{method:'POST',body:form()},0,randomUUID())).json()).id;
      let calls=0;
      const provider={generate:async () => {calls++;throw new AppError(503,'Confira a geração.',true);}};
      await environmentTick(db,c,provider);await environmentTick(db,c,provider);
      assert.equal(calls,1);assert.equal((await row()).status,'uncertain');
      await db.query("UPDATE environment_jobs SET status='processing' WHERE id=$1",[id]);
      await recoverEnvironmentJobs(db,c);assert.equal((await row()).status,'uncertain');
      await writeFile(dataPath(c,`outputs/environment-${id}.png.part`),png);
      await db.query("UPDATE environment_jobs SET status='processing' WHERE id=$1",[id]);
      await recoverEnvironmentJobs(db,c);assert.equal((await row()).status,'completed');
      assert.equal((await request(`/${id}/image`)).status,200);
    });
    const referenceForm=(count:number,invalid=false)=>{
      const body=form();
      for(let i=0;i<count;i++) body.append('references',new Blob([new Uint8Array(invalid&&i===0?Buffer.from('fake'):i%2?facePng:png)],{type:'image/png'}),'reference-'+i+'.png');
      return body;
    };
    await t.test('one or ten extra portraits retain distinct scene/identity roles; no extras preserve the original prompt',async()=>{
      const refs=Array.from({length:10},(_,i)=>'identity-'+i);let calls=0,expected=refs;
      const provider=new EnvironmentImage('secret',async(_url,init)=>{
        calls++;const body=JSON.parse(init!.body as string);
        assert.deepEqual(body.input_references.map((v:any)=>v.image_url.url),['scene','face',...expected]);
        if(expected.length===10) assert.match(body.prompt,/REFERENCES 3 through 12/);
        else {assert.match(body.prompt,/REFERENCE 3 is an additional/);assert.doesNotMatch(body.prompt,/REFERENCES 3 through 12/);}
        assert.match(body.prompt,/IDENTITY-ONLY/);assert.match(body.prompt,/SCENE LOCK/);
        assert.equal(body.n,1);assert.equal(body.quality,'high');return Response.json({data:[{b64_json:png.toString('base64')}]});
      });
      assert.deepEqual(await provider.generate('scene','face',ENVIRONMENT_MODEL,undefined,refs),png);
      expected=refs.slice(0,1);assert.deepEqual(await provider.generate('scene','face',ENVIRONMENT_MODEL,undefined,expected),png);
      await assert.rejects(provider.generate('scene','face',ENVIRONMENT_MODEL,undefined,[...refs,'extra']),/até 10/);assert.equal(calls,2);
      const basic=new EnvironmentImage('secret',async(_url,init)=>{assert.equal(JSON.parse(init!.body as string).prompt,ENVIRONMENT_PROMPT);return Response.json({data:[{b64_json:png.toString('base64')}]});});
      await basic.generate('scene','face',ENVIRONMENT_MODEL);
    });
    await t.test('validate extra files and enforce ten before billing; persist and fingerprint every extra, then clean them on success',async()=>{
      assert.equal((await request('',{method:'POST',body:referenceForm(11)},0,randomUUID())).status,413);
      assert.equal((await request('',{method:'POST',body:referenceForm(1,true)},0,randomUUID())).status,422);
      assert.deepEqual(await readdir(dataPath(c,'uploads')),[]);
      const key=randomUUID(),accepted=await request('',{method:'POST',body:referenceForm(10)},0,key);
      assert.equal(accepted.status,202,await accepted.clone().text());id=(await accepted.json()).id;
      const before=await row();assert.equal(before.reference_paths.length,10);
      assert.equal((await (await request('',{method:'POST',body:referenceForm(10)},0,key)).json()).id,id);
      assert.equal((await request('',{method:'POST',body:form()},0,key)).status,409);
      let calls=0;
      await environmentTick(db,c,{generate:async(scene,face,model,size,references)=>{
        calls++;assert.equal(model,ENVIRONMENT_MODEL);assert.equal(size,'2048x1152');assert.ok(scene.endsWith(png.toString('base64')));assert.ok(face.endsWith(facePng.toString('base64')));
        assert.deepEqual(references,Array.from({length:10},(_,i)=>'data:image/png;base64,'+(i%2?facePng:png).toString('base64')));return png;
      }});
      assert.equal(calls,1);assert.equal((await row()).status,'completed');assert.deepEqual(await readdir(dataPath(c,'uploads')),[]);
      assert.equal((await request(`/${id}/image`,{},1)).status,404);
    });
    await t.test('uncertain generation and restart clean optional reference files without resubmitting',async()=>{
      id=(await (await request('',{method:'POST',body:referenceForm(2)},0,randomUUID())).json()).id;
      let calls=0;const provider={generate:async()=>{calls++;throw new AppError(503,'Uncertain response',true);}};
      await environmentTick(db,c,provider);await recoverEnvironmentJobs(db,c);await environmentTick(db,c,provider);
      assert.equal(calls,1);assert.equal((await row()).status,'uncertain');assert.deepEqual(await readdir(dataPath(c,'uploads')),[]);
      id=(await (await request('',{method:'POST',body:referenceForm(3)},0,randomUUID())).json()).id;
      await db.query("UPDATE environment_jobs SET status='processing' WHERE id=$1",[id]);
      await recoverEnvironmentJobs(db,c);assert.equal((await row()).status,'uncertain');assert.deepEqual(await readdir(dataPath(c,'uploads')),[]);
    });
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));await engine.close();await rm(root,{recursive:true,force:true});
  }
});
