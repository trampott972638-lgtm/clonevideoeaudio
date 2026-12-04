import { Router } from 'express';
import multer from 'multer';
import { randomUUID, createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { z } from 'zod';
import type { Db } from './db.js';
import { transaction } from './db.js';
import type { Config } from './config.js';
import { dataPath } from './audio.js';
import { uploadStorage } from './upload.js';
import { AppError } from './errors.js';
import { validateVideo, validateImage } from './video-media.js';

const fields = 'id,status,error,duration_seconds,created_at,finished_at,output_path IS NOT NULL AS has_video';
async function digest(file: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export function videoRoutes(db: Db, c: Config) {
  const router = Router();
  // Independent limits: existing voice-upload settings remain untouched.
  const upload = multer({ storage: uploadStorage({ ...c, MAX_TOTAL_MB: 110 }),
    limits: { fileSize: 100 * 1024 * 1024, files: 2, fields: 0, parts: 2 },
    fileFilter(_req, file, cb) {
      const allowed = file.fieldname === 'video' ? ['video/mp4','video/quicktime'] : file.fieldname === 'image' ? ['image/jpeg','image/png'] : [];
      cb(allowed.includes(file.mimetype) ? null : new AppError(422, 'Envie um vídeo MP4/MOV e uma imagem JPG/PNG.') as any, allowed.includes(file.mimetype));
    },
  }).fields([{ name: 'video', maxCount: 1 }, { name: 'image', maxCount: 1 }]);

  router.get('/config', (_req, res) => res.json({ enabled: !!c.REPLICATE_API_TOKEN, maxVideoMB: 100, maxImageMB: 10, minSeconds: 3, maxSeconds: c.KLING_ORIENTATION === 'image' ? 10 : 30 }));
  router.get('/', async (_req, res) => {
    const result = await db.query(`SELECT ${fields} FROM video_jobs WHERE owner_id=$1 ORDER BY created_at DESC LIMIT 20`, [res.locals.userId]);
    res.json(result.rows);
  });
  router.post('/', async (req, res, next) => {
    try {
      if (!c.REPLICATE_API_TOKEN) throw new AppError(503, 'Configure REPLICATE_API_TOKEN no servidor para criar vídeos.');
      z.uuid().parse(req.get('idempotency-key'));
      await mkdir(dataPath(c, 'uploads'), { recursive: true });
      upload(req, res, error => {
        if (error) return next(error instanceof multer.MulterError ? new AppError(413, 'Envie somente um vídeo (até 100 MB) e uma imagem (até 10 MB).') : error);
        void enqueue(req, res).catch(next);
      });
    } catch (error) { next(error); }
  });

  async function enqueue(req: import('express').Request, res: import('express').Response) {
    const files = req.files as Record<string, Express.Multer.File[]>;
    const video = files?.video?.[0], image = files?.image?.[0];
    let keep = false;
    try {
      if (!video || !image) throw new AppError(422, 'Selecione o vídeo original e a imagem de referência.');
      const duration = await validateVideo(c, video.path);
      await validateImage(c, image.path);
      const fingerprint = (await digest(video.path)) + ':' + (await digest(image.path));
      const result = await transaction(db, async client => {
        await client.query('SELECT pg_advisory_xact_lock(827418)');
        const owner = res.locals.userId;
        if (!(await client.query('SELECT id FROM users WHERE id=$1 AND active=true AND deleting_at IS NULL', [owner])).rows.length) throw new AppError(403, 'Este acesso foi encerrado.');
        const existing = (await client.query('SELECT id,fingerprint FROM video_jobs WHERE owner_id=$1 AND request_key=$2', [owner, req.get('idempotency-key')])).rows[0];
        if (existing) {
          if (existing.fingerprint !== fingerprint) throw new AppError(409, 'Esta solicitação já foi usada com outros arquivos.');
          return { id: existing.id, existing: true };
        }
        const active = (await client.query("SELECT owner_id FROM video_jobs WHERE status IN ('pending','preparing','submitting','processing','downloading')")).rows;
        if (active.some(row => row.owner_id === owner)) throw new AppError(409, 'Aguarde seu vídeo em processamento terminar.');
        if (active.length >= c.MAX_VIDEO_JOBS) throw new AppError(429, 'Fila de vídeos cheia. Tente novamente em alguns minutos.');
        const jobId = randomUUID();
        await client.query(`INSERT INTO video_jobs(id,owner_id,request_key,fingerprint,model,mode,orientation,prompt,video_path,image_path,duration_seconds)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [jobId, owner, req.get('idempotency-key'), fingerprint, c.KLING_MODEL, c.KLING_MODE, c.KLING_ORIENTATION, c.KLING_PROMPT, 'uploads/' + video.filename, 'uploads/' + image.filename, duration]);
        return { id: jobId, existing: false };
      });
      keep = !result.existing;
      res.status(result.existing ? 200 : 202).json(result);
    } finally {
      if (!keep) await Promise.all(Object.values(files || {}).flat().map(file => rm(file.path, { force: true }).catch(() => {})));
    }
  }

  router.get('/:id/video', async (req, res, next) => {
    const id = z.uuid().parse(req.params.id);
    const job = (await db.query('SELECT status,output_path FROM video_jobs WHERE id=$1 AND owner_id=$2', [id, res.locals.userId])).rows[0];
    if (!job) throw new AppError(404, 'Vídeo não encontrado.');
    if (job.status !== 'completed' || !job.output_path) throw new AppError(409, 'O vídeo ainda não está disponível.');
    const complete = (error?: Error) => {
      if (!error || res.destroyed) return;
      if (res.headersSent) { res.end(); return; }
      const code = (error as NodeJS.ErrnoException).code;
      next(new AppError(code === 'ENOENT' ? 404 : 503, 'Não foi possível carregar o vídeo salvo.'));
    };
    res.type('video/mp4');
    if (req.query.download === '1') res.download(dataPath(c, job.output_path), `video-${id}.mp4`, complete);
    else res.sendFile(dataPath(c, job.output_path), complete);
  });
  return router;
}
