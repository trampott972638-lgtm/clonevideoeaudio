import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,copyFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {chromium} from 'playwright';
import {testDb} from './helpers.js';
import {parseConfig} from '../server/config.js';
import {prepareStorage} from '../server/audio.js';
import {createApp} from '../server/app.js';
import {ElevenLabs} from '../server/elevenlabs.js';
import {cookieName,newSession} from '../server/auth.js';
import {talkingPhotoTick} from '../server/talking-photo-worker.js';
import type {TalkingProvider} from '../server/talking-photo-provider.js';
const exec=promisify(execFile),root=await mkdtemp(path.join(tmpdir(),'talking-photo-browser-'));
const c=parseConfig({DATABASE_URL:'test',APP_ORIGIN:'http://localhost',ADMIN_PASSWORD:'test',ELEVENLABS_API_KEY:'fake',REPLICATE_API_TOKEN:'fake',DATA_DIR:root});
const {db,engine}=await testDb();await prepareStorage(c);
const image=path.join(root,'scene.png'),wav=path.join(root,'input.wav'),animation=path.join(root,'animation.mp4');
await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i','color=c=blue:s=360x360','-frames:v','1','-y',image]);
await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i','sine=frequency=440:duration=2','-ar','48000','-ac','1','-y',wav]);
const owner=randomUUID();await db.query("INSERT INTO users(id,username,name,password_hash) VALUES($1,'talk-browser','Talk','unused')",[owner]);
await db.query("INSERT INTO voices(id,owner_id,name,status,elevenlabs_id) VALUES($1,$2,'Minha voz','ready','talker')",[randomUUID(),owner]);
const server=createApp(db,c,new ElevenLabs('fake',async()=>{throw new Error('No real paid calls');})).listen(0,'127.0.0.1');
await new Promise<void>(resolve=>server.once('listening',resolve));const origin='http://127.0.0.1:'+(server.address() as {port:number}).port;c.APP_ORIGIN=origin;
const executablePath=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
const browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{}),args:['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--use-file-for-fake-audio-capture='+wav]});
let texts=0,conversions=0,videos=0,syncs=0;
const speech={generate:async(_voice:string,_text:string,output:string)=>{texts++;await exec(c.FFMPEG_PATH,['-v','error','-i',wav,'-c:a','libmp3lame','-f','mp3','-y',output]);},convertVoice:async(_voice:string,input:string,output:string)=>{conversions++;await exec(c.FFMPEG_PATH,['-v','error','-i',input,'-c:a','libmp3lame','-f','mp3','-y',output]);}};
const remote:TalkingProvider={
  upload:async()=> 'https://api.replicate.com/v1/files/mock',
  animate:async(_image,duration)=>{videos++;await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i',`color=c=blue:s=360x360:r=16:d=${duration}`,'-c:v','libx264','-pix_fmt','yuv420p','-y',animation]);return {id:'animation'+videos,status:'starting'};},
  sync:async()=>{syncs++;return {id:'sync'+syncs,status:'starting'};},
  get:async id=>({id,status:'succeeded',output:'https://replicate.delivery/mock.mp4'}),download:async(_url,output)=>copyFile(animation,output),
};
try {
  const session=await newSession(db,{role:'user',userId:owner});const context=await browser.newContext({acceptDownloads:true,permissions:['microphone'],viewport:{width:1365,height:1000}});
  await context.addCookies([{name:cookieName,value:session.token,url:origin,httpOnly:true}]);const page=await context.newPage(),errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
  await page.goto(origin);await page.getByRole('button',{name:'Foto falante',exact:true}).click();await page.getByRole('heading',{name:'Foto falante',exact:true}).waitFor();
  for(const mode of ['text','upload','record']) {
    await page.getByLabel('Foto do cenário',{exact:true}).setInputFiles(image);await page.getByLabel('Voz clonada',{exact:true}).selectOption('talker');
    if(mode==='text') await page.getByLabel('O que a pessoa vai falar?',{exact:true}).fill('Olá! Esta é a minha voz.');
    if(mode==='upload') {await page.getByRole('button',{name:'Enviar arquivo',exact:true}).click();assert.equal(await page.locator('#talking-text').count(),0);await page.getByLabel('Arquivo de áudio',{exact:true}).setInputFiles(wav);}
    if(mode==='record') {
      await page.getByRole('button',{name:'Gravar áudio',exact:true}).click();assert.equal(await page.locator('#talking-audio').count(),0);
      await page.getByRole('button',{name:'Gravar agora',exact:true}).click();await page.getByRole('button',{name:'Parar gravação',exact:true}).waitFor();
      assert.equal(await page.getByRole('button',{name:'Enviar arquivo',exact:true}).isDisabled(),true);
      await page.waitForTimeout(1100);await page.getByRole('button',{name:'Parar gravação',exact:true}).click();
      await page.getByRole('button',{name:'Gravar agora',exact:true}).waitFor();await page.locator('.talking-audio-preview').waitFor();
    }
    const submitted=page.waitForResponse(r=>r.url().endsWith('/api/talking-photos')&&r.request().method()==='POST');
    await page.getByRole('button',{name:'Criar vídeo falante',exact:true}).click();const response=await submitted;assert.equal(response.status(),202,await response.text());
    const {id}=await response.json();await talkingPhotoTick(db,c,remote,speech,async()=>{});await talkingPhotoTick(db,c,remote,speech,async()=>{});
    assert.equal((await db.query('SELECT status,error FROM talking_photo_jobs WHERE id=$1',[id])).rows[0].status,'completed');
    await page.locator(`video[src="/api/videos/${id}/video"]`).waitFor();
    if(mode==='text') {
      const downloading=page.waitForEvent('download');await page.getByRole('link',{name:'Baixar vídeo',exact:true}).click();const download=await downloading;assert.ok((await readFile((await download.path())!)).length>0);
      await page.getByRole('button',{name:'Apagar vídeo',exact:true}).click();await page.getByRole('button',{name:'Sim, apagar',exact:true}).click();await page.locator(`video[src="/api/videos/${id}/video"]`).waitFor({state:'detached'});
    }
  }
  assert.deepEqual({texts,conversions,videos,syncs},{texts:1,conversions:2,videos:3,syncs:3});
  await page.getByRole('button',{name:'Vídeos',exact:true}).click();await page.locator('.saved-video-card').first().waitFor();assert.equal(await page.locator('.saved-video-card').count(),2);
  await page.setViewportSize({width:390,height:844});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);assert.deepEqual(errors,[]);
  console.log('PASS: text, uploaded audio, real browser microphone recording, input switching, paid-stage counts, video playback/download/delete, shared library and mobile layout.');
} finally {await browser.close();await new Promise<void>(resolve=>server.close(()=>resolve()));await engine.close();await rm(root,{recursive:true,force:true});}
