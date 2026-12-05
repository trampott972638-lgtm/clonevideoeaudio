import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { rename, rm, stat } from 'node:fs/promises';
import type { Config } from './config.js';
import { dataPath, probe } from './audio.js';
import { AppError } from './errors.js';
import { prepareVoiceInput } from './voice-input.js';
import { validateResult, videoHasAudio } from './video-media.js';
const exec = promisify(execFile);
export const videoVoiceFiles = (id: string) => [
  `outputs/video-${id}.input.flac`, `outputs/video-${id}.voice.mp3.part`,
  `outputs/video-${id}.voice.mp3`, `outputs/video-${id}.mux.mp4.part`,
  `outputs/video-${id}.input.ogg`, // cleanup of inputs from earlier deployments
];

export async function extractVideoVoice(c: Config, video: string, id: string, duration: number) {
  const relative = videoVoiceFiles(id)[0], output = dataPath(c, relative);
  // Same lossless FLAC/48k preparation as Zap recordings. Timestamp repair inserts
  // leading silence when needed; no tempo, pitch, loudness or speech filters.
  await prepareVoiceInput(c,video,output,{duration,timeline:true});
  return output;
}

export async function validateConvertedVoice(c: Config, file: string, duration: number) {
  const seconds = await probe(c,file);
  if (Math.abs(seconds-duration)>Math.max(0.3,duration*0.01))
    throw new AppError(422,'A conversão alterou a duração do áudio. O vídeo não será finalizado para evitar fala cortada ou fora de sincronia.',true);
  return seconds;
}

export async function recoverConvertedVoice(c: Config, id: string, duration: number) {
  const relative = videoVoiceFiles(id)[2];
  try { if ((await stat(dataPath(c,relative))).size>0) { await validateConvertedVoice(c,dataPath(c,relative),duration); return relative; } }
  catch { /* Only a validated and atomically committed MP3 can be reused. */ }
  return null;
}

export async function muxVideoVoice(c: Config, video: string, voice: string, id: string, expectedDuration?: number) {
  const stage = dataPath(c,videoVoiceFiles(id)[3]);
  const duration = await validateResult(c,video,expectedDuration);
  try { await validateConvertedVoice(c,voice,duration); }
  catch { throw new AppError(422,'O vídeo gerado e a voz convertida têm durações diferentes. Nenhuma fala será acelerada ou cortada para forçar a sincronia.',true); }
  // Copy video packets unchanged; replace ALL original audio tracks. Padding
  // only fills encoder tail silence; it never stretches or compresses speech.
  await exec(c.FFMPEG_PATH,['-nostdin','-v','error','-protocol_whitelist','file,pipe','-i',video,'-i',voice,
    '-map','0:v:0','-map','1:a:0','-map_metadata','0','-c:v','copy','-c:a','aac','-b:a','192k',
    '-af','apad','-t',String(duration),'-movflags','+faststart','-f','mp4','-y',stage],
    {timeout:120000,maxBuffer:1024*1024,windowsHide:true}).catch(() => { throw new AppError(503,'Não foi possível juntar a voz ao vídeo. O áudio convertido foi preservado para tentar novamente.'); });
  await rename(stage,video);
  await validateResult(c,video,expectedDuration ?? duration);
}

export async function cleanupVideoVoice(c: Config, id: string) {
  await Promise.all(videoVoiceFiles(id).map(relative => rm(dataPath(c,relative),{force:true}).catch(() => {})));
}

export async function muxOriginalVideoAudio(c:Config,video:string,source:string,id:string,expectedDuration:number) {
  const duration=await validateResult(c,video,expectedDuration);
  const hasAudio=await videoHasAudio(c,source);
  const stage=dataPath(c,videoVoiceFiles(id)[3]);
  await exec(c.FFMPEG_PATH,['-nostdin','-v','error','-protocol_whitelist','file,pipe','-i',video,
    ...(hasAudio?['-i',source]:[]),'-map','0:v:0',...(hasAudio?['-map','1:a:0','-c:a','aac','-b:a','192k','-af','apad']:['-an']),
    '-c:v','copy','-t',String(duration),'-movflags','+faststart','-f','mp4','-y',stage],
    {timeout:120000,maxBuffer:1024*1024,windowsHide:true});
  await validateResult(c,stage,expectedDuration);
  await rename(stage,video);
}
