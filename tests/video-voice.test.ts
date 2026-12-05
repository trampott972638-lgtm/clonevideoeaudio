import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, mkdir, rmdir, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import type { Server } from 'node:http';
import { testDb } from './helpers.js';
import { parseConfig, type Config } from '../server/config.js';
import { createApp } from '../server/app.js';
import { ElevenLabs } from '../server/elevenlabs.js';
import { Zap } from '../server/zap.js';
import { prepareStorage, dataPath, probe } from '../server/audio.js';
import { newSession, cookieName } from '../server/auth.js';
import { videoTick, recoverVideoJobs, type VideoVoiceServices } from '../server/video-worker.js';
import { videoVoiceFiles } from '../server/video-voice.js';
import { AppError } from '../server/errors.js';
import type { VideoProvider } from '../server/kling.js';

const exec=promisify(execFile), owner=randomUUID(), other=randomUUID();
let root:string,c:Config,server:Server,base:string,video:Buffer,image:Buffer,converted:Buffer,silent:Buffer;
let db:Awaited<ReturnType<typeof testDb>>['db'],engine:Awaited<ReturnType<typeof testDb>>['engine'];
let session:{token:string;csrf:string},otherSession:typeof session,zap:Zap,stsCalls=0,klingCalls=0;
const conversions:{id:string;source:Buffer}[]=[];
const speech=new ElevenLabs('private-key',async (url,init) => {
  const address=new URL(String(url));
  if(address.pathname==='/v2/voices') return Response.json({voices:[
    {voice_id:'my-clone',name:'Minha voz',category:'cloned'},
    {voice_id:'other-clone',name:'Voz privada',category:'cloned'},
    {voice_id:'premade',name:'Voz pronta',category:'premade'},
  ],has_more:false});
  assert.match(address.pathname,/^\/v1\/voice-changer\//,'must use the SAME converter as Zap, never TTS or text adjustment');
  stsCalls++;
  assert.ok(init?.body instanceof FormData);
  assert.equal(init.body.get('model_id'),'eleven_multilingual_sts_v2');
  assert.equal(init.body.get('remove_background_noise'),'false');
  assert.equal(JSON.parse(String(init.body.get('voice_settings'))).speed,1);
  assert.equal(init.body.has('text'),false);
  const bytes=Buffer.from(await (init.body.get('audio') as Blob).arrayBuffer());
  assert.equal(bytes.subarray(0,4).toString(),'fLaC');
  assert.equal((init.body.get('audio') as Blob).type,'audio/flac');
  conversions.push({id:address.pathname.split('/').at(-1)!,source:bytes});
  return new Response(new Uint8Array(converted),{headers:{'content-type':'audio/mpeg'}});
});
const remote:VideoProvider={
  upload:async () => 'https://api.replicate.com/v1/files/test',
  create:async () => {klingCalls++;return {id:'remote123',status:'starting'};},
  get:async () => ({id:'remote123',status:'succeeded',output:'https://replicate.delivery/final.mp4'}),
  download:async (_url,file) => {await writeFile(file,video);},
};
const voices:VideoVoiceServices={allowed:(id,voice) => zap.allowed(id,voice),convertVoice:(id,input,output) => speech.convertVoice(id,input,output)};
before(async () => {
  root=await mkdtemp(path.join(tmpdir(),'video-voice-'));
  c=parseConfig({NODE_ENV:'test',DATABASE_URL:'test',APP_ORIGIN:'http://localhost',ADMIN_PASSWORD:'test',ELEVENLABS_API_KEY:'test',REPLICATE_API_TOKEN:'test',DATA_DIR:root});
  await prepareStorage(c);({db,engine}=await testDb());
  for(const [id,name,voice] of [[owner,'owner','my-clone'],[other,'other','other-clone']]) {
    await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)',[id,name,c.ADMIN_PASSWORD_HASH]);
    await db.query("INSERT INTO voices(id,owner_id,name,elevenlabs_id,status) VALUES($1,$2,$3,$4,'ready')",[randomUUID(),id,name,voice]);
  }
  session=await newSession(db,{role:'user',userId:owner});otherSession=await newSession(db,{role:'user',userId:other});
  const tone=(frequency:number) => String.raw`aevalsrc=if(between(t\,0.4\,0.9)+between(t\,1.5\,2.1)\,0.3*sin(2*PI*${frequency}*t)\,0):s=48000:d=3`;
  await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i','testsrc2=size=360x360:rate=16:duration=3','-f','lavfi','-i',tone(440),'-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-shortest','-y',path.join(root,'original.mp4')]);
  await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i',tone(880),'-c:a','libmp3lame','-b:a','128k','-y',path.join(root,'converted.mp3')]);
  await exec(c.FFMPEG_PATH,['-v','error','-i',path.join(root,'original.mp4'),'-c:v','copy','-an','-y',path.join(root,'silent.mp4')]);
  await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i','color=s=360x360','-frames:v','1','-y',path.join(root,'image.png')]);
  video=await readFile(path.join(root,'original.mp4'));converted=await readFile(path.join(root,'converted.mp3'));silent=await readFile(path.join(root,'silent.mp4'));image=await readFile(path.join(root,'image.png'));
  zap=new Zap(db,c,speech);server=createApp(db,c,speech,()=>true,zap).listen(0,'127.0.0.1');
  await new Promise<void>(resolve => server.once('listening',resolve));
  base='http://127.0.0.1:'+(server.address() as {port:number}).port;
});
after(async () => {await new Promise<void>(resolve => server?.close(() => resolve()));await engine?.close();if(root) await rm(root,{recursive:true,force:true});});
function request(endpoint:string,options:RequestInit={},who=session,key?:string) {
  return fetch(base+'/api/videos'+endpoint,{...options,headers:{origin:c.APP_ORIGIN,cookie:`${cookieName}=${who.token}`,'x-csrf-token':who.csrf,...(key?{'idempotency-key':key}:{}),...(typeof options.body==='string'?{'content-type':'application/json'}:{}),...options.headers}});
}
function form(enabled=true,voice='my-clone',bytes=video) {
  const data=new FormData();data.set('video',new Blob([new Uint8Array(bytes)],{type:'video/mp4'}),'video.mp4');data.set('image',new Blob([new Uint8Array(image)],{type:'image/png'}),'image.png');
  data.set('replaceVoice',enabled?'1':'0');if(voice) data.set('voiceId',voice);return data;
}
async function enqueue(enabled=true,voice='my-clone',bytes=video) {
  const res=await request('',{method:'POST',body:form(enabled,voice,bytes)},session,randomUUID());assert.equal(res.status,202,await res.clone().text());return (await res.json()).id as string;
}
const row=async (id:string) => (await db.query('SELECT * FROM video_jobs WHERE id=$1',[id])).rows[0];
const due=() => db.query('UPDATE video_jobs SET next_poll_at=now()');
async function clear() {
  for(const job of (await db.query('SELECT * FROM video_jobs')).rows) for(const file of [job.video_path,job.image_path,job.output_path,...videoVoiceFiles(job.id),`outputs/video-${job.id}.mp4.part`]) if(file) await rm(dataPath(c,file),{force:true});
  await db.query('DELETE FROM video_jobs');
}
async function decode(file:string) {
  const {stdout}=await exec(c.FFMPEG_PATH,['-v','error','-i',file,'-map','0:a:0','-ac','1','-ar','8000','-f','f32le','pipe:1'],{encoding:'buffer',maxBuffer:1024*1024});
  return Array.from({length:stdout.length/4},(_,i) => stdout.readFloatLE(i*4));
}
function envelope(samples:number[]) {return Array.from({length:30},(_,i) => Math.sqrt(samples.slice(i*800,(i+1)*800).reduce((sum,v) => sum+v*v,0)/800)>0.02);}
function frequency(samples:number[]) {const section=samples.slice(4800,6400);return section.reduce((sum,v,i) => sum+(i>0 && v>=0 && section[i-1]<0?1:0),0)/0.2;}

