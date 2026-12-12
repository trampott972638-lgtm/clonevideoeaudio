import { rename, rm } from 'node:fs/promises';
import type { Db } from './db.js';
import { transaction } from './db.js';
import type { Config } from './config.js';
import { dataPath } from './audio.js';
import { AppError } from './errors.js';
import { Kling, outputUrl, type VideoProvider } from './kling.js';
import { validateImage, validateResult } from './video-media.js';
import { extractVideoVoice, validateConvertedVoice, recoverConvertedVoice, muxVideoVoice, muxOriginalVideoAudio, videoVoiceFiles, cleanupVideoVoice } from './video-voice.js';
import { REFERENCE_VIDEO_MODEL } from './video-reference.js';
import { predictionFailure, safeVideoError, videoErrorContext } from './video-errors.js';

export type VideoVoiceServices = {
  allowed(owner: string, voice: string): Promise<void>;
  convertVoice(voice: string, input: string, output: string): Promise<void>;
};

export async function recoverVideoJobs(db: Db, c?: Config) {
  // Recover the already-paid output rejected by the old duration policy. This
  // resumes only the existing download, never uploads or creates a prediction.
  await db.query("UPDATE video_jobs SET status='downloading',attempts=0,next_poll_at=now(),error=NULL WHERE status='failed' AND deleted_at IS NULL AND remote_id IS NOT NULL AND remote_output IS NOT NULL AND error LIKE 'O Kling retornou %'");
  for (const job of (await db.query("SELECT id,duration_seconds FROM video_jobs WHERE voice_status='converting' AND status='preparing'")).rows) {
    const saved = c ? await recoverConvertedVoice(c,job.id,job.duration_seconds) : null;
    if (saved) await db.query("UPDATE video_jobs SET voice_status='ready',voice_path=$2 WHERE id=$1",[job.id,saved]);
    else await db.query("UPDATE video_jobs SET status='uncertain',voice_status='uncertain',error='Conversão de voz interrompida. Confira o consumo na ElevenLabs antes de criar outro vídeo.',finished_at=now() WHERE id=$1",[job.id]);
  }
  await db.query("UPDATE video_jobs SET status='pending' WHERE status='preparing'");
  await db.query("UPDATE video_jobs SET status='uncertain',error='Envio interrompido. Confira a geração na Replicate antes de criar outro vídeo.',finished_at=now() WHERE status='submitting' AND remote_id IS NULL");
  await db.query("UPDATE video_jobs SET status='processing' WHERE status='submitting' AND remote_id IS NOT NULL");
  if(c) for(const job of (await db.query("SELECT id,video_path,image_path,face_paths FROM video_jobs WHERE status IN ('completed','failed','uncertain') AND jsonb_array_length(face_paths)>0")).rows) {
    await cleanupInputs(c,job);
    await db.query("UPDATE video_jobs SET face_paths='[]'::jsonb WHERE id=$1",[job.id]);
  }
}

