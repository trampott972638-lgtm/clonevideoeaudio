import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { stat } from 'node:fs/promises';
import type { Config } from './config.js';
import { AppError } from './errors.js';
const exec = promisify(execFile);

async function inspect(c: Config, file: string, image: boolean) {
  try {
    const { stdout } = await exec(c.FFPROBE_PATH, ['-v','error','-protocol_whitelist','file,pipe',
      '-format_whitelist', image ? 'image2,png_pipe,jpeg_pipe' : 'mov,mp4,m4a,3gp,3g2,mj2',
      '-show_entries','format=format_name,duration:stream=codec_type,codec_name,width,height','-of','json',file],
      { timeout: 20000, maxBuffer: 1024 * 1024 });
    const info = JSON.parse(stdout);
    const stream = info.streams?.find((s: any) => s.codec_type === 'video');
    if (!stream || !Number.isFinite(stream.width) || !Number.isFinite(stream.height)) throw new Error();
    return { ...stream, duration: Number(info.format?.duration), hasAudio: info.streams.some((s: any) => s.codec_type === 'audio') };
  } catch { throw new AppError(422, image ? 'Imagem inválida. Envie uma foto JPG ou PNG.' : 'Vídeo inválido. Envie um arquivo MP4 ou MOV.'); }
}

export async function validateVideo(c: Config, file: string, orientation = c.KLING_ORIENTATION) {
  if ((await stat(file)).size > 100 * 1024 * 1024) throw new AppError(413, 'O vídeo deve ter até 100 MB.');
  const info = await inspect(c, file, false);
  const max = orientation === 'image' ? 10 : 30;
  if (!Number.isFinite(info.duration) || info.duration < 3 || info.duration > max)
    throw new AppError(422, `O vídeo deve ter de 3 a ${max} segundos.`);
  if (Math.min(info.width, info.height) < 340 || Math.max(info.width, info.height) > 3850)
    throw new AppError(422, 'O vídeo deve ter lado menor de pelo menos 340 px e lado maior de até 3850 px.');
  return info.duration as number;
}

export async function videoHasAudio(c: Config, file: string): Promise<boolean> {
  return (await inspect(c, file, false)).hasAudio;
}

export async function validateImage(c: Config, file: string) {
  if ((await stat(file)).size > 10 * 1024 * 1024) throw new AppError(413, 'A imagem deve ter até 10 MB.');
  const info = await inspect(c, file, true);
  const ratio = info.width / info.height;
  if (!['png','mjpeg'].includes(info.codec_name) || Math.min(info.width, info.height) < 340 || Math.max(info.width, info.height) > 3850 || ratio < 0.4 || ratio > 2.5)
    throw new AppError(422, 'Envie JPG ou PNG com lados entre 340 e 3850 px e proporção entre 1:2,5 e 2,5:1.');
  return info.codec_name === 'png' ? { extension: 'png', mime: 'image/png' } : { extension: 'jpg', mime: 'image/jpeg' };
}

export async function validateResult(c: Config, file: string) {
  const info = await inspect(c, file, false);
  if (!Number.isFinite(info.duration) || info.duration <= 0 || info.duration > 35) throw new AppError(502, 'O vídeo final retornado é inválido.');
}
