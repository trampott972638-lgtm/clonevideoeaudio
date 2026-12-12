// Real browser, database and upload. Both remote AI providers are simulated.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm,copyFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {chromium} from 'playwright';
import {testDb} from './helpers.js';
import {parseConfig} from '../server/config.js';
import {prepareStorage} from '../server/audio.js';
import {createApp} from '../server/app.js';
import {ElevenLabs} from '../server/elevenlabs.js';
import {newSession,cookieName} from '../server/auth.js';
import {videoTick} from '../server/video-worker.js';
import type {VideoProvider} from '../server/kling.js';

const root=await mkdtemp(path.join(tmpdir(),'vox-faces-browser-'));
const c=parseConfig({DATABASE_URL:'test',APP_ORIGIN:'http://localhost',ADMIN_PASSWORD:'test',ELEVENLABS_API_KEY:'fake',REPLICATE_API_TOKEN:'fake-replicate',KLING_REFERENCE_MODEL:'kwaivgi/kling-v4.0',DATA_DIR:root});
const {db,engine}=await testDb();await prepareStorage(c);
const owner=randomUUID();await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)',[owner,'faces-browser',c.ADMIN_PASSWORD_HASH]);
const session=await newSession(db,{role:'user',userId:owner});
const video=path.join(root,'video.mp4'),image=path.join(root,'image.png');
const exec=promisify(execFile);
await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i','testsrc2=size=720x720:rate=25:duration=3','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-y',video]);
await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i','color=c=blue:s=360x360','-frames:v','1','-y',image]);
const png=await readFile(image);
const server=createApp(db,c,new ElevenLabs('fake',async()=>{throw new Error('No remote audio');})).listen(0,'127.0.0.1');
await new Promise<void>(resolve=>server.once('listening',resolve));c.APP_ORIGIN='http://127.0.0.1:'+(server.address() as {port:number}).port;
const executablePath=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
const browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
let creates=0;
const remote:VideoProvider={
  upload:async file=>'https://api.replicate.com/v1/files/'+path.basename(file),
  create:async input=>{creates++;assert.equal(input.model,'kwaivgi/kling-v4.0');assert.equal(input.referenceImages?.length,4);return {id:'video-browser',status:'starting'};},
  get:async()=>({id:'video-browser',status:'succeeded',output:'https://replicate.delivery/mock.mp4'}),
  download:async(_url,file)=>copyFile(video,file),
};
try {
  const context=await browser.newContext({viewport:{width:1365,height:1000},acceptDownloads:true});
  await context.addCookies([{name:cookieName,value:session.token,url:c.APP_ORIGIN,httpOnly:true}]);
  const page=await context.newPage(),errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(c.APP_ORIGIN);await page.getByRole('button',{name:'Criar vídeo',exact:true}).click();
  await page.getByRole('heading',{name:'Criar vídeo',exact:true}).waitFor();
  const use=page.getByRole('button',{name:'Ativar referências',exact:true});
  assert.equal(await use.getAttribute('aria-pressed'),'false');
  assert.equal(await page.locator('#face_front').count(),0);
  assert.equal(await page.locator('.video-form input[type=file]').count(),2);
  await page.getByLabel('Vídeo original',{exact:true}).setInputFiles(video);await page.getByLabel('Imagem de referência',{exact:true}).setInputFiles(image);
  await use.click();
  await page.getByText('Kling 4.0 · custo maior na Replicate.',{exact:true}).waitFor();
  const uploadFace=async(name:string)=>page.locator('#'+name).setInputFiles({name:name+'.png',mimeType:'image/png',buffer:png});
  await uploadFace('face_front');
  await page.locator('.video-form').getByRole('button',{name:'Criar vídeo',exact:true}).click();
  await page.getByText('Envie a foto frontal séria e pelo menos mais uma referência do rosto.',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Desativar referências',exact:true}).click();
  assert.equal(await page.locator('#face_front').count(),0);
  await use.click();
  assert.equal(await page.locator('#face_front').evaluate((input:HTMLInputElement)=>input.files?.length),0);
  for(const name of ['face_front','face_smile','face_left','face_right']) await uploadFace(name);
  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth),false);
  await page.setViewportSize({width:1365,height:1000});
  const submitted=page.waitForResponse(r=>r.url().endsWith('/api/videos')&&r.request().method()==='POST');
  await page.locator('.video-form').getByRole('button',{name:'Criar vídeo',exact:true}).click();
  const response=await submitted;assert.equal(response.status(),202);const id=(await response.json()).id;
  assert.equal((await db.query('SELECT face_paths FROM video_jobs WHERE id=$1',[id])).rows[0].face_paths.length,4);
  await videoTick(db,c,remote);
  await page.getByText('Vídeo pronto',{exact:true}).waitFor();
  const downloading=page.waitForEvent('download');await page.getByRole('link',{name:'Baixar vídeo',exact:true}).click();
  const download=await downloading;assert.deepEqual(await readFile((await download.path())!),await readFile(path.join(root,(await db.query('SELECT output_path FROM video_jobs WHERE id=$1',[id])).rows[0].output_path)));
  assert.equal(creates,1);assert.deepEqual(errors,[]);
  await db.query("UPDATE video_jobs SET status='failed',output_path=NULL,error='Erro antigo sem detalhe',remote_id='existing-failure' WHERE id=$1",[id]);
  let diagnostics=0;
  const detailed='A geração falhou. Motivo informado pelo provedor: Kling upstream service unavailable. ID na Replicate: existing-failure.';
  await page.route('**/api/videos/*/diagnostic',route=>{diagnostics++;assert.equal(route.request().method(),'POST');return route.fulfill({json:{error:detailed}});});
  await page.reload();await page.getByRole('button',{name:'Criar vídeo',exact:true}).click();
  await page.getByRole('button',{name:'Atualizar motivo do erro',exact:true}).click();
  await page.getByText(detailed,{exact:true}).waitFor();
  assert.equal(diagnostics,1);assert.equal(creates,1,'diagnostics must not create another video');
  await page.setViewportSize({width:390,height:844});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth),false);
  assert.deepEqual(errors,[]);
  console.log('PASS: optional four face inputs, minimum-photo validation, clearing on toggle, mobile layout, higher-cost notice and playable/downloadable result through Replicate.');
  console.log('PASS: existing failure diagnostics refresh on screen without another generation, with mobile wrapping.');
} finally {await browser.close();await new Promise<void>(resolve=>server.close(()=>resolve()));await engine.close();await rm(root,{recursive:true,force:true});}
