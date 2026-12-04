import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { stat } from 'node:fs/promises';
import type { Config } from './config.js';
import { AppError } from './errors.js';
const exec = promisify(execFile);

// Input for Voice Changer only, independent of TTS and WhatsApp delivery OGG.
// FLAC preserves decoded consonants/transients without another lossy codec
// pass. Keep speaking speed, pauses and pitch; do not denoise or gate speech.
export async function prepareVoiceInput(c: Config, input: string, output: string, options: { duration?: number; timeline?: boolean } = {}) {
  const duration = options.duration ?? 301;
  if (!Number.isFinite(duration) || duration <= 0 || duration > 301) throw new AppError(422,'Duração de entrada inválida.');
  const timeline = options.timeline ? ['-copyts','-start_at_zero'] : [];
  const filter = options.timeline ? ['-af','aresample=async=1:first_pts=0,apad'] : [];
  try {
    await exec(c.FFMPEG_PATH,['-nostdin','-v','error','-protocol_whitelist','file,pipe',...timeline,'-i',input,
      '-map','0:a:0','-vn',...filter,'-t',String(duration),'-ac','1','-ar','48000','-c:a','flac','-sample_fmt','s16','-compression_level','5','-f','flac','-y',output],
      {timeout:120000,maxBuffer:1024*1024,windowsHide:true});
    const size = (await stat(output)).size;
    if (!size || size > 32*1024*1024) throw new AppError(413,'A gravação preparada excede o limite permitido.');
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(422,'Não foi possível preparar o áudio para a troca de voz.');
  }
}

export function voiceInputFile(bytes: Buffer) {
  if (bytes.subarray(0,4).toString() === 'fLaC') return {type:'audio/flac',name:'gravacao.flac'};
  if (bytes.subarray(0,4).toString() === 'RIFF' && bytes.subarray(8,12).toString() === 'WAVE') return {type:'audio/wav',name:'gravacao.wav'};
  // Already queued Opus recordings from earlier deployments stay compatible.
  return {type:'audio/ogg',name:'gravacao.ogg'};
}
