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
import { validateVideo, validateReferenceVideo, validateImage, videoHasAudio } from './video-media.js';
import type { Zap } from './zap.js';
import { videoVoiceFiles } from './video-voice.js';
import { referenceVideoPrompt } from './video-reference.js';
import { Kling } from './kling.js';
import { predictionFailure, videoErrorContext } from './video-errors.js';

const fields = 'id,status,error,warning,duration_seconds,output_duration_seconds,created_at,finished_at,replace_voice,voice_status,voice_name,model,remote_id,output_path IS NOT NULL AS has_video';
export const faceFields=['face_front','face_smile','face_left','face_right'] as const;
const voiceId = z.string().regex(/^[\w-]+$/).max(200);
async function digest(file: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export function videoRoutes(db: Db, c: Config, zap: Pick<Zap,'voices'>) {
  const router = Router();
  // Independent limits: existing voice-upload settings remain untouched.
  const upload = multer({ storage: uploadStorage({ ...c, MAX_TOTAL_MB: 150 }),
    limits: { fileSize: 100 * 1024 * 1024, files: 6, fields: 2, fieldSize: 256, parts: 8 },
    fileFilter(_req, file, cb) {
      const allowed = file.fieldname === 'video' ? ['video/mp4','video/quicktime'] : file.fieldname === 'image' || faceFields.includes(file.fieldname as typeof faceFields[number]) ? ['image/jpeg','image/png'] : [];
      if (!allowed.includes(file.mimetype)) return cb(new AppError(422, 'Envie um vídeo MP4/MOV e uma imagem JPG/PNG.'));
      cb(null, true);
    },
  }).fields([{ name: 'video', maxCount: 1 }, { name: 'image', maxCount: 1 },...faceFields.map(name=>({name,maxCount:1}))]);

  router.get('/config', (_req, res) => res.json({ enabled: !!c.REPLICATE_API_TOKEN, faceReferencesEnabled:!!c.REPLICATE_API_TOKEN&&!!c.KLING_REFERENCE_MODEL, referenceMaxSeconds:30, maxVideoMB: 100, maxImageMB: 10, minSeconds: 3, maxSeconds: c.KLING_ORIENTATION === 'image' ? 10 : 30 }));
  router.get('/library',async (req,res) => {
    const before = req.query.before === undefined ? null : z.uuid().parse(req.query.before);
    const owner = res.locals.userId;
    if (before && !(await db.query("SELECT id FROM video_jobs WHERE id=$1 AND owner_id=$2 AND status='completed' AND (output_path IS NOT NULL OR deleted_at IS NOT NULL)",[before,owner])).rows.length)
      throw new AppError(404,'Vídeo não encontrado.');
    const {rows} = await db.query(`SELECT ${fields},COALESCE(finished_at,created_at) AS saved_at FROM video_jobs
      WHERE owner_id=$1 AND status='completed' AND output_path IS NOT NULL AND deleted_at IS NULL
      AND ($2::uuid IS NULL OR (COALESCE(finished_at,created_at),id)<(SELECT COALESCE(finished_at,created_at),id FROM video_jobs WHERE id=$2 AND owner_id=$1))
      ORDER BY COALESCE(finished_at,created_at) DESC,id DESC LIMIT 13`,[owner,before]);
    const videos = rows.slice(0,12),hasMore=rows.length>12;
    res.json({videos,hasMore,nextCursor:hasMore?videos.at(-1).id:null});
  });
  router.get('/preferences', async (_req,res) => {
    const owner = res.locals.userId;
    const saved = (await db.query('SELECT enabled,voice_id,voice_name FROM video_preferences WHERE owner_id=$1',[owner])).rows[0];
    if (saved) return res.json({enabled:saved.enabled,voiceId:saved.voice_id,voiceName:saved.voice_name});
    const fallback = (await db.query('SELECT p.voice_id,v.name FROM zap_preferences p LEFT JOIN voices v ON v.elevenlabs_id=p.voice_id AND v.owner_id=p.owner_id WHERE p.owner_id=$1',[owner])).rows[0];
    res.json({enabled:false,voiceId:fallback?.voice_id || null,voiceName:fallback ? fallback.name || 'Voz selecionada no Zap' : null});
  });
  router.put('/preferences',async (req,res) => {
    const body = z.object({enabled:z.boolean(),voiceId:voiceId.nullable()}).strict().parse(req.body);
    const cached = !body.enabled ? (await db.query('SELECT voice_id,voice_name FROM video_preferences WHERE owner_id=$1',[res.locals.userId])).rows[0] : null;
    const voice = body.voiceId && cached?.voice_id === body.voiceId
      ? {id:cached.voice_id,name:cached.voice_name}
      : body.voiceId ? (await zap.voices(res.locals.userId)).find(v => v.id === body.voiceId) : undefined;
    if (body.voiceId && !voice) throw new AppError(404,'Voz indisponível para este usuário.');
    await transaction(db,async client => {
      if (!(await client.query('SELECT id FROM users WHERE id=$1 AND active=true AND deleting_at IS NULL FOR UPDATE',[res.locals.userId])).rows.length) throw new AppError(403,'Este acesso foi encerrado.');
      await client.query('INSERT INTO video_preferences(owner_id,enabled,voice_id,voice_name) VALUES($1,$2,$3,$4) ON CONFLICT(owner_id) DO UPDATE SET enabled=EXCLUDED.enabled,voice_id=EXCLUDED.voice_id,voice_name=EXCLUDED.voice_name',
        [res.locals.userId,body.enabled,voice?.id || null,voice?.name || null]);
    });
    res.json({enabled:body.enabled,voiceId:voice?.id || null,voiceName:voice?.name || null});
  });
  router.get('/', async (_req, res) => {
    const result = await db.query(`SELECT ${fields} FROM video_jobs WHERE owner_id=$1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 20`, [res.locals.userId]);
    res.json(result.rows);
  });
  router.post('/', async (req, res, next) => {
    try {
      if (!c.REPLICATE_API_TOKEN) throw new AppError(503, 'Configure REPLICATE_API_TOKEN no servidor para criar vídeos.');
      z.uuid().parse(req.get('idempotency-key'));
      await mkdir(dataPath(c, 'uploads'), { recursive: true });
      upload(req, res, error => {
        if (error) return next(error instanceof multer.MulterError ? new AppError(413, 'Envie um vídeo de até 100 MB, uma imagem e até quatro fotos faciais de até 10 MB cada.') : error);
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
      const faces=faceFields.filter(name=>files?.[name]?.length).map(name=>files[name][0]);
      if(faces.length) {
        if(!c.KLING_REFERENCE_MODEL) throw new AppError(503,'As fotos extras aguardam a configuração de KLING_REFERENCE_MODEL no servidor.');
        if(!files.face_front?.[0]||faces.length<2) throw new AppError(422,'Envie a foto frontal séria e pelo menos mais uma referência do rosto.');
        for(const face of faces) await validateImage(c,face.path);
      }
      const duration=faces.length?await validateReferenceVideo(c,video.path):await validateVideo(c,video.path);
      await validateImage(c,image.path);
      const options = z.object({replaceVoice:z.enum(['0','1']).default('0'),voiceId:voiceId.optional()}).strict().parse(req.body || {});
      const replaceVoice = options.replaceVoice === '1';
      const hasAudio = replaceVoice && await videoHasAudio(c,video.path);
      const fingerprint = (await digest(video.path)) + ':' + (await digest(image.path)) + (replaceVoice ? ':' + JSON.stringify(options) : '')
        +(faces.length?':faces:'+JSON.stringify(await Promise.all(faceFields.filter(name=>files?.[name]?.length).map(async name=>[name,await digest(files[name][0].path)]))):'');
      // Check idempotency before the remote voice catalogue: a harmless retry
      // must still find its paid job if the voice was subsequently removed.
      const old = (await db.query('SELECT id,fingerprint FROM video_jobs WHERE owner_id=$1 AND request_key=$2',[res.locals.userId,req.get('idempotency-key')])).rows[0];
      if (old) {
        if (old.fingerprint !== fingerprint) throw new AppError(409,'Esta solicitação já foi usada com outros arquivos ou voz.');
        res.json({id:old.id,existing:true}); return;
      }
      const chosen = hasAudio && options.voiceId ? (await zap.voices(res.locals.userId)).find(v => v.id === options.voiceId) : undefined;
      if (hasAudio && !chosen) throw new AppError(422,'Selecione uma voz disponível ou desative a troca de voz.');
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
        await client.query(`INSERT INTO video_jobs(id,owner_id,request_key,fingerprint,model,mode,orientation,prompt,video_path,image_path,duration_seconds,replace_voice,voice_id,voice_name,voice_status,face_paths)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`, [jobId, owner, req.get('idempotency-key'), fingerprint, faces.length?c.KLING_REFERENCE_MODEL!:c.KLING_MODEL, c.KLING_MODE, faces.length?'video':c.KLING_ORIENTATION, faces.length?referenceVideoPrompt(faces.length):c.KLING_PROMPT, 'uploads/' + video.filename, 'uploads/' + image.filename, duration,replaceVoice,chosen?.id || null,chosen?.name || null,replaceVoice ? hasAudio ? 'pending' : 'skipped' : 'off',JSON.stringify(faces.map(face=>'uploads/'+face.filename))]);
        return { id: jobId, existing: false };
      });
      keep = !result.existing;
      res.status(result.existing ? 200 : 202).json(result);
    } finally {
      if (!keep) await Promise.all(Object.values(files || {}).flat().map(file => rm(file.path, { force: true }).catch(() => {})));
    }
  }

  router.post('/:id/diagnostic',async(req,res)=>{
    const id=z.uuid().parse(req.params.id),owner=res.locals.userId;
    const job=(await db.query('SELECT * FROM video_jobs WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL',[id,owner])).rows[0];
    if(!job) throw new AppError(404,'Vídeo não encontrado.');
    if(!['failed','uncertain'].includes(job.status)||!/^[a-zA-Z0-9_-]{1,100}$/.test(job.remote_id||'')) throw new AppError(409,'Este pedido não tem uma falha com ID disponível para consulta.');
    if(!c.REPLICATE_API_TOKEN) throw new AppError(503,'Configure a chave da Replicate no servidor para consultar o motivo.');
    // Read the original prediction only. Never create, retry, upload or download.
    const prediction=await new Kling(c.REPLICATE_API_TOKEN).get(job.remote_id).catch(error=>{
      // An upstream 401/403 is not a failure of the user's site session.
      throw new AppError(502,error instanceof AppError?error.message:'Não foi possível consultar a Replicate.');
    });
    if(prediction.id!==job.remote_id) throw new AppError(502,'Resposta de acompanhamento inválida.');
    if(!['failed','canceled'].includes(prediction.status)) throw new AppError(409,'A Replicate não informa uma falha final neste pedido. Confira seu status no histórico; esta consulta não reenviou o vídeo.');
    const error=predictionFailure(prediction,[c.REPLICATE_API_TOKEN,c.OPENROUTER_API_KEY,c.ELEVENLABS_API_KEY])+videoErrorContext(job);
    const updated=await db.query("UPDATE video_jobs SET error=$3 WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL AND status IN ('failed','uncertain') AND remote_id=$4 RETURNING id",[id,owner,error,job.remote_id]);
    if(!updated.rows.length) throw new AppError(404,'Vídeo não encontrado.');
    res.json({error});
  });

  router.delete('/:id', async (req,res) => {
    const id = z.uuid().parse(req.params.id);
    const job = await transaction(db,async client => {
      await client.query('SELECT pg_advisory_xact_lock(827418)');
      const row = (await client.query('SELECT * FROM video_jobs WHERE id=$1 AND owner_id=$2 FOR UPDATE',[id,res.locals.userId])).rows[0];
      if (!row) throw new AppError(404,'Vídeo não encontrado.');
      if (row.status !== 'completed') throw new AppError(409,'Somente vídeos prontos podem ser apagados.');
      // Keep the request key so retrying an old upload never generates/charges again.
      // Hide the result before unlinking; retain paths until cleanup succeeds.
      await client.query('UPDATE video_jobs SET deleted_at=COALESCE(deleted_at,now()) WHERE id=$1',[id]);
      return row;
    });
    const files = new Set([job.output_path,job.video_path,job.image_path,job.voice_path,...(job.face_paths||[]),
      `outputs/video-${id}.mp4.part`,...videoVoiceFiles(id)].filter(Boolean) as string[]);
    try { await Promise.all([...files].map(file => rm(dataPath(c,file),{force:true}))); }
    catch { throw new AppError(503,'Não foi possível remover o arquivo do vídeo. Tente apagar novamente.'); }
    await db.query('UPDATE video_jobs SET output_path=NULL,voice_path=NULL WHERE id=$1 AND owner_id=$2 AND deleted_at IS NOT NULL',[id,res.locals.userId]);
    res.sendStatus(204);
  });

  router.get('/:id/video', async (req, res, next) => {
    const id = z.uuid().parse(req.params.id);
    const job = (await db.query('SELECT status,output_path FROM video_jobs WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL', [id, res.locals.userId])).rows[0];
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
