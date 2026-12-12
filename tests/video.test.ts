import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Server } from 'node:http';
import { testDb } from './helpers.js';
import { parseConfig, type Config } from '../server/config.js';
import { prepareStorage, dataPath } from '../server/audio.js';
import { createApp } from '../server/app.js';
import { ElevenLabs } from '../server/elevenlabs.js';
import { newSession, cookieName, adminCookieName } from '../server/auth.js';
import { Kling, deliveryUrl, type VideoProvider } from '../server/kling.js';
import { videoTick, recoverVideoJobs, startVideoWorker } from '../server/video-worker.js';
import { validateVideo } from '../server/video-media.js';
import { AppError } from '../server/errors.js';
import { EventEmitter } from 'node:events';
import { migrate } from '../server/db.js';
import { UserDeletion } from '../server/user-deletion.js';
import { Zap } from '../server/zap.js';

let root: string, c: Config, base: string, server: Server, mp4: Buffer, png: Buffer;
let db: Awaited<ReturnType<typeof testDb>>['db'], engine: Awaited<ReturnType<typeof testDb>>['engine'];
const owner = randomUUID(), other = randomUUID();
let a: { token: string; csrf: string }, b: typeof a, admin: typeof a;
const audio = new ElevenLabs('fake-key', async () => { throw new Error('Video tests must not call audio APIs'); });
const exec = promisify(execFile);
before(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'vox-video-'));
  c = parseConfig({ NODE_ENV: 'test', DATABASE_URL: 'test', APP_ORIGIN: 'http://localhost', ADMIN_PASSWORD: 'test-admin', ELEVENLABS_API_KEY: 'fake-key', REPLICATE_API_TOKEN: 'fake-replicate', DATA_DIR: root });
  await prepareStorage(c);
  ({ db, engine } = await testDb());
  for (const [id, name] of [[owner,'videoa'],[other,'videob']]) await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)', [id,name,c.ADMIN_PASSWORD_HASH]);
  a = await newSession(db, { role: 'user', userId: owner });
  b = await newSession(db, { role: 'user', userId: other });
  admin = await newSession(db, { role: 'admin', adminVersion: c.ADMIN_SESSION_VERSION });
  await exec(c.FFMPEG_PATH, ['-v','error','-f','lavfi','-i','testsrc2=size=360x360:rate=16:duration=3','-f','lavfi','-i','sine=frequency=440:duration=3','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-shortest','-y',path.join(root,'fixture.mp4')]);
  await exec(c.FFMPEG_PATH, ['-v','error','-f','lavfi','-i','color=c=blue:s=360x360','-frames:v','1','-y',path.join(root,'fixture.png')]);
  mp4 = await readFile(path.join(root,'fixture.mp4')); png = await readFile(path.join(root,'fixture.png'));
  server = createApp(db,c,audio).listen(0,'127.0.0.1');
  await new Promise<void>(resolve => server.once('listening',resolve));
  base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
});
after(async () => {
  await new Promise<void>(resolve => server?.close(() => resolve()));
  await engine?.close();
  if (root) await rm(root,{ recursive:true,force:true });
});
function request(endpoint: string, options: RequestInit = {}, identity: typeof a | null = a, key?: string) {
  return fetch(base + '/api/videos' + endpoint, { ...options, headers: {
    origin:c.APP_ORIGIN, ...(identity ? {cookie:`${identity === admin ? adminCookieName : cookieName}=${identity.token}`,'x-csrf-token':identity.csrf} : {}),
    ...(key ? {'idempotency-key':key} : {}), ...options.headers,
  } });
}
function form(video = mp4, image = png) {
  const data = new FormData(); data.set('video',new Blob([new Uint8Array(video)],{type:'video/mp4'}),'test.mp4');
  data.set('image',new Blob([new Uint8Array(image)],{type:'image/png'}),'test.png'); return data;
}
async function enqueue() {
  const response = await request('',{method:'POST',body:form()},a,randomUUID());
  assert.equal(response.status,202,await response.clone().text()); return (await response.json()).id as string;
}
async function row(id: string) { return (await db.query('SELECT * FROM video_jobs WHERE id=$1',[id])).rows[0]; }
async function due() { await db.query('UPDATE video_jobs SET next_poll_at=now()'); }
async function clear() {
  const jobs = (await db.query('SELECT * FROM video_jobs')).rows;
  for (const job of jobs) for (const name of [job.video_path,job.image_path,job.output_path]) if (name) await rm(dataPath(c,name),{force:true});
  await db.query('DELETE FROM video_jobs');
}
function provider(overrides: Partial<VideoProvider> = {}): VideoProvider {
  return { upload:async () => 'https://api.replicate.com/v1/files/test',create:async () => ({id:'remote123',status:'starting'}),
    get:async () => ({id:'remote123',status:'succeeded',output:'https://replicate.delivery/test.mp4'}),
    download:async (_url,file) => { await writeFile(file,mp4); }, ...overrides };
}

