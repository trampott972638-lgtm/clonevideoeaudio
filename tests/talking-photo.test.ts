import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,writeFile,rm,readdir,copyFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {testDb} from './helpers.js';
import {parseConfig} from '../server/config.js';
import {prepareStorage,dataPath,probe} from '../server/audio.js';
import {ElevenLabs} from '../server/elevenlabs.js';
import {createApp} from '../server/app.js';
import {newSession,cookieName} from '../server/auth.js';
import {TalkingReplicate,type TalkingProvider} from '../server/talking-photo-provider.js';
import {talkingPhotoTick,recoverTalkingPhotos} from '../server/talking-photo-worker.js';
import {talkingFiles,TALK_MODEL,LIPSYNC_MODEL,measureTalkingSpeech} from '../server/talking-photo-media.js';
import {AppError} from '../server/errors.js';
import {UserDeletion} from '../server/user-deletion.js';
import {Zap} from '../server/zap.js';
const exec=promisify(execFile);

test('Foto falante: three paid stages, original APIs preserved, private files and durable checkpoints',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'talking-photo-'));
  const c=parseConfig({DATABASE_URL:'test',APP_ORIGIN:'http://localhost',ADMIN_PASSWORD:'test',ELEVENLABS_API_KEY:'fake-voice',REPLICATE_API_TOKEN:'fake-video',KLING_MODE:'std',DATA_DIR:root});
  const {db,engine}=await testDb();await prepareStorage(c);
  const image=path.join(root,'image.png'),voice=path.join(root,'voice.mp3'),wav=path.join(root,'original.wav'),video=path.join(root,'video.mp4'),long=path.join(root,'long.wav');
  await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i','color=c=blue:s=360x360','-frames:v','1','-y',image]);
  await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i','sine=frequency=440:duration=2','-y',wav]);
  await exec(c.FFMPEG_PATH,['-v','error','-i',wav,'-c:a','libmp3lame','-y',voice]);
  await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i','color=c=blue:s=360x360:r=16:d=3','-c:v','libx264','-pix_fmt','yuv420p','-y',video]);
  await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i','sine=duration=32','-y',long]);
  const png=await readFile(image),audio=await readFile(wav),mp4=await readFile(video);
  const owners=[randomUUID(),randomUUID()];
  for(const [i,id] of owners.entries()) {
    await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)',[id,'talk'+i,'unused']);
    await db.query("INSERT INTO voices(id,owner_id,name,status,elevenlabs_id) VALUES($1,$2,$3,'ready',$4)",[randomUUID(),id,'Minha voz '+i,'voice'+i]);
  }
  const sessions=await Promise.all(owners.map(userId=>newSession(db,{role:'user',userId})));
  const app=createApp(db,c,new ElevenLabs('fake',async()=>{throw new Error('No real API calls');})).listen(0,'127.0.0.1');
  await new Promise<void>(resolve=>app.once('listening',resolve));const origin='http://127.0.0.1:'+(app.address() as {port:number}).port;
  const request=(url:string,init:RequestInit={},who=0,key?:string)=>fetch(origin+'/api'+url,{...init,headers:{origin:c.APP_ORIGIN,cookie:cookieName+'='+sessions[who].token,'x-csrf-token':sessions[who].csrf,...(key?{'idempotency-key':key}:{}),...init.headers}});
  const form=(kind='text',bytes=audio,voiceId='voice0')=>{const body=new FormData();body.set('image',new Blob([new Uint8Array(png)],{type:'image/png'}),'image.png');body.set('voiceId',voiceId);body.set('kind',kind);if(kind==='text')body.set('text','Olá, esta é a minha fala.');else body.set('audio',new Blob([new Uint8Array(bytes)],{type:'audio/wav'}),'speech.wav');return body;};
  const enqueue=async(kind='text',key=randomUUID())=>{const res=await request('/talking-photos',{method:'POST',body:form(kind)},0,key);assert.equal(res.status,202,await res.clone().text());return {id:(await res.json()).id as string,key};};
  const row=async(id:string)=>(await db.query('SELECT * FROM talking_photo_jobs WHERE id=$1',[id])).rows[0];
  const clear=async()=>{await db.query('DELETE FROM video_jobs');await db.query('DELETE FROM talking_photo_jobs');for(const dir of ['uploads','outputs'])for(const file of await readdir(dataPath(c,dir)))await rm(dataPath(c,dir+'/'+file),{force:true});};
  let tts=0,sts=0;
  const speech={generate:async(id:string,text:string,out:string,natural?:boolean)=>{tts++;assert.equal(id,'voice0');assert.match(text,/Olá/);assert.equal(natural,true);await copyFile(voice,out);},convertVoice:async(id:string,input:string,out:string)=>{sts++;assert.equal(id,'voice0');assert.equal((await readFile(input)).subarray(0,4).toString(),'fLaC');assert.ok(Math.abs(await probe(c,input)-2)<0.1);await copyFile(voice,out);}};
  function provider(options:{loseVideo?:boolean;loseSync?:boolean;failSync?:boolean;downloadOnce?:boolean;processing?:boolean}={}) {
    let creates=0,syncs=0,uploads=0,gets=0,downloads=0;
    const api=new TalkingReplicate('fake-video',async(input,init)=>{
      const url=new URL(String(input));
      if(url.hostname==='replicate.delivery'){downloads++;assert.equal((init?.headers as any)?.Authorization,undefined);if(options.downloadOnce&&downloads===1)throw new TypeError('offline');return new Response(new Uint8Array(mp4));}
      assert.equal(url.origin,'https://api.replicate.com');assert.equal((init?.headers as any).Authorization,'Bearer fake-video');
      if(url.pathname==='/v1/files'){uploads++;const file=(init!.body as FormData).get('content') as Blob;if(file.type==='audio/wav')assert.equal(Buffer.from(await file.arrayBuffer()).subarray(0,4).toString(),'RIFF');return Response.json({urls:{get:'https://api.replicate.com/v1/files/'+uploads}});}
      if(init?.method==='POST') {
        const payload=JSON.parse(init.body as string).input;
        if(url.pathname.includes(TALK_MODEL)){creates++;assert.deepEqual(Object.keys(payload).sort(),['duration','prompt','resolution','start_image']);assert.equal(payload.duration,3);assert.equal(payload.resolution,'720p');assert.match(payload.prompt,/speaking naturally/);if(options.loseVideo)throw new TypeError('lost paid animation');return Response.json({id:'animation1',status:'starting'});}
        assert.equal(url.pathname,'/v1/models/'+LIPSYNC_MODEL+'/predictions');syncs++;assert.equal(payload.sync_mode,'cut_off');assert.equal(payload.active_speaker,false);assert.equal(payload.temperature,0.5);if(options.loseSync)throw new TypeError('lost sync');return Response.json({id:'sync1',status:'starting'});
      }
      gets++;const id=url.pathname.endsWith('/animation1')?'animation1':'sync1';
      return Response.json({id,status:options.processing&&gets===1?'processing':options.failSync&&id==='sync1'?'failed':'succeeded',error:options.failSync?'Sync unavailable fake-video':null,output:'https://replicate.delivery/'+id+'.mp4'});
    });return {api,count:()=>({creates,syncs,uploads,gets,downloads})};
  }
  const tick=async(remote:TalkingProvider)=>{await db.query('UPDATE talking_photo_jobs SET next_poll_at=now()');await talkingPhotoTick(db,c,remote,speech,async()=>{});};
  try {
    await t.test('private clone list, CSRF, mixed inputs, long/spoofed audio and idempotency are checked before paid work',async()=>{
      assert.deepEqual(await (await request('/talking-photos/voices')).json(),[{id:'voice0',name:'Minha voz 0'}]);
      assert.equal((await request('/talking-photos',{method:'POST',body:form(),headers:{'x-csrf-token':'bad'}},0,randomUUID())).status,403);
      assert.equal((await request('/talking-photos',{method:'POST',body:form('audio',Buffer.from('fake'))},0,randomUUID())).status,422);
      assert.equal((await request('/talking-photos',{method:'POST',body:form('text',audio,'voice1')},0,randomUUID())).status,422);
      const mixed=form();mixed.set('audio',new Blob([new Uint8Array(audio)],{type:'audio/wav'}),'speech.wav');assert.equal((await request('/talking-photos',{method:'POST',body:mixed},0,randomUUID())).status,422);
      assert.deepEqual(await readdir(dataPath(c,'uploads')),[]);
      const longKey=randomUUID();
      const response=await request('/talking-photos',{method:'POST',body:form('audio',await readFile(long))},0,longKey);
      assert.equal(response.status,202,await response.clone().text());
      const longId=(await response.json()).id,prepared=dataPath(c,(await row(longId)).input_path);
      assert.equal(await probe(c,prepared),30);
      // Compare decoded samples, proving we kept the beginning without speeding up.
      const pcm=async(file:string)=> (await exec(c.FFMPEG_PATH,['-v','error','-i',file,'-t','30','-ar','48000','-ac','1','-f','s16le','pipe:1'],{encoding:'buffer',maxBuffer:4*1024*1024})).stdout;
      assert.deepEqual(await pcm(prepared),await pcm(long));
      assert.equal((await (await request('/talking-photos',{method:'POST',body:form('audio',await readFile(long))},0,longKey)).json()).id,longId);
      await clear();
      const {id,key}=await enqueue();assert.equal((await (await request('/talking-photos',{method:'POST',body:form()},0,key)).json()).id,id);
      assert.equal((await request('/talking-photos',{method:'POST',body:form('audio')},0,key)).status,409);await clear();assert.equal(tts+sts,0);
    });
    await t.test('text and uploaded/recorded speech each create one voice, one animation, one lipsync and a saved downloadable MP4',async()=>{
      for(const kind of ['text','audio']) {
        const {id}=await enqueue(kind),remote=provider();await tick(remote.api);assert.equal((await row(id)).status,'pending');
        await tick(remote.api);assert.equal((await row(id)).status,'completed',(await row(id)).error);assert.deepEqual(remote.count(),{creates:1,syncs:1,uploads:3,gets:2,downloads:2});
        const saved=(await db.query('SELECT * FROM video_jobs WHERE id=$1',[id])).rows[0];assert.equal(saved.status,'completed');assert.equal(saved.output_duration_seconds,3);assert.equal(saved.voice_name,'Minha voz 0');
        assert.ok(await probe(c,dataPath(c,saved.output_path))>=3);assert.deepEqual(await readdir(dataPath(c,'uploads')),[]);
        const download=await request('/videos/'+id+'/video?download=1');assert.equal(download.status,200);assert.ok((await download.arrayBuffer()).byteLength>0);
        assert.equal((await request('/videos/'+id+'/video',{},1)).status,404);assert.equal((await request('/talking-photos/'+id+'/audio',{},1)).status,404);
        assert.equal((await request('/videos/'+id,{method:'DELETE'})).status,204);assert.deepEqual(await (await request('/talking-photos')).json(),[]);await clear();
      }
      assert.equal(tts,1);assert.equal(sts,1);
    });
    await t.test('known prediction IDs and interrupted downloads resume without regenerating paid voice or video',async()=>{
      const {id}=await enqueue(),remote=provider({processing:true,downloadOnce:true}),before=tts;
      await tick(remote.api);assert.equal((await row(id)).status,'video_processing');
      await recoverTalkingPhotos(db,c);await tick(remote.api);assert.equal((await row(id)).status,'video_downloading');
      await recoverTalkingPhotos(db,c);await tick(remote.api);await tick(remote.api);
      assert.equal((await row(id)).status,'completed');assert.equal(tts,before+1);assert.equal(remote.count().creates,1);assert.equal(remote.count().syncs,1);await clear();
    });
    await t.test('lost paid submissions never retry; a failed lipsync still delivers the paid animation with chosen audio and warning',async()=>{
      let job=await enqueue(),remote=provider({loseVideo:true});await tick(remote.api);assert.equal((await row(job.id)).status,'uncertain');
      await recoverTalkingPhotos(db,c);await tick(remote.api);assert.equal(remote.count().creates,1);assert.equal((await request('/talking-photos/'+job.id+'/audio')).status,200);await clear();
      for(const options of [{loseSync:true},{failSync:true}]) {
        job=await enqueue();remote=provider(options);await tick(remote.api);await tick(remote.api);
        const saved=await row(job.id);assert.equal(saved.status,'completed');assert.match(saved.warning,/sem ajuste labial/);assert.doesNotMatch(saved.warning,/fake-video/);
        assert.equal((await request('/videos/'+job.id+'/video')).status,200);await recoverTalkingPhotos(db,c);await tick(remote.api);assert.equal(remote.count().syncs,1);await clear();
      }
    });
    await t.test('crashed voice stage recovers only an atomically committed audio file; active calls are not resubmitted',async()=>{
      let {id}=await enqueue();await db.query("UPDATE talking_photo_jobs SET status='audio_submitting' WHERE id=$1",[id]);
      await copyFile(voice,dataPath(c,talkingFiles(id).audio));await recoverTalkingPhotos(db,c);assert.equal((await row(id)).status,'pending');
      const before=tts,remote=provider();await tick(remote.api);await tick(remote.api);assert.equal(tts,before);assert.equal((await row(id)).status,'completed');await clear();
      ({id}=await enqueue());await db.query("UPDATE talking_photo_jobs SET status='audio_submitting' WHERE id=$1",[id]);await recoverTalkingPhotos(db,c);assert.equal((await row(id)).status,'uncertain');await clear();
    });
    await t.test('a genuine 30-second recording is not rejected because of MP3 encoder padding',async()=>{
      const thirty=path.join(root,'thirty.wav'),converted=path.join(root,'thirty.mp3');
      await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i','sine=duration=30','-y',thirty]);await exec(c.FFMPEG_PATH,['-v','error','-i',thirty,'-c:a','libmp3lame','-y',converted]);
      const response=await request('/talking-photos',{method:'POST',body:form('audio',await readFile(thirty))},0,randomUUID());assert.equal(response.status,202);const {id}=await response.json();
      let creates=0;const remote:TalkingProvider={upload:async()=>'https://api.replicate.com/v1/files/audio30',animate:async(_image,duration)=>{creates++;assert.equal(duration,30);return {id:'thirty',status:'starting'};},sync:async()=>{throw new Error('not ready');},get:async id=>({id,status:'processing'}),download:async()=>{throw new Error('not ready');}};
      await talkingPhotoTick(db,c,remote,{generate:speech.generate,convertVoice:async(_id,_input,output)=>copyFile(converted,output)},async()=>{});
      assert.equal((await row(id)).status,'video_processing',(await row(id)).error);assert.equal(creates,1);await clear();
    });
    await t.test('32-second generated speech is trimmed once and recovery reuses the same saved audio',async()=>{
      const {id}=await enqueue(),file=dataPath(c,talkingFiles(id).audio);
      const generated=path.join(root,'generated32.mp3');
      await exec(c.FFMPEG_PATH,['-v','error','-i',long,'-c:a','libmp3lame','-y',generated]);
      let calls=0,animations=0;
      const remote:TalkingProvider={upload:async()=>'https://api.replicate.com/v1/files/trimmed',animate:async(_image,duration)=>{animations++;assert.equal(duration,30);return {id:'trimmed',status:'starting'};},sync:async()=>{throw new Error('not ready');},get:async id=>({id,status:'processing'}),download:async()=>{throw new Error('not ready');}};
      await talkingPhotoTick(db,c,remote,{...speech,generate:async(_voice,_text,out)=>{calls++;await copyFile(generated,out);}},async()=>{});
      assert.equal((await row(id)).status,'video_processing',(await row(id)).error);
      assert.equal((await row(id)).duration_seconds,30);assert.equal(calls,1);assert.equal(animations,1);
      const trimmed=await readFile(file);
      await recoverTalkingPhotos(db,c);
      assert.equal(await measureTalkingSpeech(c,file,id),30);
      assert.deepEqual(await readFile(file),trimmed);
      const shortId=randomUUID(),short=dataPath(c,talkingFiles(shortId).audio);
      await copyFile(voice,short);assert.equal(await measureTalkingSpeech(c,short,shortId),2);
      assert.deepEqual(await readFile(short),await readFile(voice));await clear();
    });
    await t.test('blocking an account between voice and animation stops the next paid stage',async()=>{
      const {id}=await enqueue(),remote=provider();
      try {
        await talkingPhotoTick(db,c,remote.api,{...speech,generate:async(_id,_text,output)=>{await copyFile(voice,output);await db.query('UPDATE users SET active=false WHERE id=$1',[owners[0]]);}},async()=>{});
        assert.equal((await row(id)).status,'failed');assert.match((await row(id)).error,/Nenhuma próxima etapa paga/);assert.equal(remote.count().creates,0);
      }finally {await db.query('UPDATE users SET active=true WHERE id=$1',[owners[0]]);await clear();}
    });
    await t.test('account deletion waits for a running photo stage and later removes only that account’s drafts and paid files',async()=>{
      const {id}=await enqueue();await db.query("UPDATE talking_photo_jobs SET status='video_processing',video_id='paid' WHERE id=$1",[id]);
      await writeFile(dataPath(c,talkingFiles(id).audio),'paid audio');
      const provider=new ElevenLabs('fake',async()=>Response.json({status:'ok',voices:[],has_more:false}));const zap=new Zap(db,c,provider);
      try {
        const deletion=new UserDeletion(db,c,provider,zap);
        await assert.rejects(deletion.remove(owners[0]),error=>error instanceof AppError&&error.status===409);
        assert.ok((await readFile(dataPath(c,talkingFiles(id).audio))).length);
        await db.query("UPDATE talking_photo_jobs SET status='failed' WHERE id=$1",[id]);await deletion.remove(owners[0]);
        await assert.rejects(readFile(dataPath(c,talkingFiles(id).audio)),{code:'ENOENT'});
        assert.equal((await db.query('SELECT id FROM talking_photo_jobs WHERE id=$1',[id])).rows.length,0);
        assert.equal((await db.query('SELECT id FROM users WHERE id=$1',[owners[1]])).rows.length,1);
      }finally {await zap.stop();}
    });
  } finally {await new Promise<void>(resolve=>app.close(()=>resolve()));await engine.close();await rm(root,{recursive:true,force:true});}
});