export async function videoTick(db: Db, c: Config, provider: VideoProvider, voices?: VideoVoiceServices) {
  const { rows } = await db.query("SELECT v.* FROM video_jobs v JOIN users u ON u.id=v.owner_id WHERE v.status IN ('pending','processing','downloading') AND v.next_poll_at<=now() AND (v.status<>'pending' OR (u.active=true AND u.deleting_at IS NULL)) ORDER BY v.created_at LIMIT 10");
  for (const job of rows) {
    let phase = job.status;
    let convertingVoice = false;
    try {
      if (phase === 'pending') {
        const claimed = await transaction(db, async client => {
          await client.query('SELECT pg_advisory_xact_lock(827418)');
          return (await client.query("UPDATE video_jobs SET status='preparing',error=NULL WHERE id=$1 AND status='pending' AND EXISTS(SELECT 1 FROM users WHERE id=video_jobs.owner_id AND active=true AND deleting_at IS NULL) RETURNING id", [job.id])).rows.length;
        });
        if (!claimed) continue;
        if (job.replace_voice && job.voice_status === 'pending') {
          if (!voices) throw new AppError(503,'Serviço de conversão de voz indisponível.');
          await voices.allowed(job.owner_id,job.voice_id);
          const input = await extractVideoVoice(c,dataPath(c,job.video_path),job.id,job.duration_seconds);
          const stage = dataPath(c,videoVoiceFiles(job.id)[1]);
          await rm(stage,{force:true});
          await db.query("UPDATE video_jobs SET voice_status='converting' WHERE id=$1",[job.id]);
          convertingVoice = true;
          // Exactly the same audio-to-audio method used by ZapRecordings.
          // Never transcribe, synthesize text or change the speaking speed.
          await voices.convertVoice(job.voice_id,input,stage);
          await validateConvertedVoice(c,stage,job.duration_seconds);
          job.voice_path = videoVoiceFiles(job.id)[2];
          await rename(stage,dataPath(c,job.voice_path));
          await db.query("UPDATE video_jobs SET voice_status='ready',voice_path=$2 WHERE id=$1",[job.id,job.voice_path]);
          job.voice_status = 'ready';
          convertingVoice = false;
        }
        const imageType = await validateImage(c, dataPath(c, job.image_path));
        const image = await provider.upload(dataPath(c, job.image_path), 'reference.' + imageType.extension, imageType.mime);
        const video = await provider.upload(dataPath(c, job.video_path), 'source.mp4', 'video/mp4');
        const referenceImages:string[]=[];
        for(const file of job.face_paths||[]) {
          const type=await validateImage(c,dataPath(c,file));
          referenceImages.push(await provider.upload(dataPath(c,file),'face.'+type.extension,type.mime));
        }
        // Persist BEFORE the billable request. A crash in this gap never auto-resubmits.
        phase = 'submitting';
        await db.query("UPDATE video_jobs SET status='submitting' WHERE id=$1", [job.id]);
        const prediction = await provider.create({ model: job.model, mode: job.mode, orientation: job.orientation, prompt: job.prompt, image, video,...(referenceImages.length?{referenceImages}:{}) });
        job.remote_id = prediction.id;
        await db.query("UPDATE video_jobs SET status='processing',remote_id=$2,attempts=0,next_poll_at=now() WHERE id=$1", [job.id, prediction.id]);
        phase = 'processing';
      }
      if (phase === 'processing') {
        const prediction = await provider.get(job.remote_id);
        if (prediction.id !== job.remote_id) throw new AppError(502, 'Resposta de acompanhamento inválida.');
        if (prediction.status === 'failed' || prediction.status === 'canceled') {
          throw new AppError(422,predictionFailure(prediction,[c.REPLICATE_API_TOKEN,c.OPENROUTER_API_KEY,c.ELEVENLABS_API_KEY]));
        }
        if (prediction.status !== 'succeeded') {
          if (!['starting','processing'].includes(prediction.status)) throw new AppError(503, 'Aguardando confirmação da Replicate.');
          await db.query("UPDATE video_jobs SET next_poll_at=now()+interval '8 seconds',attempts=0,error=NULL WHERE id=$1", [job.id]);
          continue;
        }
        job.remote_output = outputUrl(prediction.output);
        await db.query("UPDATE video_jobs SET status='downloading',remote_output=$2,attempts=0,error=NULL WHERE id=$1", [job.id, job.remote_output]);
        phase = 'downloading';
      }
      const relative = `outputs/video-${job.id}.mp4`;
      const temporary = dataPath(c, relative + '.part');
      await provider.download(job.remote_output, temporary);
      const outputDuration = await validateResult(c, temporary);
      const durationChanged = Math.abs(outputDuration-job.duration_seconds)>0.12;
      const seconds = (value:number) => value.toLocaleString('pt-BR',{minimumFractionDigits:2,maximumFractionDigits:2});
      let warning: string|null = durationChanged
        ? `O Kling gerou ${seconds(outputDuration)} s de um original de ${seconds(job.duration_seconds)} s. Este é o resultado recebido, disponível para assistir e baixar.` : null;
      if(job.model===REFERENCE_VIDEO_MODEL&&!durationChanged) {
        try {await muxOriginalVideoAudio(c,temporary,dataPath(c,job.video_path),job.id,outputDuration);}
        catch {warning='O vídeo foi salvo, mas não foi possível restaurar o áudio original. O áudio recebido da Replicate foi mantido.';}
      }
      if (job.replace_voice && job.voice_status === 'ready') {
        if (durationChanged) {
          // The model may extract a different motion interval, not necessarily
          // the beginning. Do not guess an audio offset or cut/stretch speech.
          warning += ' A troca de voz não foi aplicada porque as durações diferem; o áudio recebido do Kling foi mantido.';
          job.voice_status='skipped';
        } else {
          try {
            await muxVideoVoice(c,temporary,dataPath(c,job.voice_path),job.id,outputDuration);
          } catch {
            // Optional voice postprocessing must not discard a paid video.
            warning=[warning,'O vídeo foi salvo, mas não foi possível aplicar a troca de voz.'].filter(Boolean).join(' ');
            job.voice_status='skipped';
          }
        }
        await validateResult(c,temporary,outputDuration);
      }
      await rename(temporary, dataPath(c, relative));
      await db.query("UPDATE video_jobs SET status='completed',output_path=$2,remote_output=NULL,error=NULL,warning=$3,output_duration_seconds=$4,voice_status=$5,finished_at=now() WHERE id=$1", [job.id, relative,warning,outputDuration,job.voice_status]);
      await cleanupInputs(c, job);
      await cleanupVideoVoice(c,job.id);
    } catch (error) {
      const cause = error instanceof AppError ? error : null;
      // Once a prediction ID exists, recover by polling/downloading that same job,
      // never create a replacement prediction or charge again.
      if (!convertingVoice && phase !== 'submitting' && (!cause || cause.status >= 500 || cause.status === 429) && job.attempts < 24) {
        await db.query("UPDATE video_jobs SET status=$2,error=$3,attempts=attempts+1,next_poll_at=now()+interval '30 seconds' WHERE id=$1",
          [job.id, phase === 'pending' ? 'pending' : phase, 'Conexão interrompida. Acompanhando a mesma geração, sem reenviar.']);
      } else {
        const uncertain = convertingVoice && (!cause || cause.uncertain) || phase === 'submitting' && (!cause || cause.uncertain) || !!job.remote_id && phase === 'processing' && (!cause || cause.status !== 422) || phase === 'downloading' && !!cause?.uncertain;
        const message = safeVideoError(cause?.message,[c.REPLICATE_API_TOKEN,c.OPENROUTER_API_KEY,c.ELEVENLABS_API_KEY]) || 'Operação interrompida. Confira a geração na Replicate antes de repetir.';
        const context=!convertingVoice?videoErrorContext(job):'';
        await db.query("UPDATE video_jobs SET status=$2,error=$3,finished_at=now() WHERE id=$1", [job.id, uncertain ? 'uncertain' : 'failed', message+context]);
        if (convertingVoice) await db.query("UPDATE video_jobs SET voice_status='uncertain' WHERE id=$1",[job.id]);
        await cleanupInputs(c, job);
        if (!uncertain) await cleanupVideoVoice(c,job.id);
        await rm(dataPath(c, `outputs/video-${job.id}.mp4.part`), { force: true }).catch(() => {});
      }
    }
  }
}