test('video: real multipart validation, durable Kling workflow, authorization and recovery', async t => {
  await t.test('configuration is optional; only supported models and modes are accepted', () => {
    const env = {DATABASE_URL:'test',APP_ORIGIN:'http://localhost',ADMIN_PASSWORD:'7',ELEVENLABS_API_KEY:'test'};
    assert.equal(parseConfig(env).REPLICATE_API_TOKEN,undefined);
    assert.equal(parseConfig(env).KLING_MODE,'pro');
    assert.equal(parseConfig({...env,KLING_MODEL:'kwaivgi/kling-v2.6-motion-control',KLING_MODE:'std'}).KLING_MODE,'std');
    assert.throws(() => parseConfig({...env,KLING_MODEL:'arbitrary/model'}));
    assert.throws(() => parseConfig({...env,KLING_MODE:'invalid'}));
  });
  await t.test('migrations can be rerun without affecting existing audio data', async () => { await migrate(db); });
  await t.test('authentication, administrator separation and CSRF protect video uploads', async () => {
    assert.equal((await request('',{},null)).status,401);
    assert.equal((await request('',{},admin)).status,403);
    assert.equal((await request('',{method:'POST',body:form(),headers:{'x-csrf-token':'wrong'}},a,randomUUID())).status,403);
    assert.equal((await request('',{method:'POST',body:form()},a)).status,422);
  });
  await t.test('missing token disables only video; credentials never reach the browser', async () => {
    const token = c.REPLICATE_API_TOKEN; c.REPLICATE_API_TOKEN = undefined;
    assert.equal((await (await request('/config')).json()).enabled,false);
    assert.equal((await request('',{method:'POST',body:form()},a,randomUUID())).status,503);
    c.REPLICATE_API_TOKEN = token;
    assert.equal((await (await request('/config')).text()).includes('fake-replicate'),false);
  });
  await t.test('missing, spoofed, extra and too short media are rejected and cleaned', async () => {
    const data = form(); data.delete('image');
    assert.equal((await request('',{method:'POST',body:data},a,randomUUID())).status,422);
    assert.equal((await request('',{method:'POST',body:form(Buffer.from('not a video'))},a,randomUUID())).status,422);
    assert.equal((await request('',{method:'POST',body:form(mp4,Buffer.from('not an image'))},a,randomUUID())).status,422);
    const extra = form(); extra.set('third',new Blob(['oops']),'extra.txt');
    assert.equal((await request('',{method:'POST',body:extra},a,randomUUID())).status,413);
    await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i','color=s=360x360:d=1','-c:v','libx264','-y',path.join(root,'short.mp4')]);
    assert.equal((await request('',{method:'POST',body:form(await readFile(path.join(root,'short.mp4')))},a,randomUUID())).status,422);
    assert.deepEqual(await readdir(dataPath(c,'uploads')),[]);
  });
  let jobId = '';
  await t.test('duplicate uploads use one persistent job; different payload and second active job are refused', async () => {
    const key = randomUUID();
    const first = await request('',{method:'POST',body:form()},a,key); assert.equal(first.status,202);
    jobId = (await first.json()).id;
    const duplicate = await request('',{method:'POST',body:form()},a,key); assert.equal(duplicate.status,200);
    assert.equal((await duplicate.json()).id,jobId);
    assert.equal((await request('',{method:'POST',body:form(mp4,Buffer.concat([png,Buffer.from('different')]))},a,key)).status,409);
    assert.equal((await request('',{method:'POST',body:form()},a,randomUUID())).status,409);
    c.MAX_VIDEO_JOBS = 1;
    assert.equal((await request('',{method:'POST',body:form()},b,randomUUID())).status,429);
    c.MAX_VIDEO_JOBS = 10;
    assert.equal((await readdir(dataPath(c,'uploads'))).length,2);
    const original = await row(jobId); assert.equal(original.model,c.KLING_MODEL); assert.equal(original.mode,'pro');
    assert.equal((await request('/' + jobId + '/video')).status,409);
    assert.deepEqual(await (await request('',{},b)).json(),[]);
    assert.equal((await request('/' + jobId + '/video',{},b)).status,404);
  });
  await t.test('official HTTP contract uploads files, creates exactly once, retains sound and saves playable MP4', async () => {
    let creates = 0, uploads = 0;
    const oldMode = c.KLING_MODE; c.KLING_MODE = 'std'; // queued work keeps its snapshot
    const remote = new Kling('fake-replicate',async (url,init) => {
      const address = new URL(String(url));
      if (address.hostname === 'replicate.delivery') { assert.equal(init?.headers,undefined); return new Response(new Uint8Array(mp4)); }
      assert.equal((init?.headers as Record<string,string>).Authorization,'Bearer fake-replicate');
      if (address.pathname === '/v1/files') {
        uploads++; assert.ok(init?.body instanceof FormData); assert.ok(init.body.get('content') instanceof Blob);
        return Response.json({urls:{get:'https://api.replicate.com/v1/files/' + uploads}});
      }
      if (init?.method === 'POST') {
        creates++; assert.equal(address.pathname,'/v1/models/kwaivgi/kling-v3-motion-control/predictions');
        const body = JSON.parse(init.body as string).input;
        assert.equal(body.mode,'pro'); assert.equal(body.keep_original_sound,true); assert.equal(body.character_orientation,'video');
        assert.equal(body.image,'https://api.replicate.com/v1/files/1');
        return Response.json({id:'remote123',status:'starting'});
      }
      return Response.json({id:'remote123',status:'succeeded',output:'https://replicate.delivery/result.mp4'});
    });
    await videoTick(db,c,remote); c.KLING_MODE = oldMode;
    assert.equal(creates,1); assert.equal(uploads,2);
    assert.equal((await row(jobId)).status,'completed');
    const result = await request('/' + jobId + '/video'); assert.equal(result.status,200);
    assert.match(result.headers.get('content-type')!,/video\/mp4/);
    assert.deepEqual(Buffer.from(await result.arrayBuffer()),mp4);
    const range = await request('/' + jobId + '/video',{headers:{range:'bytes=0-99'}}); assert.equal(range.status,206); assert.equal((await range.arrayBuffer()).byteLength,100);
    const download = await request('/' + jobId + '/video?download=1'); assert.match(download.headers.get('content-disposition')!,/attachment.*\.mp4/); await download.arrayBuffer();
    assert.equal((await request('/' + jobId + '/video',{},b)).status,404);
    assert.deepEqual(await readdir(dataPath(c,'uploads')),[]);
    await videoTick(db,c,remote); assert.equal(creates,1);
    await clear();
  });
  await t.test('saved library includes every completed video with stable pagination, owner isolation and no API key requirement',async () => {
    const ids:string[]=[];
    const insert=async (who:string,status='completed',output:string|null='outputs/library.mp4',finished:Date|null=new Date()) => {
      const id=randomUUID();
      await db.query(`INSERT INTO video_jobs(id,owner_id,request_key,fingerprint,status,model,mode,orientation,prompt,video_path,image_path,duration_seconds,output_path,finished_at)
        VALUES($1,$2,$3,'library',$4,$5,'pro','video','','uploads/unused-video','uploads/unused-image',3,$6,$7)`,
        [id,who,randomUUID(),status,c.KLING_MODEL,output,finished]);
      return id;
    };
    for(let i=0;i<30;i++) ids.push(await insert(owner,'completed','outputs/library.mp4',new Date(1700000000000+Math.floor(i/3)*1000)));
    const foreign=await insert(other);
    await insert(owner,'processing',null);await insert(owner,'failed',null);await insert(owner,'completed',null);
    const token=c.REPLICATE_API_TOKEN;c.REPLICATE_API_TOKEN=undefined;
    try {
      const one=await (await request('/library')).json();assert.equal(one.videos.length,12);assert.equal(one.hasMore,true);
      const two=await (await request('/library?before='+one.nextCursor)).json();assert.equal(two.videos.length,12);
      const three=await (await request('/library?before='+two.nextCursor)).json();assert.equal(three.videos.length,6);assert.equal(three.nextCursor,null);assert.equal(three.hasMore,false);
      const all=[...one.videos,...two.videos,...three.videos].map((item:{id:string}) => item.id);
      assert.equal(new Set(all).size,30);assert.deepEqual(new Set(all),new Set(ids));
      assert.equal((await request('/library?before='+foreign)).status,404);
      assert.equal((await request('/library?before=invalid')).status,422);
      assert.equal((await (await request('/library',{},b)).json()).videos.length,1);
      const newlyReady=await insert(owner);
      assert.equal((await (await request('/library')).json()).videos[0].id,newlyReady);
      assert.equal((await (await request('/library?before='+one.nextCursor)).json()).videos[0].id,two.videos[0].id,'newly finished jobs do not duplicate/skip older pages');
      assert.equal((await request('/'+one.nextCursor,{method:'DELETE'})).status,204);
      const afterDelete=await request('/library?before='+one.nextCursor);
      assert.equal(afterDelete.status,200,'a deleted pagination anchor still allows loading older videos');
      assert.deepEqual((await afterDelete.json()).videos.map((v:{id:string}) => v.id),two.videos.map((v:{id:string}) => v.id));
    } finally {c.REPLICATE_API_TOKEN=token;await clear();}
  });
  await t.test('delete completed videos: ownership, CSRF, physical cleanup, hidden history and retained paid request key',async () => {
    const id=await enqueue();await videoTick(db,c,provider());const saved=await row(id);
    assert.equal(saved.status,'completed');assert.ok((await readFile(dataPath(c,saved.output_path))).length);
    assert.equal((await request('/'+id,{method:'DELETE'},b)).status,404);
    assert.equal((await request('/'+id,{method:'DELETE'},admin)).status,403);
    assert.equal((await request('/'+id,{method:'DELETE',headers:{'x-csrf-token':'wrong'}})).status,403);
    assert.equal((await row(id)).deleted_at,null);
    const pending=await enqueue();
    assert.equal((await request('/'+pending,{method:'DELETE'})).status,409);
    assert.equal((await row(pending)).status,'pending');
    assert.equal((await request('/'+id,{method:'DELETE'})).status,204);
    assert.ok((await row(id)).deleted_at);assert.equal((await row(id)).output_path,null);
    await assert.rejects(readFile(dataPath(c,saved.output_path)),{code:'ENOENT'});
    assert.equal((await request('/'+id+'/video')).status,404);
    assert.equal((await (await request('')).json()).some((job:{id:string}) => job.id===id),false);
    assert.equal((await (await request('/library')).json()).videos.some((job:{id:string}) => job.id===id),false);
    assert.equal((await request('/'+id,{method:'DELETE'})).status,204,'deletion retries are harmless');
    const oldUpload=await request('',{method:'POST',body:form()},a,saved.request_key);
    assert.equal(oldUpload.status,200);assert.equal((await oldUpload.json()).id,id,'retrying an old request cannot recreate a deleted paid video');
    assert.ok((await row(id)).deleted_at);
    await clear();
  });
  await t.test('restarts resume known predictions and downloads without another paid creation', async () => {
    const id = await enqueue(); let creates = 0;
    const remote = provider({create:async () => { creates++; return {id:'remote123',status:'starting'}; },get:async () => ({id:'remote123',status:'processing'})});
    await videoTick(db,c,remote); assert.equal((await row(id)).status,'processing');
    await recoverVideoJobs(db); await due();
    await videoTick(db,c,provider({create:async () => { throw new Error('Must not recreate'); },download:async () => { throw new AppError(503,'download interrupted'); }}));
    assert.equal((await row(id)).status,'downloading');
    await recoverVideoJobs(db); await due(); await videoTick(db,c,provider());
    assert.equal((await row(id)).status,'completed'); assert.equal(creates,1); await clear();
  });
  await t.test('ambiguous paid submission is not retried, including after restart', async () => {
    const id = await enqueue(); let creates = 0;
    const remote = provider({create:async () => { creates++; throw new AppError(503,'Sem confirmação',true); }});
    await videoTick(db,c,remote); assert.equal((await row(id)).status,'uncertain');
    await recoverVideoJobs(db); await due(); await videoTick(db,c,remote); assert.equal(creates,1); await clear();
  });
  await t.test('crash during preparation can retry; crash during submission cannot', async () => {
    const id = await enqueue();
    await db.query("UPDATE video_jobs SET status='preparing' WHERE id=$1",[id]); await recoverVideoJobs(db); assert.equal((await row(id)).status,'pending');
    await db.query("UPDATE video_jobs SET status='submitting' WHERE id=$1",[id]); await recoverVideoJobs(db); assert.equal((await row(id)).status,'uncertain'); await clear();
  });
  await t.test('insufficient credit, invalid token and provider failure are understandable and never charge twice', async () => {
    for (const status of [401,402,429]) {
      const id = await enqueue();
      await videoTick(db,c,provider({create:async () => { throw new AppError(status,'Mensagem de cobrança segura'); }}));
      assert.equal((await row(id)).status,'failed'); await clear();
    }
    const id = await enqueue();let creates=0;
    const failed=provider({create:async()=>{creates++;return {id:'remote123',status:'starting'};},get:async () => ({id:'remote123',status:'failed',error:`Kling backend unavailable; token=${c.REPLICATE_API_TOKEN}`})});
    await videoTick(db,c,failed);
    const saved=await row(id);assert.equal(saved.status,'failed');assert.match(saved.error,/Kling backend unavailable/);
    assert.equal(saved.error.includes(c.REPLICATE_API_TOKEN),false);assert.match(saved.error,/ID na Replicate: remote123/);assert.match(saved.error,/kwaivgi\/kling-v3-motion-control/);
    const visible=(await (await request('')).json()).find((job:any)=>job.id===id);assert.equal(visible.error,saved.error);
    await recoverVideoJobs(db,c);await due();await videoTick(db,c,failed);assert.equal(creates,1);await clear();
  });
  await t.test('untrusted output and redirects cannot reach local network or leak API token', async () => {
    assert.throws(() => deliveryUrl('http://127.0.0.1/secret'));
    assert.throws(() => deliveryUrl('https://replicate.delivery.evil.test/a'));
    assert.throws(() => deliveryUrl('https://user:pass@replicate.delivery/a'));
    let count = 0;
    const remote = new Kling('secret',async () => { count++; return new Response(null,{status:302,headers:{location:'http://127.0.0.1/private'}}); });
    await assert.rejects(remote.download('https://replicate.delivery/a',path.join(root,'blocked.part'))); assert.equal(count,1);
    const expired=new Kling('secret',async () => new Response(null,{status:410}));
    await assert.rejects(expired.download('https://replicate.delivery/expired',path.join(root,'expired.part')),error => error instanceof AppError && error.status===422 && /não está mais disponível/.test(error.message));
  });
  await t.test('diagnosing an existing failure is owner-only, CSRF protected and reads one existing prediction without generation',async()=>{
    const id=await enqueue();await db.query("UPDATE video_jobs SET status='failed',remote_id='old-failed-id',error='Erro antigo sem motivo' WHERE id=$1",[id]);
    const originalFetch=globalThis.fetch;let reads=0,unauthorized=false;
    globalThis.fetch=async(input,init)=>{
      const url=new URL(input instanceof Request?input.url:String(input));
      if(url.hostname!=='api.replicate.com') return originalFetch(input,init);
      reads++;assert.equal(init?.method||'GET','GET');assert.equal(url.pathname,'/v1/predictions/old-failed-id');
      if(unauthorized) return Response.json({detail:'Invalid token'},{status:401});
      return Response.json({id:'old-failed-id',status:'failed',error:`Kling internal server error; ${c.REPLICATE_API_TOKEN}`});
    };
    try {
      assert.equal((await request('/'+id+'/diagnostic',{method:'POST'},b)).status,404);
      assert.equal((await request('/'+id+'/diagnostic',{method:'POST',headers:{'x-csrf-token':'wrong'}})).status,403);assert.equal(reads,0);
      const response=await request('/'+id+'/diagnostic',{method:'POST'});assert.equal(response.status,200,await response.clone().text());
      const detail=(await response.json()).error;assert.match(detail,/Kling internal server error/);assert.doesNotMatch(detail,/fake-replicate/);assert.match(detail,/old-failed-id/);
      assert.equal((await row(id)).error,detail);assert.equal((await row(id)).status,'failed');assert.equal(reads,1);
      assert.equal(Number((await db.query('SELECT count(*) AS n FROM video_jobs')).rows[0].n),1);
      unauthorized=true;assert.equal((await request('/'+id+'/diagnostic',{method:'POST'})).status,502);assert.equal((await request('')).status,200,'provider credentials must not log the user out');
      assert.equal((await row(id)).error,detail);
    } finally {globalThis.fetch=originalFetch;await clear();}
  });
  await t.test('HTTP provider errors redact credentials; lost paid response is explicitly uncertain', async () => {
    const input = {model:c.KLING_MODEL,mode:'pro',orientation:'video',prompt:'',image:'https://example.com/image.png',video:'https://example.com/video.mp4'};
    for (const status of [401,402,429,500]) {
      const remote = new Kling('secret',async () => Response.json({detail:'secret response'},{status}));
      await assert.rejects(remote.create(input),error => {
        assert.ok(error instanceof AppError); assert.equal(error.message.includes('secret'),false);
        assert.equal(error.uncertain,status===500); return true;
      });
    }
    const remote = new Kling('secret',async () => {throw new TypeError('network failure');});
    await assert.rejects(remote.create(input),error => error instanceof AppError && error.uncertain);
  });
  await t.test('switching to Kling 2.6 Standard affects new jobs only', async () => {
    const previous = c.KLING_MODEL; c.KLING_MODEL = 'kwaivgi/kling-v2.6-motion-control'; c.KLING_MODE = 'std';
    const id = await enqueue(); c.KLING_MODEL = previous; c.KLING_MODE = 'pro';
    await videoTick(db,c,provider({create:async input => {
      assert.equal(input.model,'kwaivgi/kling-v2.6-motion-control'); assert.equal(input.mode,'std');
      return {id:'remote123',status:'starting'};
    }}));
    assert.equal((await row(id)).status,'completed'); await clear();
  });
  await t.test('orientation image enforces 10s instead of silently trimming', async () => {
    await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i','color=s=360x360:r=16:d=11','-c:v','libx264','-y',path.join(root,'long.mp4')]);
    await assert.rejects(validateVideo(c,path.join(root,'long.mp4'),'image'),/3 a 10/);
    assert.ok(await validateVideo(c,path.join(root,'long.mp4'),'video') > 10);
  });
  await t.test('background worker owns a database lock, uses that connection for state changes and shuts down cleanly', async () => {
    const id = await enqueue(); let released = false;
    const connection = Object.assign(new EventEmitter(), { query: db.query.bind(db), release() { released=true; } });
    const guardedDb = { query: async () => { throw new Error('Worker must not switch to an unlocked pool connection'); }, connect: async () => connection } as unknown as typeof db;
    const worker = startVideoWorker(guardedDb,c,provider());
    try {
      const deadline = Date.now()+10000;
      while ((await row(id)).status !== 'completed' && Date.now()<deadline) await new Promise(resolve => setTimeout(resolve,25));
      assert.equal((await row(id)).status,'completed');
    } finally { worker.stop(); await worker.done; }
    assert.equal(released,true); await clear();
    const token = c.REPLICATE_API_TOKEN; c.REPLICATE_API_TOKEN = undefined;
    await startVideoWorker(guardedDb,c).done; c.REPLICATE_API_TOKEN=token;
  });
  await t.test('account deletion waits for remote work, then removes all video files and rows', async () => {
    const disposable = randomUUID();
    await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)',[disposable,'removevideo',c.ADMIN_PASSWORD_HASH]);
    const id = await enqueue(); await db.query('UPDATE video_jobs SET owner_id=$2 WHERE id=$1',[id,disposable]);
    await videoTick(db,c,provider({get:async () => ({id:'remote123',status:'processing'})}));
    const deletion = new UserDeletion(db,c,audio,new Zap(db,c,audio));
    await assert.rejects(deletion.remove(disposable),/geração do vídeo/);
    await due(); await videoTick(db,c,provider()); assert.equal((await row(id)).status,'completed');
    const file = (await row(id)).output_path; await deletion.remove(disposable);
    assert.equal((await db.query('SELECT id FROM video_jobs WHERE id=$1',[id])).rows.length,0);
    await assert.rejects(readFile(dataPath(c,file))); await clear();
  });
});
