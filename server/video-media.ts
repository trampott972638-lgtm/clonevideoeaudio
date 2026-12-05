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
      '-show_entries','format=format_name,duration:stream=codec_type,codec_name,width,height,duration,avg_frame_rate','-of','json',file],
      { timeout: 20000, maxBuffer: 1024 * 1024 });
    const info = JSON.parse(stdout);
    const stream = info.streams?.find((s: any) => s.codec_type === 'video');
    if (!stream || !Number.isFinite(stream.width) || !Number.isFinite(stream.height)) throw new Error();
    // Container duration can be the duration of a longer AUDIO track. Always
    // measure the picture track so missing video cannot hide behind that audio.
    let pictureDuration = Number(stream.duration);
    const [numerator,denominator] = String(stream.avg_frame_rate || '0/1').split('/').map(Number);
    if (!image && (!Number.isFinite(pictureDuration) || pictureDuration <= 0)) {
      // Some MP4/MOV files omit track duration. Derive it from video packet
      // timestamps instead of falling back to the audio/container duration.
      const packets = await exec(c.FFPROBE_PATH,['-v','error','-protocol_whitelist','file,pipe',
        '-format_whitelist','mov,mp4,m4a,3gp,3g2,mj2','-select_streams','v:0','-show_entries','packet=pts_time,duration_time','-of','json',file],
        {timeout:20000,maxBuffer:16*1024*1024,windowsHide:true});
      let first=Infinity,last=-Infinity;
      for (const packet of JSON.parse(packets.stdout).packets || []) {
        const pts=Number(packet.pts_time),length=Number(packet.duration_time);
        if (!Number.isFinite(pts)) continue;
        first=Math.min(first,pts);
        last=Math.max(last,pts+(Number.isFinite(length)&&length>0?length:numerator>0&&denominator>0?denominator/numerator:0));
      }
      pictureDuration=last-first;
      if (!Number.isFinite(pictureDuration) || pictureDuration<=0) throw new Error('Missing picture timeline');
    }
    return { ...stream, duration: pictureDuration,
      frameRate: denominator > 0 ? numerator / denominator : 0,
      hasAudio: info.streams.some((s: any) => s.codec_type === 'audio') };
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

export async function validateReferenceVideo(c:Config,file:string) {
  if((await stat(file)).size>100*1024*1024) throw new AppError(413,'O vídeo deve ter até 100 MB.');
  const info=await inspect(c,file,false),ratio=info.width/info.height;
  if(!Number.isFinite(info.duration)||info.duration<3||info.duration>30) throw new AppError(422,'Com fotos extras, o vídeo deve ter de 3 a 30 segundos.');
  if(Math.min(info.width,info.height)<700||Math.max(info.width,info.height)>4553||ratio<0.4||ratio>2.5)
    throw new AppError(422,'Para usar fotos extras no Kling 4.0, o vídeo deve ter de 700 a 4553 px por lado e proporção entre 2:5 e 5:2. Você pode desativar as fotos extras para usar o modelo normal.');
  return info.duration as number;
}

export async function validateImage(c: Config, file: string) {
  if ((await stat(file)).size > 10 * 1024 * 1024) throw new AppError(413, 'A imagem deve ter até 10 MB.');
  const info = await inspect(c, file, true);
  const ratio = info.width / info.height;
  if (!['png','mjpeg'].includes(info.codec_name) || Math.min(info.width, info.height) < 340 || Math.max(info.width, info.height) > 3850 || ratio < 0.4 || ratio > 2.5)
    throw new AppError(422, 'Envie JPG ou PNG com lados entre 340 e 3850 px e proporção entre 1:2,5 e 2,5:1.');
  return info.codec_name === 'png' ? { extension: 'png', mime: 'image/png' } : { extension: 'jpg', mime: 'image/jpeg' };
}

export async function validateResult(c: Config, file: string, expectedDuration?: number) {
  const info = await inspect(c, file, false);
  if (!Number.isFinite(info.duration) || info.duration <= 0) throw new AppError(502, 'O vídeo final retornado é inválido.');
  if (expectedDuration !== undefined) {
    if (!Number.isFinite(expectedDuration) || expectedDuration <= 0) throw new AppError(422,'Não foi possível confirmar a duração original do vídeo.');
    // Only allow a frame-boundary/MP4 timebase rounding difference, not a
    // percentage of the clip. At 30 fps the allowance is 50 ms, not seconds.
    const tolerance = Math.max(0.05,Math.min(0.12,info.frameRate > 0 ? 1/info.frameRate+0.01 : 0.05));
    if (Math.abs(info.duration-expectedDuration)>tolerance) {
      const seconds = (n: number) => n.toLocaleString('pt-BR',{minimumFractionDigits:2,maximumFractionDigits:2});
      throw new AppError(422,`O Kling retornou ${seconds(info.duration)} s, mas o vídeo original tem ${seconds(expectedDuration)} s. O resultado foi recusado porque a duração foi alterada. Confira a geração na Replicate. Não houve reenvio automático.`);
    }
  }
  if (info.duration > 35) throw new AppError(502,'O vídeo final retornado é inválido.');
  return info.duration as number;
}
