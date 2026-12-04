import { Router } from 'express';
import multer from 'multer';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { z } from 'zod';
import { transaction, type Db } from './db.js';
import type { Config } from './config.js';
import { dataPath } from './audio.js';
import { uploadStorage } from './upload.js';
import { validateImage } from './video-media.js';
import { ENVIRONMENT_MODEL } from './environment-image.js';
import { AppError } from './errors.js';

export function environmentRoutes(db: Db, c: Config) {
  const router = Router();
  const fields = 'id,status,error,created_at,output_path IS NOT NULL AS has_image';
  const upload = multer({ storage: uploadStorage({ ...c, MAX_TOTAL_MB: 20 }),
    limits: { fileSize: 10 * 1024 * 1024, files: 2, fields: 0, parts: 2 },
    fileFilter(_req, file, cb) {
      if (!['image/jpeg','image/png'].includes(file.mimetype)) return cb(new AppError(422,'Envie imagens JPG ou PNG.'));
      cb(null,true);
    },
  }).fields([{name:'scene',maxCount:1},{name:'face',maxCount:1}]);
  router.get('/config', (_req,res) => res.json({enabled:!!c.OPENROUTER_API_KEY}));
  router.get('/', async (_req,res) => {
    res.json((await db.query(`SELECT ${fields} FROM environment_jobs WHERE owner_id=$1 ORDER BY created_at DESC LIMIT 20`,[res.locals.userId])).rows);
  });
  router.get('/:id/image', async (req,res) => {
    const row = (await db.query("SELECT output_path FROM environment_jobs WHERE id=$1 AND owner_id=$2 AND status='completed'",[z.uuid().parse(req.params.id),res.locals.userId])).rows[0];
    if (!row?.output_path) throw new AppError(404,'Imagem não encontrada.');
    const file = dataPath(c,row.output_path);
    if (!(await stat(file).catch(() => null))?.isFile()) throw new AppError(404,'Imagem indisponível.');
    res.type('png');
    if (req.query.download === '1') res.attachment('ambiente-preparado.png');
    res.sendFile(file);
  });
  router.post('/', async (req,res,next) => {
    try {
      if (!c.OPENROUTER_API_KEY) throw new AppError(503,'A preparação aguarda a configuração da OpenRouter no servidor.');
      z.uuid().parse(req.get('idempotency-key'));
      await mkdir(dataPath(c,'uploads'),{recursive:true});
      upload(req,res,error => {
        if (error) return next(error instanceof multer.MulterError ? new AppError(413,'Envie duas imagens JPG/PNG de até 10 MB cada.') : error);
        void enqueue().catch(next);
      });
    } catch(error) { next(error); }
    async function enqueue() {
      const files = req.files as Record<string,Express.Multer.File[]>;
      const all = Object.values(files || {}).flat();
      let accepted = false;
      try {
        const scene = files?.scene?.[0], face = files?.face?.[0];
        if (!scene || !face) throw new AppError(422,'Envie a foto do rosto e o print do cenário.');
        await validateImage(c,scene.path); await validateImage(c,face.path);
        const fingerprint = createHash('sha256').update(await readFile(scene.path)).update(await readFile(face.path)).digest('hex');
        const result = await transaction(db,async client => {
          // Serialize with account deletion and all preparation admissions.
          await client.query('SELECT pg_advisory_xact_lock(827418)');
          if (!(await client.query('SELECT id FROM users WHERE id=$1 AND active=true AND deleting_at IS NULL FOR UPDATE',[res.locals.userId])).rows.length)
            throw new AppError(403,'Este acesso foi encerrado.');
          const old = (await client.query('SELECT id,fingerprint FROM environment_jobs WHERE owner_id=$1 AND request_key=$2',[res.locals.userId,req.get('idempotency-key')])).rows[0];
          if (old) {
            if (old.fingerprint !== fingerprint) throw new AppError(409,'Esta solicitação já foi usada com outras imagens.');
            return {id:old.id,existing:true};
          }
          if ((await client.query("SELECT id FROM environment_jobs WHERE owner_id=$1 AND status IN ('pending','processing')",[res.locals.userId])).rows.length)
            throw new AppError(409,'Aguarde a preparação em andamento.');
          if (Number((await client.query("SELECT count(*) AS total FROM environment_jobs WHERE status IN ('pending','processing')")).rows[0].total) >= 10)
            throw new AppError(429,'A fila de preparação está cheia. Aguarde um momento.');
          const id = randomUUID();
          await client.query('INSERT INTO environment_jobs(id,owner_id,request_key,fingerprint,model,scene_path,face_path) VALUES($1,$2,$3,$4,$5,$6,$7)',
            [id,res.locals.userId,req.get('idempotency-key'),fingerprint,ENVIRONMENT_MODEL,'uploads/'+scene.filename,'uploads/'+face.filename]);
          return {id,existing:false};
        });
        accepted = !result.existing;
        res.status(202).json({id:result.id});
      } finally {
        if (!accepted) await Promise.all(all.map(file => rm(file.path,{force:true}).catch(() => {})));
      }
    }
  });
  return router;
}
