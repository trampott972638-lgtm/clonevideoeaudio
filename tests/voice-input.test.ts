import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseConfig } from '../server/config.js';
import { prepareVoiceInput, voiceInputFile } from '../server/voice-input.js';
import { probe } from '../server/audio.js';
import { ElevenLabs } from '../server/elevenlabs.js';
import { recordingWav } from '../src/recording-dsp.js';
const exec=promisify(execFile);

test('Voice Changer input retains every PCM sample, consonant-like transients and pauses without lossy recompression',async () => {
  const root=await mkdtemp(path.join(tmpdir(),'sts-lossless-'));
  const c=parseConfig({DATABASE_URL:'test',APP_ORIGIN:'http://localhost',ADMIN_PASSWORD:'test',ELEVENLABS_API_KEY:'fake',DATA_DIR:root});
  const source=path.join(root,'original.wav'),prepared=path.join(root,'prepared.flac');
  const rate=48000,samples=Float32Array.from({length:rate*2},(_,i) => {
    const t=i/rate;
    if(t>=0.45 && t<0.8 || t>1.65) return 0;
    return 0.13*Math.sin(2*Math.PI*220*t)+0.035*Math.sin(2*Math.PI*4300*t)+0.018*Math.sin(2*Math.PI*9000*t);
  });
  samples[rate]=0.61;samples[rate+1]=-0.58;
  const wav=Buffer.from(recordingWav(samples,rate));await writeFile(source,wav);
  try {
    await prepareVoiceInput(c,source,prepared);
    const bytes=await readFile(prepared);
    assert.equal(bytes.subarray(0,4).toString(),'fLaC');assert.deepEqual(voiceInputFile(bytes),{type:'audio/flac',name:'gravacao.flac'});
    const {stdout}=await exec(c.FFMPEG_PATH,['-v','error','-i',prepared,'-ac','1','-ar','48000','-f','s16le','pipe:1'],{encoding:'buffer',maxBuffer:1024*1024});
    assert.deepEqual(stdout,wav.subarray(44),'no clipping, gain, filtering, deleted silence, repeated samples or lost transients');
    assert.ok(Math.abs(await probe(c,prepared)-2)<0.001);
    assert.deepEqual(voiceInputFile(wav),{type:'audio/wav',name:'gravacao.wav'});
    assert.deepEqual(voiceInputFile(Buffer.from('OggSlegacy')),{type:'audio/ogg',name:'gravacao.ogg'});
    let calls=0;
    const provider=new ElevenLabs('secret-never-logged',async (url,init) => {
      calls++;assert.match(String(url),/\/v1\/voice-changer\/selected-voice\?output_format=mp3_44100_128$/);
      assert.ok(init?.body instanceof FormData);const audio=init.body.get('audio') as File;
      assert.equal(audio.name,'gravacao.flac');assert.equal(audio.type,'audio/flac');assert.deepEqual(Buffer.from(await audio.arrayBuffer()),bytes);
      assert.equal(init.body.get('model_id'),'eleven_multilingual_sts_v2');
      assert.equal(JSON.parse(String(init.body.get('voice_settings'))).speed,1);
      assert.equal(init.body.has('text'),false);assert.equal(init.body.get('remove_background_noise'),'false');
      return new Response('provider-original-response',{headers:{'content-type':'audio/mpeg','request-id':'test-request-123'}});
    });
    const output=path.join(root,'converted.mp3');await provider.convertVoice('selected-voice',prepared,output);
    assert.equal((await readFile(output)).toString(),'provider-original-response');assert.equal(calls,1);
  } finally {await rm(root,{recursive:true,force:true});}
});

test('video extraction retains delayed speech and pads only silence up to the video duration',async () => {
  const root=await mkdtemp(path.join(tmpdir(),'sts-timeline-'));
  const c=parseConfig({DATABASE_URL:'test',APP_ORIGIN:'http://localhost',ADMIN_PASSWORD:'test',ELEVENLABS_API_KEY:'fake',DATA_DIR:root});
  const source=path.join(root,'video.mp4'),output=path.join(root,'input.flac');
  try {
    await exec(c.FFMPEG_PATH,['-v','error','-f','lavfi','-i','color=s=360x360:d=2:r=16','-itsoffset','0.5','-f','lavfi','-i','sine=frequency=440:sample_rate=48000:duration=1',
      '-map','0:v:0','-map','1:a:0','-c:v','libx264','-c:a','aac','-t','2','-y',source]);
    await prepareVoiceInput(c,source,output,{duration:2,timeline:true});
    const {stdout}=await exec(c.FFMPEG_PATH,['-v','error','-i',output,'-f','s16le','pipe:1'],{encoding:'buffer',maxBuffer:1024*1024});
    assert.equal(stdout.length,48000*2*2);
    const rms=(start:number,end:number) => {let sum=0;for(let i=Math.floor(start*48000);i<end*48000;i++) sum+=(stdout.readInt16LE(i*2)/32768)**2;return Math.sqrt(sum/((end-start)*48000));};
    assert.ok(rms(0,0.3)<0.001);assert.ok(rms(0.7,1.2)>0.06);assert.ok(rms(1.7,2)<0.001);
  } finally {await rm(root,{recursive:true,force:true});}
});
