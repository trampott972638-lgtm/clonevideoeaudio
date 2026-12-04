// Real browser, database, multipart, FFprobe, playback and download. Remote AI is simulated.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, copyFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { testDb } from './helpers.js';
import { parseConfig } from '../server/config.js';
import { prepareStorage } from '../server/audio.js';
import { createApp } from '../server/app.js';
import { ElevenLabs } from '../server/elevenlabs.js';
import { newSession, cookieName } from '../server/auth.js';
import { videoTick } from '../server/video-worker.js';
import type { VideoProvider } from '../server/kling.js';

const root = await mkdtemp(path.join(tmpdir(),'vox-create-video-browser-'));
const {db,engine} = await testDb();
const c = parseConfig({NODE_ENV:'test',DATABASE_URL:'test',APP_ORIGIN:'http://localhost',ADMIN_PASSWORD:'test-only',ELEVENLABS_API_KEY:'fake',REPLICATE_API_TOKEN:'fake-replicate',DATA_DIR:root});
await prepareStorage(c);
const exec = promisify(execFile), video = path.join(root,'video.mp4'), image = path.join(root,'image.png');
await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i','testsrc2=size=360x360:rate=16:duration=3','-f','lavfi','-i','sine=frequency=440:duration=3','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-shortest','-y',video]);
await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i','color=c=blue:s=360x360','-frames:v','1','-y',image]);
const owner = randomUUID();
await db.query("INSERT INTO users(id,username,name,password_hash) VALUES($1,'videobrowser','Video','unused')",[owner]);
const session = await newSession(db,{role:'user',userId:owner});
const server = createApp(db,c,new ElevenLabs('fake',async () => { throw new Error('Audio provider must not be used'); })).listen(0,'127.0.0.1');
await new Promise<void>(resolve => server.once('listening',resolve));
const origin = 'http://127.0.0.1:' + (server.address() as {port:number}).port; c.APP_ORIGIN = origin;
const executablePath = process.env.CHROME_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
const browser = await chromium.launch({headless:true,...(executablePath ? {executablePath} : {})});
let creates = 0;
const remote: VideoProvider = {
  upload:async () => 'https://api.replicate.com/v1/files/test',
  create:async () => { creates++; return {id:'remote123',status:'starting'}; },
  get:async () => ({id:'remote123',status:'processing'}), download:async (_url,file) => copyFile(video,file),
};
try {
  const context = await browser.newContext({viewport:{width:1365,height:1000},acceptDownloads:true});
  await context.addCookies([{name:cookieName,value:session.token,url:origin,httpOnly:true}]);
  const page = await context.newPage(), errors: string[] = [];
  page.on('pageerror',error => errors.push(error.message));
  await page.goto(origin); await page.getByRole('button',{name:'Criar vídeo',exact:true}).click();
  await page.getByRole('heading',{name:'Criar vídeo'}).waitFor();
  assert.equal(await page.locator('.video-panel input[type=file]').count(),2);
  assert.equal(await page.locator('.video-panel button').count(),1);
  const create = page.locator('.video-panel').getByRole('button',{name:'Criar vídeo',exact:true});
  assert.equal(await create.isDisabled(),true);
  await page.getByLabel('Vídeo original',{exact:true}).setInputFiles(video);
  await page.getByLabel('Imagem de referência',{exact:true}).setInputFiles(image);
  await create.waitFor({state:'visible'});
  await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('.video-form button')?.disabled);
  const accepted = page.waitForResponse(response => response.url().endsWith('/api/videos') && response.request().method() === 'POST');
  await create.click(); assert.equal((await accepted).status(),202);
  await page.getByText('Na fila',{exact:true}).waitFor(); assert.equal(await create.isDisabled(),true);
  await videoTick(db,c,remote);
  await page.getByText('Criando seu vídeo…',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Minhas vozes',exact:true}).click();
  await page.getByRole('button',{name:'Criar vídeo',exact:true}).click();
  await page.getByText('Criando seu vídeo…',{exact:true}).waitFor();
  await db.query('UPDATE video_jobs SET next_poll_at=now()');
  await videoTick(db,c,{...remote,get:async () => ({id:'remote123',status:'succeeded',output:'https://replicate.delivery/video.mp4'})});
  await page.getByText('Vídeo pronto',{exact:true}).waitFor();
  await page.waitForFunction(() => {const player = document.querySelector('video'); return !!player && player.readyState>=1 && player.duration>=3;});
  await page.locator('video').evaluate(async node => { const player = node as HTMLVideoElement; player.muted=true; await player.play(); });
  await page.waitForFunction(() => (document.querySelector('video')?.currentTime || 0)>0.1);
  await page.locator('video').evaluate(node => (node as HTMLVideoElement).pause());
  const downloadPromise = page.waitForEvent('download'); await page.getByRole('link',{name:'Baixar vídeo'}).click();
  const download = await downloadPromise; assert.match(download.suggestedFilename(),/^video-.*\.mp4$/);
  assert.deepEqual(await readFile((await download.path())!),await readFile(video));
  await mkdir('test-results',{recursive:true});
  await page.evaluate(() => window.scrollTo(0,0));
  await page.screenshot({path:'test-results/create-video-desktop.png',fullPage:true});
  await page.setViewportSize({width:390,height:844});
  await page.evaluate(() => window.scrollTo(0,0));
  await page.waitForFunction(() => (document.querySelector('.sidebar')?.getBoundingClientRect().right || 0)<=0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth>window.innerWidth),false);
  await page.screenshot({path:'test-results/create-video-mobile.png',fullPage:true});
  await page.reload(); await page.getByRole('button',{name:'Abrir menu'}).click();
  await page.getByRole('button',{name:'Criar vídeo',exact:true}).click();
  await page.getByText('Vídeo pronto',{exact:true}).waitFor();
  assert.equal(creates,1); assert.deepEqual(errors,[]);
  console.log('PASS: desktop/mobile, two inputs, queue, navigation/reload recovery, real MP4 playback and download; one simulated paid creation.');
} finally {
  await browser.close(); await new Promise<void>(resolve => server.close(() => resolve())); await engine.close(); await rm(root,{recursive:true,force:true});
}
