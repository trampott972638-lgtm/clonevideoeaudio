import { rename, rm } from 'node:fs/promises';
import type { Db } from './db.js';
import { transaction } from './db.js';
import type { Config } from './config.js';
import { dataPath } from './audio.js';
import { AppError } from './errors.js';
import { Kling, outputUrl, type VideoProvider } from './kling.js';
import { validateImage, validateResult } from './video-media.js';

export async function recoverVideoJobs(db: Db) {
  await db.query("UPDATE video_jobs SET status='pending' WHERE status='preparing'");
  await db.query("UPDATE video_jobs SET status='uncertain',error='Envio interrompido. Confira a geração na Replicate antes de criar outro vídeo.',finished_at=now() WHERE status='submitting' AND remote_id IS NULL");
  await db.query("UPDATE video_jobs SET status='processing' WHERE status='submitting' AND remote_id IS NOT NULL");
}

export async function videoTick(db: Db, c: Config, provider: VideoProvider) {
  const { rows } = await db.query("SELECT v.* FROM video_jobs v JOIN users u ON u.id=v.owner_id WHERE v.status IN ('pending','processing','downloading') AND v.next_poll_at<=now() AND (v.status<>'pending' OR (u.active=true AND u.deleting_at IS NULL)) ORDER BY v.created_at LIMIT 10");
  for (const job of rows) {
    let phase = job.status;
    try {
      if (phase === 'pending') {
        const claimed = await transaction(db, async client => {
          await client.query('SELECT pg_advisory_xact_lock(827418)');
          return (await client.query("UPDATE video_jobs SET status='preparing',error=NULL WHERE id=$1 AND status='pending' AND EXISTS(SELECT 1 FROM users WHERE id=video_jobs.owner_id AND active=true AND deleting_at IS NULL) RETURNING id", [job.id])).rows.length;
        });
        if (!claimed) continue;
        const imageType = await validateImage(c, dataPath(c, job.image_path));
        const image = await provider.upload(dataPath(c, job.image_path), 'reference.' + imageType.extension, imageType.mime);
        const video = await provider.upload(dataPath(c, job.video_path), 'source.mp4', 'video/mp4');
        // Persist BEFORE the billable request. A crash in this gap never auto-resubmits.
        phase = 'submitting';
        await db.query("UPDATE video_jobs SET status='submitting' WHERE id=$1", [job.id]);
        const prediction = await provider.create({ model: job.model, mode: job.mode, orientation: job.orientation, prompt: job.prompt, image, video });
        job.remote_id = prediction.id;
        await db.query("UPDATE video_jobs SET status='processing',remote_id=$2,attempts=0,next_poll_at=now() WHERE id=$1", [job.id, prediction.id]);
        phase = 'processing';
      }
      if (phase === 'processing') {
        const prediction = await provider.get(job.remote_id);
        if (prediction.id !== job.remote_id) throw new AppError(502, 'Resposta de acompanhamento inválida.');
        if (prediction.status === 'failed' || prediction.status === 'canceled') {
          throw new AppError(422, 'A geração foi encerrada pela Replicate. Confira os arquivos e o histórico na sua conta.');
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
      await validateResult(c, temporary);
      await rename(temporary, dataPath(c, relative));
      await db.query("UPDATE video_jobs SET status='completed',output_path=$2,remote_output=NULL,error=NULL,finished_at=now() WHERE id=$1", [job.id, relative]);
      await cleanupInputs(c, job);
    } catch (error) {
      const cause = error instanceof AppError ? error : null;
      // Once a prediction ID exists, recover by polling/downloading that same job,
      // never create a replacement prediction or charge again.
      if (phase !== 'submitting' && (!cause || cause.status >= 500 || cause.status === 429) && job.attempts < 24) {
        await db.query("UPDATE video_jobs SET status=$2,error=$3,attempts=attempts+1,next_poll_at=now()+interval '30 seconds' WHERE id=$1",
          [job.id, phase === 'pending' ? 'pending' : phase, 'Conexão interrompida. Acompanhando a mesma geração, sem reenviar.']);
      } else {
        const uncertain = phase === 'submitting' && (!cause || cause.uncertain) || !!job.remote_id && phase === 'processing' && (!cause || cause.status !== 422);
        const message = cause?.message || 'Operação interrompida. Confira a geração na Replicate antes de repetir.';
        await db.query("UPDATE video_jobs SET status=$2,error=$3,finished_at=now() WHERE id=$1", [job.id, uncertain ? 'uncertain' : 'failed', message]);
        await cleanupInputs(c, job);
        await rm(dataPath(c, `outputs/video-${job.id}.mp4.part`), { force: true }).catch(() => {});
      }
    }
  }
}

async function cleanupInputs(c: Config, job: { video_path: string; image_path: string }) {
  await Promise.all([job.video_path, job.image_path].map(file => rm(dataPath(c, file), { force: true }).catch(() => {})));
}

export function startVideoWorker(db: Db, c: Config, injectedProvider?: VideoProvider) {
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
          await recoverVideoJobs(lockedDb);
          while (!stopped && !disconnected) { await videoTick(lockedDb, c, provider); if (!stopped) await pause(); }
          if (disconnected) throw new Error('Video worker lost its database lock.');
          await client.query('SELECT pg_advisory_unlock(827430)');
        }
      } finally { client.removeListener('error', onError); client.release(); }
      if (!stopped) await pause();
    }
  })();
  return { done, stop() { stopped = true; wake?.(); } };
}
