import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {chromium} from 'playwright';
import {testDb} from './helpers.js';
import {parseConfig} from '../server/config.js';
import {prepareStorage,probe} from '../server/audio.js';
import {createApp} from '../server/app.js';
import {ElevenLabs} from '../server/elevenlabs.js';
import {cookieName,newSession} from '../server/auth.js';
import {runJob} from '../server/worker.js';
const exec=promisify(execFile),root=await mkdtemp(path.join(tmpdir(),'audio-upload-browser-'));
const c=parseConfig({DATABASE_URL:'test',APP_ORIGIN:'http://localhost',ADMIN_PASSWORD:'test',ELEVENLABS_API_KEY:'fake',DATA_DIR:root});
const {db,engine}=await testDb();await prepareStorage(c);
const wav=path.join(root,'input.ogg'),mp3=path.join(root,'output.mp3');
await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i','sine=duration=2','-c:a','libopus','-y',wav]);
await exec(c.FFMPEG_PATH,['-v','error','-i',wav,'-c:a','libmp3lame','-y',mp3]);
const converted=await readFile(mp3),owner=randomUUID(),voice=randomUUID();
await db.query("INSERT INTO users(id,username,name,password_hash) VALUES($1,'audio-browser','Audio','unused')",[owner]);
await db.query("INSERT INTO voices(id,owner_id,name,status,elevenlabs_id) VALUES($1,$2,'Minha voz','ready','clone-browser')",[voice,owner]);
let texts=0,conversions=0;
const provider=new ElevenLabs('fake',async()=>{throw new Error('No real API calls');});
provider.generate=async(id,text,out)=>{texts++;assert.equal(id,'clone-browser');assert.equal(text,'Olá, teste por texto.');await writeFile(out,converted,{flag:'wx'});};
provider.convertVoice=async(id,input,out)=>{conversions++;assert.equal(id,'clone-browser');assert.ok(Math.abs(await probe(c,input)-2)<0.01);await writeFile(out,converted,{flag:'wx'});};
const server=createApp(db,c,provider).listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));
const origin='http://127.0.0.1:'+(server.address() as {port:number}).port;c.APP_ORIGIN=origin;
const executablePath=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
const browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
try{
  const session=await newSession(db,{role:'user',userId:owner}),context=await browser.newContext({acceptDownloads:true,viewport:{width:1365,height:1000}});
  await context.addCookies([{name:cookieName,value:session.token,url:origin,httpOnly:true}]);const page=await context.newPage(),errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(origin);await page.getByRole('button',{name:'Gerar áudio',exact:true}).first().click();
  await page.getByRole('heading',{name:'Gerar áudio',exact:true}).waitFor();
  const form=page.locator('form.generation-form');
  await page.getByLabel('Texto para gerar áudio',{exact:true}).fill('Olá, teste por texto.');
  await form.getByRole('button',{name:'Enviar áudio',exact:true}).click();assert.equal(await page.locator('#speech-text').count(),0);assert.equal(await page.locator('#speech-version').count(),0);
  await page.getByLabel('Arquivo de áudio',{exact:true}).setInputFiles(wav);await page.getByLabel('Áudio enviado',{exact:true}).waitFor();
  await form.getByRole('button',{name:'Texto',exact:true}).click();assert.equal(await page.getByLabel('Texto para gerar áudio',{exact:true}).inputValue(),'Olá, teste por texto.');
  for(const mode of ['text','audio']){
    if(mode==='audio'){
      await form.getByRole('button',{name:'Enviar áudio',exact:true}).click();
      await page.getByLabel('Arquivo de áudio',{exact:true}).setInputFiles(wav);
    }
    const endpoint=mode==='text'?'/api/generations':'/api/generations/audio';
    const submitted=page.waitForResponse(r=>r.url().endsWith(endpoint)&&r.request().method()==='POST');
    await form.getByRole('button',{name:'Gerar áudio',exact:true}).click();const response=await submitted;assert.equal(response.status(),202,await response.text());const {id}=await response.json();
    await db.query("UPDATE jobs SET status='processing' WHERE id=$1",[id]);await runJob(db,c,provider,(await db.query('SELECT * FROM jobs WHERE id=$1',[id])).rows[0]);
    const player=page.locator(`.job-row:has(audio[src="/api/jobs/${id}/audio"])`);await player.waitFor();
    const download=page.waitForEvent('download');await player.getByRole('link',{name:'Baixar áudio OGG'}).click();assert.ok((await readFile((await (await download).path())!)).length>0);
  }
  assert.deepEqual({texts,conversions},{texts:1,conversions:1});
  await page.setViewportSize({width:390,height:844});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);assert.deepEqual(errors,[]);
  console.log('PASS: text/audio switching, text preserved, WhatsApp upload, correct voice API, saved players, downloads and mobile layout.');
}finally{await browser.close();await new Promise<void>(r=>server.close(()=>r()));await engine.close();await rm(root,{recursive:true,force:true});}
