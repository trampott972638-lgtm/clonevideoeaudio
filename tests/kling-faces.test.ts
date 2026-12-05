import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,writeFile,rm,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {testDb} from './helpers.js';
import {migrate} from '../server/db.js';
import {parseConfig} from '../server/config.js';
import {prepareStorage,dataPath} from '../server/audio.js';
import {createApp} from '../server/app.js';
import {ElevenLabs} from '../server/elevenlabs.js';
import {newSession,cookieName} from '../server/auth.js';
import {faceFields} from '../server/video-routes.js';
import {videoTick,recoverVideoJobs} from '../server/video-worker.js';
import {Kling,type VideoProvider} from '../server/kling.js';
import {REFERENCE_VIDEO_MODEL} from '../server/video-reference.js';
import {validateResult} from '../server/video-media.js';

test('Replicate-only video: cheap default, optional four references, audio, recovery and removal of old integration',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'chokito-video-refs-'));
  const env={DATABASE_URL:'test',APP_ORIGIN:'http://localhost',ADMIN_PASSWORD:'test',ELEVENLABS_API_KEY:'fake',REPLICATE_API_TOKEN:'replicate-secret',KLING_MODE:'std',KLING_REFERENCE_MODEL:REFERENCE_VIDEO_MODEL,DATA_DIR:root};
  const c=parseConfig(env),{db,engine}=await testDb();await prepareStorage(c);
  const exec=promisify(execFile),videoFile=path.join(root,'original.mp4'),lowFile=path.join(root,'low.mp4'),generatedFile=path.join(root,'generated.mp4'),imageFile=path.join(root,'scene.png'),voiceFile=path.join(root,'voice.mp3');
  await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i','color=c=blue:s=720x720:r=8:d=16','-f','lavfi','-i','sine=frequency=440:duration=16','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-c:a','aac','-shortest','-y',videoFile]);
  await exec(c.FFMPEG_PATH,['-v','error','-i',videoFile,'-f','lavfi','-i','sine=frequency=880:duration=16','-map','0:v:0','-map','1:a:0','-c:v','copy','-c:a','aac','-shortest','-y',generatedFile]);
  await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i','color=c=blue:s=360x360:r=8:d=3','-c:v','libx264','-preset','ultrafast','-y',lowFile]);
  await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i','sine=frequency=660:duration=16','-c:a','libmp3lame','-y',voiceFile]);
  const video=await readFile(videoFile),low=await readFile(lowFile),generated=await readFile(generatedFile),photos:Buffer[]=[];
  for(const color of ['blue','red','green','yellow','white']) {
    await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i',`color=c=${color}:s=360x360`,'-frames:v','1','-y',imageFile]);photos.push(await readFile(imageFile));
  }
  const image=photos.shift()!,owner=randomUUID(),other=randomUUID();
  for(const [id,name] of [[owner,'refs-a'],[other,'refs-b']])await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)',[id,name,c.ADMIN_PASSWORD_HASH]);
  const sessions=await Promise.all([owner,other].map(userId=>newSession(db,{role:'user',userId})));
  const speech=new ElevenLabs('fake',async url=>{
    assert.equal(new URL(String(url)).pathname,'/v2/voices');
    return Response.json({voices:[{voice_id:'premade',name:'Teste',category:'premade'}],has_more:false});
  });
  const server=createApp(db,c,speech).listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',resolve));c.APP_ORIGIN='http://127.0.0.1:'+(server.address() as {port:number}).port;
  const request=(endpoint:string,options:RequestInit={},key?:string,who=0)=>fetch(c.APP_ORIGIN+'/api/videos'+endpoint,{...options,headers:{origin:c.APP_ORIGIN,cookie:`${cookieName}=${sessions[who].token}`,'x-csrf-token':sessions[who].csrf,...(key?{'idempotency-key':key}:{}),...options.headers}});
  const form=(names:readonly string[]=faceFields,input=video,voice=false,override?:Buffer)=>{
    const data=new FormData();data.set('video',new Blob([new Uint8Array(input)],{type:'video/mp4'}),'video.mp4');data.set('image',new Blob([new Uint8Array(image)],{type:'image/png'}),'scene.png');
    for(const name of names)data.set(name,new Blob([new Uint8Array(override||photos[Math.max(0,faceFields.indexOf(name as typeof faceFields[number]))])],{type:'image/png'}),name+'.png');
    if(voice){data.set('replaceVoice','1');data.set('voiceId','premade');}return data;
  };
  const row=async(id:string)=>(await db.query('SELECT * FROM video_jobs WHERE id=$1',[id])).rows[0];
  const due=async()=>{await db.query('UPDATE video_jobs SET next_poll_at=now()');};
  const enqueue=async(names:readonly string[]=faceFields,voice=false,key=randomUUID())=>{const result=await request('',{method:'POST',body:form(names,video,voice)},key);assert.equal(result.status,202,await result.clone().text());return {id:(await result.json()).id as string,key};};
  const clear=async()=>{await db.query('DELETE FROM video_jobs');for(const directory of ['uploads','outputs'])for(const file of await readdir(dataPath(c,directory)))await rm(dataPath(c,directory+'/'+file),{force:true});};
  const frequency=async(file:string)=>{
    const {stdout}=await exec(c.FFMPEG_PATH,['-v','error','-ss','1','-i',file,'-t','2','-map','0:a:0','-ar','16000','-ac','1','-f','s16le','-'],{encoding:'buffer',maxBuffer:1024*1024});
    let crossings=0;for(let i=2;i<stdout.length;i+=2)if(stdout.readInt16LE(i-2)<0&&stdout.readInt16LE(i)>=0)crossings++;
    return crossings/(stdout.length/2/16000);
  };
  function provider(expectedModel:string,options:{processing?:boolean;failDownload?:boolean;lostPost?:boolean}={}) {
    let creates=0,uploads=0,downloads=0,gets=0;const uploaded:Buffer[]=[];
    const api=new Kling('replicate-secret',async(url,init)=>{
      const address=new URL(String(url));
      if(address.hostname==='replicate.delivery') {
        assert.equal((init?.headers as any)?.Authorization,undefined);downloads++;
        if(options.failDownload&&downloads===1)throw new TypeError('download interrupted');
        return new Response(new Uint8Array(generated));
      }
      assert.equal(address.origin,'https://api.replicate.com','all billable calls must stay in the existing Replicate account');
      assert.equal((init?.headers as any).Authorization,'Bearer replicate-secret');
      if(address.pathname==='/v1/files'){
        uploads++;uploaded.push(Buffer.from(await ((init!.body as FormData).get('content') as Blob).arrayBuffer()));
        return Response.json({urls:{get:'https://api.replicate.com/v1/files/'+uploads}});
      }
      if(init?.method==='POST') {
        creates++;assert.equal(address.pathname,'/v1/models/'+expectedModel+'/predictions');const input=JSON.parse(init.body as string).input;
        if(expectedModel===REFERENCE_VIDEO_MODEL) {
          assert.deepEqual(Object.keys(input).sort(),['base_video','prompt','reference_images','resolution']);
          assert.equal(input.base_video,'https://api.replicate.com/v1/files/2');assert.equal(input.resolution,'720p');
          assert.deepEqual(input.reference_images,[1,3,4,5,6].map(n=>'https://api.replicate.com/v1/files/'+n));
          assert.deepEqual(uploaded,[image,video,...photos]);assert.match(input.prompt,/@image_5/);assert.match(input.prompt,/identity-only/);
          assert.equal(input.duration,undefined,'base_video controls the duration, not the default five seconds');
        } else {
          assert.equal(input.mode,'std');assert.equal(input.keep_original_sound,true);assert.equal(input.image,'https://api.replicate.com/v1/files/1');assert.equal(input.video,'https://api.replicate.com/v1/files/2');
          assert.equal(input.reference_images,undefined);assert.equal(input.base_video,undefined);assert.equal(uploads,2);
        }
        if(options.lostPost)throw new TypeError('POST response lost');
        return Response.json({id:'replicate-paid',status:'starting'});
      }
      assert.equal(address.pathname,'/v1/predictions/replicate-paid');gets++;
      return Response.json({id:'replicate-paid',status:options.processing&&gets===1?'processing':'succeeded',output:'https://replicate.delivery/final.mp4'});
    });
    return {api,count:()=>({creates,uploads,downloads,gets})};
  }
  try {
    await t.test('one key, optional model and validation before any paid request',async()=>{
      assert.equal(parseConfig({...env,KLING_REFERENCE_MODEL:''}).KLING_REFERENCE_MODEL,undefined);
      assert.equal(parseConfig(env).KLING_MODEL,'kwaivgi/kling-v3-motion-control');assert.equal(parseConfig(env).KLING_MODE,'std');
      assert.throws(()=>parseConfig({...env,KLING_REFERENCE_MODEL:'other/model'}));
      c.KLING_REFERENCE_MODEL=undefined;assert.equal((await (await request('/config')).json()).faceReferencesEnabled,false);
      assert.equal((await request('',{method:'POST',body:form()},randomUUID())).status,503);c.KLING_REFERENCE_MODEL=REFERENCE_VIDEO_MODEL;
      for(const names of [['face_front'],['face_left','face_right']])assert.equal((await request('',{method:'POST',body:form(names)},randomUUID())).status,422);
      assert.equal((await request('',{method:'POST',body:form(faceFields,low)},randomUUID())).status,422);
      const cheapLow=await request('',{method:'POST',body:form([],low)},randomUUID());assert.equal(cheapLow.status,202);assert.equal((await row((await cheapLow.json()).id)).model,c.KLING_MODEL);await clear();
      assert.equal((await request('',{method:'POST',body:form(faceFields,video,false,Buffer.from('forged'))},randomUUID())).status,422);
      assert.equal((await request('',{method:'POST',body:form(),headers:{'x-csrf-token':'wrong'}},randomUUID())).status,403);
      assert.deepEqual(await readdir(dataPath(c,'uploads')),[]);
      const config=await (await request('/config')).text();assert.equal(config.includes('replicate-secret'),false);
      const oldKey=c.REPLICATE_API_TOKEN;c.REPLICATE_API_TOKEN=undefined;assert.equal((await (await request('/config')).json()).enabled,false);assert.equal((await request('',{method:'POST',body:form()},randomUUID())).status,503);c.REPLICATE_API_TOKEN=oldKey;
    });
    await t.test('the unchecked option keeps Motion Control 3.0 Standard and its original payload',async()=>{
      const {id}=await enqueue([]),remote=provider(c.KLING_MODEL);await videoTick(db,c,remote.api);
      const saved=await row(id);assert.equal(saved.status,'completed',saved.error);assert.equal(saved.model,c.KLING_MODEL);assert.deepEqual(saved.face_paths,[]);
      assert.deepEqual(await readFile(dataPath(c,saved.output_path)),generated,'cheap results remain untouched');assert.deepEqual(remote.count(),{creates:1,uploads:2,downloads:1,gets:1});await clear();
    });
    await t.test('four references use Replicate 4.0 with distinct scene/face roles, preserve 16 seconds and restore original sound',async()=>{
      const {id,key}=await enqueue();const initial=await row(id);assert.equal(initial.model,REFERENCE_VIDEO_MODEL);assert.equal(initial.face_paths.length,4);assert.equal(initial.duration_seconds,16);
      const duplicate=await request('',{method:'POST',body:form()},key);assert.equal(duplicate.status,200);assert.equal((await duplicate.json()).id,id);
      assert.equal((await request('',{method:'POST',body:form(['face_front','face_left'])},key)).status,409);
      assert.deepEqual(await (await request('',{},undefined,1)).json(),[]);
      c.KLING_MODE='pro';c.KLING_REFERENCE_MODEL=undefined;const remote=provider(REFERENCE_VIDEO_MODEL);await videoTick(db,c,remote.api);c.KLING_MODE='std';c.KLING_REFERENCE_MODEL=REFERENCE_VIDEO_MODEL;
      const saved=await row(id);assert.equal(saved.status,'completed',saved.error);assert.equal(saved.warning,null);assert.equal(saved.output_duration_seconds,16);
      const file=dataPath(c,saved.output_path);assert.equal(await validateResult(c,file,16),16);
      assert.ok(Math.abs(await frequency(file)-440)<5,'the video editor output voice must not replace the original soundtrack');assert.ok(Math.abs(await frequency(generatedFile)-880)<5);
      const frames=async(input:string)=>(await exec(c.FFMPEG_PATH,['-v','error','-i',input,'-map','0:v:0','-an','-c:v','copy','-f','hash','-hash','sha256','-'])).stdout;
      assert.equal(await frames(file),await frames(generatedFile));assert.deepEqual(await readdir(dataPath(c,'uploads')),[]);
      assert.equal((await request('/'+id+'/video',{},undefined,1)).status,404);const download=await request('/'+id+'/video?download=1');assert.equal(download.status,200);await download.arrayBuffer();
      const calls=remote.count();assert.equal((await request('/'+id,{method:'DELETE'},undefined,1)).status,404);assert.equal((await request('/'+id,{method:'DELETE'})).status,204);assert.deepEqual(remote.count(),calls,'deletion never needs a second paid service');
      await assert.rejects(readFile(file),{code:'ENOENT'});await clear();
    });
    await t.test('a local soundtrack failure still delivers the paid video with a warning and no regeneration',async()=>{
      const {id}=await enqueue(),remote=provider(REFERENCE_VIDEO_MODEL);
      await videoTick(db,{...c,FFMPEG_PATH:path.join(root,'missing-ffmpeg')},remote.api);
      const saved=await row(id);assert.equal(saved.status,'completed',saved.error);
      assert.match(saved.warning,/restaurar o áudio original/);
      assert.equal(await validateResult(c,dataPath(c,saved.output_path),16),16);
      assert.ok(Math.abs(await frequency(dataPath(c,saved.output_path))-880)<5);
      assert.equal(remote.count().creates,1);await clear();
    });
    await t.test('voice conversion remains optional and applies to a reference edit without regenerating it',async()=>{
      const {id}=await enqueue(faceFields,true),remote=provider(REFERENCE_VIDEO_MODEL);let voiceCalls=0;
      await videoTick(db,c,remote.api,{allowed:async()=>{},convertVoice:async(_voice,_input,output)=>{voiceCalls++;await writeFile(output,await readFile(voiceFile));}});
      const saved=await row(id);assert.equal(saved.status,'completed',saved.error);assert.equal(saved.voice_status,'ready');assert.equal(voiceCalls,1);assert.ok(Math.abs(await frequency(dataPath(c,saved.output_path))-660)<5);assert.equal(remote.count().creates,1);await clear();
    });
    await t.test('restart and a broken download reuse the existing Replicate prediction; a lost paid POST never retries',async()=>{
      let job=await enqueue();let remote=provider(REFERENCE_VIDEO_MODEL,{processing:true,failDownload:true});await videoTick(db,c,remote.api);assert.equal((await row(job.id)).status,'processing');
      await recoverVideoJobs(db,c);await due();await videoTick(db,c,remote.api);assert.equal((await row(job.id)).status,'downloading');
      await recoverVideoJobs(db,c);await due();await videoTick(db,c,remote.api);assert.equal((await row(job.id)).status,'completed');assert.deepEqual(remote.count(),{creates:1,uploads:6,gets:2,downloads:2});await clear();
      job=await enqueue();remote=provider(REFERENCE_VIDEO_MODEL,{lostPost:true});await videoTick(db,c,remote.api);assert.equal((await row(job.id)).status,'uncertain');
      await recoverVideoJobs(db,c);await due();await videoTick(db,c,remote.api);assert.equal(remote.count().creates,1);assert.deepEqual(await readdir(dataPath(c,'uploads')),[]);await clear();
    });
    await t.test('1080p selection is explicit and sends the V4 resolution rather than Motion Control mode fields',async()=>{
      const api=new Kling('test',async(_url,init)=>{const payload=JSON.parse(init!.body as string).input;assert.equal(payload.resolution,'1080p');assert.equal(payload.mode,undefined);assert.equal(payload.duration,undefined);return Response.json({id:'pro-choice',status:'starting'});});
      await api.create({model:REFERENCE_VIDEO_MODEL,mode:'pro',orientation:'video',prompt:'identity',image:'scene',video:'base',referenceImages:['front','side']});
    });
    await t.test('migration removes old integration columns, preserves saved videos and never replays historical paid jobs',async()=>{
      const prior=await testDb();try {
        await prior.db.query('DELETE FROM schema_migrations WHERE version=26');
        await prior.db.query("ALTER TABLE video_jobs ADD COLUMN video_provider text NOT NULL DEFAULT 'replicate',ADD COLUMN element_status text NOT NULL DEFAULT 'off',ADD COLUMN element_task_id text,ADD COLUMN element_id text");
        await prior.db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)',[owner,'legacy-owner',c.ADMIN_PASSWORD_HASH]);
        const complete=randomUUID(),active=randomUUID(),current=randomUUID();
        for(const [id,status,oldProvider,remote] of [[complete,'completed','kling','old-complete'],[active,'processing','kling','old-paid'],[current,'processing','replicate','replicate-existing']]) {
          await prior.db.query(`INSERT INTO video_jobs(id,owner_id,request_key,fingerprint,model,mode,orientation,prompt,video_path,image_path,duration_seconds,status,video_provider,remote_id,face_paths,output_path)
            VALUES($1,$2,$3,'transition',$4,'std','video','', $5,$6,16,$7,$8,$9,$10,$11)`,[id,owner,randomUUID(),c.KLING_MODEL,'uploads/retired-'+id+'.mp4','uploads/retired-'+id+'.png',status,oldProvider,remote,JSON.stringify(id===active?['uploads/retired-face.png']:[]),id===complete?'outputs/keep-existing.mp4':null]);
        }
        await writeFile(dataPath(c,'outputs/keep-existing.mp4'),generated);await writeFile(dataPath(c,'uploads/retired-face.png'),photos[0]);
        await migrate(prior.db);await migrate(prior.db);
        const retired=(await prior.db.query('SELECT * FROM video_jobs WHERE id=$1',[active])).rows[0];assert.equal(retired.status,'uncertain');assert.equal(retired.remote_id,null);assert.match(retired.error,/old-paid/);
        const columns=(await prior.db.query("SELECT column_name FROM information_schema.columns WHERE table_name='video_jobs' AND column_name IN ('video_provider','element_status','element_task_id','element_id')")).rows;assert.deepEqual(columns,[]);
        assert.equal((await prior.db.query('SELECT status FROM video_jobs WHERE id=$1',[complete])).rows[0].status,'completed');
        assert.equal((await prior.db.query('SELECT remote_id FROM video_jobs WHERE id=$1',[current])).rows[0].remote_id,'replicate-existing');
        await recoverVideoJobs(prior.db,c);await assert.rejects(readFile(dataPath(c,'uploads/retired-face.png')),{code:'ENOENT'});
        assert.deepEqual(await readFile(dataPath(c,'outputs/keep-existing.mp4')),generated);
        let creates=0;const remote:VideoProvider={upload:async()=>{throw new Error('No upload during transition');},create:async()=>{creates++;throw new Error('No new charge');},get:async id=>{assert.equal(id,'replicate-existing');return {id,status:'processing'};},download:async()=>{throw new Error('No download');}};
        await videoTick(prior.db,c,remote);assert.equal(creates,0);
      } finally {await prior.engine.close();await clear();}
    });
  } finally {await new Promise<void>(resolve=>server.close(()=>resolve()));await engine.close();await rm(root,{recursive:true,force:true});}
});
