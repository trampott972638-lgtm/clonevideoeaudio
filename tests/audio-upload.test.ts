import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {testDb} from './helpers.js';
import {parseConfig} from '../server/config.js';
import {dataPath,probe,prepareStorage} from '../server/audio.js';
import {createApp} from '../server/app.js';
import {ElevenLabs} from '../server/elevenlabs.js';
import {newSession,cookieName} from '../server/auth.js';
import {runJob,recover} from '../server/worker.js';

test('Gerar áudio: private standalone file conversion, full duration, idempotency and no text synthesis',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'audio-upload-')),exec=promisify(execFile);
  const c=parseConfig({DATABASE_URL:'test',APP_ORIGIN:'http://localhost',ADMIN_PASSWORD:'test',ELEVENLABS_API_KEY:'fake',DATA_DIR:root});
  const {db,engine}=await testDb();await prepareStorage(c);
  const original=path.join(root,'whatsapp.ogg'),output=path.join(root,'voice.mp3'),long=path.join(root,'long.ogg');
  await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i','sine=duration=32','-c:a','libopus','-y',original]);
  await exec(c.FFMPEG_PATH,['-v','error','-i',original,'-c:a','libmp3lame','-y',output]);
  await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i','sine=duration=301','-c:a','libopus','-y',long]);
  const bytes=await readFile(original),converted=await readFile(output),owners=[randomUUID(),randomUUID()],voices=[randomUUID(),randomUUID()];
  for(let i=0;i<2;i++){
    await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)',[owners[i],'upload'+i,'unused']);
    await db.query("INSERT INTO voices(id,owner_id,name,status,elevenlabs_id) VALUES($1,$2,$3,'ready',$4)",[voices[i],owners[i],'Minha voz '+i,'clone'+i]);
  }
  let calls=0,lose=false;
  const provider=new ElevenLabs('fake',async(url,init)=>{
    calls++;assert.equal(String(url),'https://api.elevenlabs.io/v1/voice-changer/clone0?output_format=mp3_44100_128');
    const body=init!.body as FormData;assert.equal(body.get('model_id'),'eleven_multilingual_sts_v2');assert.equal(body.has('text'),false);
    assert.equal(Buffer.from(await (body.get('audio') as Blob).arrayBuffer()).subarray(0,4).toString(),'fLaC');
    const settings=JSON.parse(String(body.get('voice_settings')));assert.equal(settings.speed,1);assert.equal(body.get('remove_background_noise'),'false');
    if(lose)throw new TypeError('lost paid response');
    return new Response(new Uint8Array(converted),{headers:{'content-type':'audio/mpeg'}});
  });
  const sessions=await Promise.all(owners.map(userId=>newSession(db,{role:'user',userId})));
  const server=createApp(db,c,provider).listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));
  const origin='http://127.0.0.1:'+(server.address() as {port:number}).port;
  const request=(url:string,init:RequestInit={},who=0,key?:string)=>fetch(origin+'/api'+url,{...init,headers:{origin:c.APP_ORIGIN,cookie:cookieName+'='+sessions[who].token,'x-csrf-token':sessions[who].csrf,...(key?{'idempotency-key':key}:{}),...init.headers}});
  const form=(audio=bytes,voiceId=voices[0])=>{const body=new FormData();body.set('voiceId',voiceId);body.set('audio',new Blob([new Uint8Array(audio)],{type:'application/octet-stream'}),'whatsapp.opus');return body;};
  const submit=(body=form(),key=randomUUID(),who=0)=>request('/generations/audio',{method:'POST',body},who,key);
  const row=async(id:string)=>(await db.query('SELECT * FROM jobs WHERE id=$1',[id])).rows[0];
  const work=async(id:string)=>{await db.query("UPDATE jobs SET status='processing' WHERE id=$1",[id]);await runJob(db,c,provider,await row(id),{adjust:async()=>assert.fail('Audio input must never call a text AI')});};
  try{
    await t.test('invalid files, foreign voices, extra fields and long inputs fail before paid work',async()=>{
      assert.equal((await request('/generations/audio',{method:'POST',body:form(),headers:{'x-csrf-token':'bad'}},0,randomUUID())).status,403);
      assert.equal((await submit(form(Buffer.from('not audio')))).status,422);
      assert.equal((await submit(form(bytes,voices[1]))).status,404);
      const mixed=form();mixed.set('text','should not synthesize');assert.equal((await submit(mixed)).status,422);
      assert.equal((await submit(form(await readFile(long)))).status,422);
      assert.deepEqual(await readdir(dataPath(c,'uploads')),[]);assert.equal(calls,0);
    });
    await t.test('a WhatsApp file keeps all 32 seconds and returns playable, downloadable and deletable audio',async()=>{
      const key=randomUUID(),response=await submit(form(),key);assert.equal(response.status,202,await response.clone().text());const {id}=await response.json();
      const input=dataPath(c,(await row(id)).payload.input);assert.ok(Math.abs(await probe(c,input)-32)<0.01);
      const pcm=async(file:string)=>(await exec(c.FFMPEG_PATH,['-v','error','-i',file,'-ar','48000','-ac','1','-f','s16le','pipe:1'],{encoding:'buffer',maxBuffer:4*1024*1024})).stdout;
      assert.deepEqual(await pcm(input),await pcm(original));
      assert.equal((await (await submit(form(),key)).json()).id,id);assert.equal((await submit(form(bytes,voices[1]),key)).status,409);assert.equal((await submit(form(),key,1)).status,409);
      await work(id);const done=await row(id);assert.equal(done.status,'completed',done.error);assert.ok(Math.abs(done.duration_seconds-32)<0.1);assert.equal(calls,1);
      assert.deepEqual(await readdir(dataPath(c,'uploads')),[]);
      assert.equal((await request('/jobs/'+id+'/audio',{},1)).status,404);
      const download=await request('/jobs/'+id+'/audio?download=1');assert.equal(download.status,200);assert.match(download.headers.get('content-type')!,/audio\/ogg/);assert.ok((await download.arrayBuffer()).byteLength>0);
      assert.equal((await submit(form(),key)).status,202);assert.equal(calls,1);
      assert.equal((await request('/jobs/'+id+'/audio',{method:'DELETE'})).status,204);assert.equal((await request('/jobs/'+id+'/audio')).status,404);
    });
    await t.test('a lost paid response stays uncertain on restart without another conversion',async()=>{
      lose=true;const response=await submit();assert.equal(response.status,202);const {id}=await response.json();
      await work(id);assert.equal((await row(id)).status,'uncertain');const before=calls;
      await recover(db);assert.equal((await row(id)).status,'uncertain');assert.equal(calls,before);assert.deepEqual(await readdir(dataPath(c,'uploads')),[]);
    });
  }finally{await new Promise<void>(r=>server.close(()=>r()));await engine.close();await rm(root,{recursive:true,force:true});}
});
