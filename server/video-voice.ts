import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { rename, rm, stat } from 'node:fs/promises';
import type { Config } from './config.js';
import { dataPath, probe } from './audio.js';
import { AppError } from './errors.js';
const exec = promisify(execFile);
export const videoVoiceFiles = (id: string) => [
  `outputs/video-${id}.input.ogg`, `outputs/video-${id}.voice.mp3.part`,
  `outputs/video-${id}.voice.mp3`, `outputs/video-${id}.mux.mp4.part`,
];

export async function extractVideoVoice(c: Config, video: string, id: string, duration: number) {
  const relative = videoVoiceFiles(id)[0], output = dataPath(c, relative);
  // Same mono Opus/48k preparation as Zap recordings. Timestamp repair inserts
  // leading silence when needed; no tempo, pitch, loudness or speech filters.
  await exec(c.FFMPEG_PATH, ['-nostdin','-v','error','-protocol_whitelist','file,pipe','-copyts','-start_at_zero','-i',video,
    '-map','0:a:0','-vn','-af','aresample=async=1:first_pts=0,apad','-t',String(duration),'-ac','1','-ar','48000','-c:a','libopus','-b:a','64k','-application','voip','-f','ogg','-y',output],
    {timeout:120000,maxBuffer:1024*1024,windowsHide:true}).catch(() => { throw new AppError(422,'Não foi possível extrair o áudio do vídeo.'); });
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

export async function muxVideoVoice(c: Config, video: string, voice: string, id: string) {
  const stage = dataPath(c,videoVoiceFiles(id)[3]);
  const {stdout} = await exec(c.FFPROBE_PATH,['-v','error','-protocol_whitelist','file,pipe','-show_entries','format=duration','-of','json',video],{timeout:20000,maxBuffer:1024*1024,windowsHide:true});
  const duration = Number(JSON.parse(stdout).format?.duration);
  if (!Number.isFinite(duration) || duration<=0 || duration>35) throw new AppError(502,'Duração do vídeo final inválida.');
  try { await validateConvertedVoice(c,voice,duration); }
  catch { throw new AppError(422,'O vídeo gerado e a voz convertida têm durações diferentes. Nenhuma fala será acelerada ou cortada para forçar a sincronia.',true); }
  // Copy video packets unchanged; replace ALL original audio tracks. Padding
  // only fills encoder tail silence; it never stretches or compresses speech.
  await exec(c.FFMPEG_PATH,['-nostdin','-v','error','-protocol_whitelist','file,pipe','-i',video,'-i',voice,
    '-map','0:v:0','-map','1:a:0','-map_metadata','0','-c:v','copy','-c:a','aac','-b:a','192k',
    '-af','apad','-t',String(duration),'-movflags','+faststart','-f','mp4','-y',stage],
    {timeout:120000,maxBuffer:1024*1024,windowsHide:true}).catch(() => { throw new AppError(503,'Não foi possível juntar a voz ao vídeo. O áudio convertido foi preservado para tentar novamente.'); });
  await rename(stage,video);
}

export async function cleanupVideoVoice(c: Config, id: string) {
  await Promise.all(videoVoiceFiles(id).map(relative => rm(dataPath(c,relative),{force:true}).catch(() => {})));
}