async function cleanupInputs(c: Config, job: { video_path: string; image_path: string; face_paths?:string[] }) {
  await Promise.all([job.video_path, job.image_path,...(job.face_paths||[])].map(file => rm(dataPath(c, file), { force: true }).catch(() => {})));
}

export function startVideoWorker(db: Db, c: Config, injectedProvider?: VideoProvider, voices?: VideoVoiceServices) {
  let stopped = false;
  let wake: (() => void) | undefined;
  const pause = () => new Promise<void>(resolve => {
    const timer = setTimeout(() => { wake = undefined; resolve(); }, 2000);
    wake = () => { clearTimeout(timer); resolve(); };
  });
  const done = (async () => {
    if (!c.REPLICATE_API_TOKEN) return;
    const provider = injectedProvider || new Kling(c.REPLICATE_API_TOKEN);
    while (!stopped) {
      const client = await db.connect();
      let disconnected = false;
      const onError = () => { disconnected = true; };
      client.on('error', onError);
      try {
        const result = await client.query('SELECT pg_try_advisory_lock(827430) AS acquired');
        if (result.rows[0]?.acquired) {
          // Keep ALL worker state changes on the connection that owns the lock.
          // If that connection dies, an old worker cannot submit a paid request
          // using another pool connection while a replacement takes over.
          const lockedDb: Db = {
            query: client.query.bind(client),
            connect: async () => ({ query: client.query.bind(client), release() {} }) as import('pg').PoolClient,
          };
          await recoverVideoJobs(lockedDb,c);
          while (!stopped && !disconnected) { await videoTick(lockedDb, c, provider, voices); if (!stopped) await pause(); }
          if (disconnected) throw new Error('Video worker lost its database lock.');
          await client.query('SELECT pg_advisory_unlock(827430)');
        }
      } finally { client.removeListener('error', onError); client.release(); }
      if (!stopped) await pause();
    }
  })();
  return { done, stop() { stopped = true; wake?.(); } };
}