test('video voice: same Zap STS conversion, rhythm, private selection and exactly-once paid work',async t => {
  await t.test('preferences start disabled, reuse Zap selection, save separately and isolate accounts',async () => {
    await db.query('INSERT INTO zap_preferences(owner_id,voice_id) VALUES($1,$2)',[owner,'my-clone']);
    let prefs=await (await request('/preferences')).json();assert.equal(prefs.enabled,false);assert.equal(prefs.voiceId,'my-clone');
    const saved=await request('/preferences',{method:'PUT',body:JSON.stringify({enabled:true,voiceId:'premade'})});assert.equal(saved.status,200);
    prefs=await (await request('/preferences')).json();assert.equal(prefs.voiceId,'premade');assert.equal(prefs.voiceName,'Voz pronta');
    assert.equal((await db.query('SELECT voice_id FROM zap_preferences WHERE owner_id=$1',[owner])).rows[0].voice_id,'my-clone');
    assert.equal((await (await request('/preferences',{},otherSession)).json()).voiceId,null);
    assert.equal((await request('/preferences',{method:'PUT',body:JSON.stringify({enabled:true,voiceId:'other-clone'})})).status,404);
  });
  await t.test('enabled audio requires an allowed voice; disabled and silent inputs do not',async () => {
    assert.equal((await request('',{method:'POST',body:form(true,'')},session,randomUUID())).status,422);
    assert.equal((await request('',{method:'POST',body:form(true,'other-clone')},session,randomUUID())).status,422);
    assert.equal((await db.query('SELECT id FROM video_jobs')).rows.length,0);assert.equal(stsCalls,0);
    assert.deepEqual(await readdir(dataPath(c,'uploads')),[]);
  });
  await t.test('same STS request keeps pauses and duration; final MP4 changes audio and copies video pixels unchanged',async () => {
    const beforeSts=stsCalls,beforeKling=klingCalls,id=await enqueue();
    await videoTick(db,c,remote,voices);const saved=await row(id);
    assert.equal(saved.status,'completed');assert.equal(saved.voice_status,'ready');assert.equal(saved.voice_id,'my-clone');
    assert.equal(stsCalls,beforeSts+1);assert.equal(klingCalls,beforeKling+1);assert.equal(conversions.at(-1)!.id,'my-clone');
    const extracted=path.join(root,'extracted.ogg');await writeFile(extracted,conversions.at(-1)!.source);
    const source=await decode(path.join(root,'original.mp4')),input=await decode(extracted),output=await decode(dataPath(c,saved.output_path));
    assert.deepEqual(envelope(input),envelope(source),'voice changer receives original pauses and rhythm');
    assert.deepEqual(envelope(output),envelope(source),'mux must preserve the converted speech/pause positions');
    assert.ok(Math.abs(frequency(source)-440)<15);assert.ok(Math.abs(frequency(output)-880)<15,'original voice must be replaced, not mixed underneath');
    assert.ok(Math.abs(await probe(c,dataPath(c,saved.output_path))-3)<0.05);
    const hash=async (file:string) => (await exec(c.FFMPEG_PATH,['-v','error','-i',file,'-map','0:v:0','-an','-f','hash','pipe:1'])).stdout;
    assert.equal(await hash(dataPath(c,saved.output_path)),await hash(path.join(root,'original.mp4')));
    for(const file of videoVoiceFiles(id)) await assert.rejects(readFile(dataPath(c,file)));
    await clear();
  });
  await t.test('disabled option keeps the original file and performs zero conversions',async () => {
    const count=stsCalls,id=await enqueue(false);await videoTick(db,c,remote,voices);const saved=await row(id);
    assert.equal(saved.status,'completed');assert.equal(saved.voice_status,'off');assert.equal(stsCalls,count);
    assert.deepEqual(await readFile(dataPath(c,saved.output_path)),video);await clear();
  });
  await t.test('silent input skips conversion even when enabled and no voice is selected',async () => {
    const count=stsCalls,id=await enqueue(true,'',silent);
    await videoTick(db,c,{...remote,download:async (_url,file) => {await writeFile(file,silent);}},voices);
    const saved=await row(id);assert.equal(saved.status,'completed');assert.equal(saved.voice_status,'skipped');assert.equal(stsCalls,count);
    assert.deepEqual(await readFile(dataPath(c,saved.output_path)),silent);await clear();
  });
  await t.test('voice is part of idempotency and the job snapshot cannot change with later preferences',async () => {
    const key=randomUUID();let res=await request('',{method:'POST',body:form()},session,key);assert.equal(res.status,202);const id=(await res.json()).id;
    res=await request('',{method:'POST',body:form()},session,key);assert.equal(res.status,200);
    assert.equal((await request('',{method:'POST',body:form(true,'premade')},session,key)).status,409);
    await request('/preferences',{method:'PUT',body:JSON.stringify({enabled:false,voiceId:'premade'})});
    assert.equal((await row(id)).voice_id,'my-clone');assert.equal((await row(id)).replace_voice,true);await clear();
  });
  await t.test('upload failures and restarts reuse saved conversion without paying STS twice',async () => {
    const count=stsCalls,id=await enqueue();
    await videoTick(db,c,{...remote,upload:async () => {throw new AppError(503,'upload interrupted');}},voices);
    assert.equal((await row(id)).status,'pending');assert.equal((await row(id)).voice_status,'ready');assert.equal(stsCalls,count+1);
    await recoverVideoJobs(db,c);await due();await videoTick(db,c,remote,voices);
    assert.equal((await row(id)).status,'completed');assert.equal(stsCalls,count+1);await clear();
  });
  await t.test('local mux failure still delivers the paid Kling result with an explicit voice warning',async () => {
    const count=stsCalls,paid=klingCalls,id=await enqueue(),block=dataPath(c,videoVoiceFiles(id)[3]);await mkdir(block);
    await videoTick(db,c,remote,voices);assert.equal((await row(id)).status,'completed');
    assert.equal((await row(id)).voice_status,'skipped');assert.match((await row(id)).warning,/não foi possível aplicar a troca de voz/);
    assert.deepEqual(await readFile(dataPath(c,(await row(id)).output_path)),video);
    await rmdir(block);await recoverVideoJobs(db,c);await due();await videoTick(db,c,remote,voices);
    assert.equal((await row(id)).status,'completed');assert.equal(stsCalls,count+1);assert.equal(klingCalls,paid+1);await clear();
  });
  await t.test('uncertain voice submission never retries and never starts Kling',async () => {
    const paid=klingCalls,id=await enqueue();let attempts=0;
    const interrupted={...voices,convertVoice:async () => {attempts++;throw new AppError(502,'Confira a ElevenLabs',true);}};
    await videoTick(db,c,remote,interrupted);assert.equal((await row(id)).status,'uncertain');assert.equal((await row(id)).voice_status,'uncertain');
    await recoverVideoJobs(db,c);await due();await videoTick(db,c,remote,interrupted);assert.equal(attempts,1);assert.equal(klingCalls,paid);await clear();
  });
  await t.test('restart recovers committed conversion, but never trusts an incomplete paid response',async () => {
    let id=await enqueue();await db.query("UPDATE video_jobs SET status='preparing',voice_status='converting' WHERE id=$1",[id]);
    await writeFile(dataPath(c,videoVoiceFiles(id)[2]),converted);await recoverVideoJobs(db,c);
    assert.equal((await row(id)).status,'pending');assert.equal((await row(id)).voice_status,'ready');
    const count=stsCalls;await videoTick(db,c,remote,voices);assert.equal((await row(id)).status,'completed');assert.equal(stsCalls,count);await clear();
    id=await enqueue();await db.query("UPDATE video_jobs SET status='preparing',voice_status='converting' WHERE id=$1",[id]);
    await writeFile(dataPath(c,videoVoiceFiles(id)[1]),converted);await recoverVideoJobs(db,c);assert.equal((await row(id)).status,'uncertain');await clear();
  });
  await t.test('large duration changes are rejected rather than stretching audio or cutting speech',async () => {
    const paid=klingCalls,id=await enqueue();
    await videoTick(db,c,remote,{...voices,convertVoice:async (_voice,_input,file) => {
      await exec(c.FFMPEG_PATH,['-v','error','-i',path.join(root,'converted.mp3'),'-t','1','-f','mp3','-y',file]);
    }});
    assert.equal((await row(id)).status,'uncertain');assert.match((await row(id)).error,/duração/);assert.equal(klingCalls,paid);await clear();
  });
});
