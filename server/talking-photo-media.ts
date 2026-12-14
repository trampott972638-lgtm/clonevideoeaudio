import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {rm,rename} from 'node:fs/promises';
import {dataPath,probe} from './audio.js';
import {validateResult} from './video-media.js';
import type {Config} from './config.js';
import {AppError} from './errors.js';
const exec=promisify(execFile);
export const TALK_MODEL='kwaivgi/kling-v4.0';
export const LIPSYNC_MODEL='sync/lipsync-2';
export const talkingFiles=(id:string)=>({
  audio:`outputs/talking-${id}.mp3`,audioPart:`outputs/talking-${id}.mp3.part`,
  wav:`outputs/talking-${id}.wav`,base:`outputs/talking-${id}.base.mp4`,basePart:`outputs/talking-${id}.base.mp4.part`,
  sync:`outputs/talking-${id}.sync.mp4.part`,mux:`outputs/talking-${id}.mux.mp4.part`,
  output:`outputs/video-${id}.mp4`,
});
export function speechDuration(seconds:number) {
  if(!Number.isFinite(seconds)||seconds<0.3||seconds>30) throw new AppError(422,'A fala deve ter de 0,3 a 30 segundos. O áudio disponível foi preservado; encurte a fala antes de criar outro pedido.');
  return Math.max(3,Math.ceil(seconds));
}
export async function measureTalkingSpeech(c:Config,voice:string,id:string) {
  const output=dataPath(c,talkingFiles(id).wav);
  // Decode first: MP3 container duration includes encoder padding and can
  // otherwise reject a genuine 30-second recording after the paid conversion.
  const decode=()=>exec(c.FFMPEG_PATH,['-nostdin','-v','error','-protocol_whitelist','file,pipe','-i',voice,'-map','0:a:0','-vn','-ac','1','-ar','48000','-c:a','pcm_s16le','-t','31','-y',output],{timeout:120000,maxBuffer:1024*1024,windowsHide:true})
    .catch(()=>{throw new AppError(422,'Não foi possível ler a fala salva. Nenhuma nova conversão foi solicitada.');});
  await decode();
  const duration=await probe(c,output);
  if(duration<=30)return duration;
  // Keep the saved voice and every later stage on the same first 30 seconds.
  // Reuse the atomic audio checkpoint so recovery never requests another voice.
  const stage=dataPath(c,talkingFiles(id).audioPart);
  await exec(c.FFMPEG_PATH,['-nostdin','-v','error','-protocol_whitelist','file,pipe','-i',output,'-t','30','-c:a','libmp3lame','-b:a','192k','-f','mp3','-y',stage],{timeout:120000,maxBuffer:1024*1024,windowsHide:true});
  await probe(c,stage);
  await rename(stage,voice);
  await decode();
  const trimmed=await probe(c,output);speechDuration(trimmed);
  return trimmed;
}
export async function syncAudio(c:Config,voice:string,id:string,target:number,speechSeconds:number) {
  const duration=speechSeconds;speechDuration(duration);
  if(target+0.01<duration) throw new AppError(422,'O vídeo não comporta toda a fala. Nenhum áudio será cortado ou acelerado.');
  const output=dataPath(c,talkingFiles(id).wav);
  await exec(c.FFMPEG_PATH,['-nostdin','-v','error','-protocol_whitelist','file,pipe','-i',voice,'-map','0:a:0','-vn','-ac','1','-ar','48000','-c:a','pcm_s16le','-af','apad','-t',String(target),'-y',output],{timeout:120000,maxBuffer:1024*1024,windowsHide:true});
  return output;
}
export async function finishTalkingVideo(c:Config,input:string,voice:string,id:string,speech:number) {
  const duration=await validateResult(c,input);
  if(duration+0.05<speech) throw new AppError(422,'O vídeo retornado ficou mais curto que a fala. A fala não será cortada para forçar a sincronia.');
  const stage=dataPath(c,talkingFiles(id).mux);
  await exec(c.FFMPEG_PATH,['-nostdin','-v','error','-protocol_whitelist','file,pipe','-i',input,'-i',voice,'-map','0:v:0','-map','1:a:0','-c:v','copy','-c:a','aac','-b:a','192k','-af','apad','-t',String(duration),'-movflags','+faststart','-f','mp4','-y',stage],{timeout:120000,maxBuffer:1024*1024,windowsHide:true});
  await validateResult(c,stage,duration);
  await rename(stage,dataPath(c,talkingFiles(id).output));
  return duration;
}
export async function cleanupTalking(c:Config,job:any,all=false) {
  const files=talkingFiles(job.id);
  const paths=[job.image_path,job.input_path,files.audioPart,files.wav,files.basePart,files.sync,files.mux,...(all?[files.audio,files.base]:[])].filter(Boolean);
  await Promise.all(paths.map(file=>rm(dataPath(c,file),{force:true}).catch(()=>{})));
}
