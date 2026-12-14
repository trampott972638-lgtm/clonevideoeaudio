import {Router} from 'express';
import multer from 'multer';
import {randomUUID,createHash} from 'node:crypto';
import {mkdir,readFile,rm,stat} from 'node:fs/promises';
import {z} from 'zod';
import type {Db} from './db.js';
import {transaction} from './db.js';
import type {Config} from './config.js';
import {dataPath,probe} from './audio.js';
import {uploadStorage} from './upload.js';
import {validateImage} from './video-media.js';
import {prepareVoiceInput} from './voice-input.js';
import {speechDuration} from './talking-photo-media.js';
import {AppError} from './errors.js';

export function talkingPhotoRoutes(db:Db,c:Config) {
  const router=Router();
  const upload=multer({storage:uploadStorage({...c,MAX_TOTAL_MB:30}),limits:{files:2,fileSize:20*1024*1024,fields:3,fieldSize:4000,parts:5},
    fileFilter(_req,file,done){
      const valid=file.fieldname==='image'?['image/jpeg','image/png'].includes(file.mimetype):file.fieldname==='audio'&&(file.mimetype.startsWith('audio/')||file.mimetype==='application/ogg');
      if(!valid)return done(new AppError(422,'Selecione uma foto e um arquivo de áudio válido.'));
      done(null,true);
    },
  }).fields([{name:'image',maxCount:1},{name:'audio',maxCount:1}]);
  router.get('/config',(_req,res)=>res.json({enabled:!!c.REPLICATE_API_TOKEN,maxSeconds:30,maxText:500}));
  router.get('/voices',async(_req,res)=>res.json((await db.query("SELECT elevenlabs_id AS id,name FROM voices WHERE owner_id=$1 AND status='ready' AND elevenlabs_id IS NOT NULL ORDER BY lower(name),id",[res.locals.userId])).rows));
  router.get('/',async(_req,res)=>res.json((await db.query(`SELECT j.id,j.status,j.error,j.warning,j.voice_name,j.kind,j.duration_seconds,j.created_at,
    j.audio_path IS NOT NULL AS has_audio,j.base_path IS NOT NULL AS has_base,
    (v.output_path IS NOT NULL AND v.deleted_at IS NULL) AS has_video
    FROM talking_photo_jobs j LEFT JOIN video_jobs v ON v.id=j.id AND v.owner_id=j.owner_id
    WHERE j.owner_id=$1 AND (v.deleted_at IS NULL) ORDER BY j.created_at DESC LIMIT 20`,[res.locals.userId])).rows));
  router.get('/:id/:asset',async(req,res)=>{
    const asset=z.enum(['audio','base']).parse(req.params.asset),id=z.uuid().parse(req.params.id);
    const job=(await db.query('SELECT audio_path,base_path FROM talking_photo_jobs WHERE id=$1 AND owner_id=$2',[id,res.locals.userId])).rows[0];
    const relative=asset==='audio'?job?.audio_path:job?.base_path;
    if(!relative||!(await stat(dataPath(c,relative)).catch(()=>null))?.isFile()) throw new AppError(404,'Arquivo não disponível.');
    res.type(asset==='audio'?'audio/mpeg':'video/mp4');if(req.query.download==='1')res.attachment(asset==='audio'?'fala-convertida.mp3':'video-sem-sincronizacao.mp4');
    res.sendFile(dataPath(c,relative));
  });
  router.post('/',async(req,res,next)=>{
    try {
      if(!c.REPLICATE_API_TOKEN) throw new AppError(503,'Configure a chave da Replicate no servidor.');
      z.uuid().parse(req.get('idempotency-key'));await mkdir(dataPath(c,'uploads'),{recursive:true});
      upload(req,res,error=>{if(error)return next(error instanceof multer.MulterError?new AppError(413,'Use uma foto de até 10 MB e um áudio de até 20 MB.'):error);void enqueue().catch(next);});
    }catch(error){next(error);}
    async function enqueue() {
      const files=req.files as Record<string,Express.Multer.File[]>,image=files?.image?.[0],audio=files?.audio?.[0];
      let accepted=false,prepared:string|undefined;
      try {
        const body=z.object({kind:z.enum(['text','audio']),voiceId:z.string().regex(/^[\w-]+$/).max(200),text:z.string().trim().min(1).max(500).optional()}).strict().parse(req.body);
        if(!image) throw new AppError(422,'Envie a foto do cenário.');
        if(body.kind==='text'&&(!body.text||audio)||body.kind==='audio'&&(!audio||body.text!==undefined)) throw new AppError(422,'Escolha uma forma de fala: texto ou áudio.');
        await validateImage(c,image.path);
        const fingerprint=createHash('sha256').update(await readFile(image.path)).update(JSON.stringify(body)).update(audio?await readFile(audio.path):'').digest('hex');
        const old=(await db.query('SELECT id,fingerprint FROM talking_photo_jobs WHERE owner_id=$1 AND request_key=$2',[res.locals.userId,req.get('idempotency-key')])).rows[0];
        if(old) {if(old.fingerprint!==fingerprint)throw new AppError(409,'Esta solicitação já foi usada com outros dados.');res.status(202).json({id:old.id});return;}
        const voice=(await db.query("SELECT name FROM voices WHERE owner_id=$1 AND elevenlabs_id=$2 AND status='ready'",[res.locals.userId,body.voiceId])).rows[0];
        if(!voice) throw new AppError(422,'Selecione uma voz clonada disponível nesta conta.');
        if(audio) {
          const raw=await probe(c,audio.path,true);if(raw>30)throw new AppError(422,'O áudio deve ter até 30 segundos.');
          prepared='uploads/'+audio.filename+'.flac';await prepareVoiceInput(c,audio.path,dataPath(c,prepared),{duration:31});
          speechDuration(await probe(c,dataPath(c,prepared)));
        }
        const result=await transaction(db,async client=>{
          await client.query('SELECT pg_advisory_xact_lock(827418)');
          if(!(await client.query('SELECT id FROM users WHERE id=$1 AND active=true AND deleting_at IS NULL FOR UPDATE',[res.locals.userId])).rows.length)throw new AppError(403,'Este acesso foi encerrado.');
          const existing=(await client.query('SELECT id,fingerprint FROM talking_photo_jobs WHERE owner_id=$1 AND request_key=$2',[res.locals.userId,req.get('idempotency-key')])).rows[0];
          if(existing) {if(existing.fingerprint!==fingerprint)throw new AppError(409,'Solicitação já utilizada.');return {id:existing.id,existing:true};}
          const active=(await client.query("SELECT owner_id FROM talking_photo_jobs WHERE status NOT IN ('completed','failed','uncertain')")).rows;
          if(active.some(row=>row.owner_id===res.locals.userId))throw new AppError(409,'Aguarde seu vídeo falante terminar.');
          if(active.length>=c.MAX_VIDEO_JOBS)throw new AppError(429,'Fila de fotos falantes cheia.');
          const id=randomUUID();
          await client.query('INSERT INTO talking_photo_jobs(id,owner_id,request_key,fingerprint,kind,text,voice_id,voice_name,resolution,image_path,input_path) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',[id,res.locals.userId,req.get('idempotency-key'),fingerprint,body.kind,body.text||null,body.voiceId,voice.name,c.KLING_MODE==='pro'?'1080p':'720p','uploads/'+image.filename,prepared||null]);
          return {id,existing:false};
        });
        accepted=!result.existing;res.status(202).json({id:result.id});
      }finally {
        await Promise.all(Object.values(files||{}).flat().filter(file=>!accepted||file!==image).map(file=>rm(file.path,{force:true}).catch(()=>{})));
        if(!accepted&&prepared)await rm(dataPath(c,prepared),{force:true}).catch(()=>{});
      }
    }
  });
  return router;
}
