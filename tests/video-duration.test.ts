import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { testDb } from './helpers.js';
import { parseConfig } from '../server/config.js';
import { prepareStorage, dataPath } from '../server/audio.js';
import { validateResult, validateVideo } from '../server/video-media.js';
import { muxVideoVoice } from '../server/video-voice.js';
import { recoverVideoJobs, videoTick } from '../server/video-worker.js';
import type { VideoProvider } from '../server/kling.js';

test('video duration: deliver the paid output with an honest duration warning, never generate again',async t => {
  const root=await mkdtemp(path.join(tmpdir(),'vox-video-duration-'));
  const c=parseConfig({DATABASE_URL:'test',APP_ORIGIN:'http://localhost',ADMIN_PASSWORD:'test',ELEVENLABS_API_KEY:'fake',REPLICATE_API_TOKEN:'fake',DATA_DIR:root});
  const {db,engine}=await testDb();await prepareStorage(c);
  const exec=promisify(execFile),original=path.join(root,'original.mp4'),short=path.join(root,'short.mp4'),masked=path.join(root,'masked.mp4'),long=path.join(root,'long.mp4'),voice=path.join(root,'voice.mp3'),image=path.join(root,'image.png');
  await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i','testsrc2=size=360x360:rate=25:duration=16','-f','lavfi','-i','sine=frequency=440:duration=16','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-c:a','aac','-shortest','-y',original]);
  await exec(c.FFMPEG_PATH,['-v','error','-i',original,'-t','13','-an','-c:v','copy','-y',short]);
  await exec(c.FFMPEG_PATH,['-v','error','-i',short,'-i',original,'-map','0:v:0','-map','1:a:0','-c','copy','-y',masked]);
  await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i','color=c=blue:s=360x360:r=25:d=17','-c:v','libx264','-preset','ultrafast','-y',long]);
  await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i','sine=frequency=880:duration=16','-c:a','libmp3lame','-y',voice]);
  await exec(c.FFMPEG_PATH,['-v','error','-i',original,'-frames:v','1','-y',image]);
  const owner=randomUUID();
  await db.query('INSERT INTO users(id,username,name,password_hash) VALUES($1,$2,$2,$3)',[owner,'duration-test',c.ADMIN_PASSWORD_HASH]);
  const duration=await validateVideo(c,original);assert.equal(duration,16);
  const makeJob=async (replaceVoice=false) => {
    const id=randomUUID(),videoPath=`uploads/${id}.mp4`,imagePath=`uploads/${id}.png`,voicePath=`outputs/${id}.mp3`;
    await writeFile(dataPath(c,videoPath),await readFile(original));await writeFile(dataPath(c,imagePath),await readFile(image));
    if (replaceVoice) await writeFile(dataPath(c,voicePath),await readFile(voice));
    await db.query(`INSERT INTO video_jobs(id,owner_id,request_key,fingerprint,model,mode,orientation,prompt,video_path,image_path,duration_seconds,replace_voice,voice_status,voice_path)
      VALUES($1,$2,$3,'test',$4,'pro','video','test',$5,$6,$7,$8,$9,$10)`,[id,owner,randomUUID(),c.KLING_MODEL,videoPath,imagePath,duration,replaceVoice,replaceVoice?'ready':'off',replaceVoice?voicePath:null]);
    return id;
  };
  const row=async (id:string) => (await db.query('SELECT * FROM video_jobs WHERE id=$1',[id])).rows[0];
  try {
    await t.test('picture duration wins over longer audio/container metadata',async () => {
      const {stdout}=await exec(c.FFPROBE_PATH,['-v','error','-show_entries','format=duration','-of','json',masked]);
      assert.ok(Number(JSON.parse(stdout).format.duration)>=16);
      await assert.rejects(validateResult(c,masked,16),/13,00 s.*16,00 s/);
      assert.equal(await validateVideo(c,masked),13);
      await assert.rejects(validateResult(c,long,16),/17,00 s.*16,00 s/);
      assert.equal(await validateResult(c,original,16),16);
    });
    await t.test('short outputs are saved with a warning, with or without voice conversion, never paid twice',async () => {
      for (const replaceVoice of [false,true]) {
        const id=await makeJob(replaceVoice);let creates=0,downloads=0;
        const provider:VideoProvider={upload:async () => 'https://api.replicate.com/v1/files/test',create:async () => {creates++;return {id:'remote-'+id,status:'starting'};},get:async () => ({id:'remote-'+id,status:'succeeded',output:'https://replicate.delivery/short.mp4'}),download:async (_url,file) => {downloads++;await writeFile(file,await readFile(masked));}};
        await videoTick(db,c,provider);
        const job=await row(id);assert.equal(job.status,'completed');assert.ok(job.output_path);assert.equal(job.error,null);assert.match(job.warning,/13,00 s.*16,00 s/);
        assert.equal(job.output_duration_seconds,13);
        assert.deepEqual(await readFile(dataPath(c,job.output_path)),await readFile(masked),'deliver the actual provider result without retiming, cropping or a guessed voice offset');
        if (replaceVoice) {assert.equal(job.voice_status,'skipped');assert.match(job.warning,/troca de voz não foi aplicada/);}
        await recoverVideoJobs(db,c);await videoTick(db,c,provider);
        assert.equal(creates,1);assert.equal(downloads,1);
      }
    });
    await t.test('restart recovers only the previously paid duration rejection, even after original inputs/voice were cleaned',async () => {
      const id=await makeJob(true),old=await row(id);
      for (const file of [old.video_path,old.image_path,old.voice_path]) await rm(dataPath(c,file),{force:true});
      await db.query("UPDATE video_jobs SET status='failed',remote_id='already-paid',remote_output='https://replicate.delivery/already-paid.mp4',error='O Kling retornou 13,00 s, mas o vídeo original tem 16,00 s.' WHERE id=$1",[id]);
      await recoverVideoJobs(db,c);assert.equal((await row(id)).status,'downloading');
      let creates=0,downloads=0;
      const provider:VideoProvider={upload:async () => {throw new Error('Must not re-upload');},create:async () => {creates++;throw new Error('Must not create another paid prediction');},get:async () => {throw new Error('Existing output URL must be reused');},download:async (_url,file) => {downloads++;await writeFile(file,await readFile(short));}};
      await videoTick(db,c,provider);
      const saved=await row(id);assert.equal(saved.status,'completed');assert.match(saved.warning,/13,00 s.*16,00 s/);assert.equal(saved.voice_status,'skipped');
      assert.deepEqual(await readFile(dataPath(c,saved.output_path)),await readFile(short));assert.equal(creates,0);assert.equal(downloads,1);
      await recoverVideoJobs(db,c);await videoTick(db,c,provider);assert.equal(downloads,1);
    });
    await t.test('full 16-second results are unchanged; adding a voice preserves every video frame',async () => {
      for (const replaceVoice of [false,true]) {
        const id=await makeJob(replaceVoice);
        const provider:VideoProvider={upload:async () => 'https://api.replicate.com/v1/files/test',create:async () => ({id:'remote-'+id,status:'starting'}),get:async () => ({id:'remote-'+id,status:'succeeded',output:'https://replicate.delivery/full.mp4'}),download:async (_url,file) => writeFile(file,await readFile(original))};
        await videoTick(db,c,provider);
        const job=await row(id);assert.equal(job.status,'completed',job.error);const file=dataPath(c,job.output_path);
        assert.equal(job.warning,null);
        assert.equal(await validateResult(c,file,16),16);
        if (!replaceVoice) assert.deepEqual(await readFile(file),await readFile(original));
        else {
          const frames=async (input:string) => (await exec(c.FFMPEG_PATH,['-v','error','-i',input,'-map','0:v:0','-an','-c:v','copy','-f','hash','-hash','sha256','-'])).stdout;
          assert.equal(await frames(file),await frames(original));
        }
      }
    });
    await t.test('mux rejects a short picture track even when a full-length audio track masks it',async () => {
      await assert.rejects(muxVideoVoice(c,masked,voice,randomUUID(),16),/13,00 s.*16,00 s/);
    });
  } finally {await engine.close();await rm(root,{recursive:true,force:true});}
});
