import {Router} from 'express';
import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {transaction,type Db} from './db.js';
import type {Config} from './config.js';
import {AppError} from './errors.js';

// Both the display and the atomic deletion admission use the same busy check.
const inUse=`EXISTS(SELECT 1 FROM jobs j WHERE j.voice_id=v.id AND j.status IN ('pending','processing'))
 OR EXISTS(SELECT 1 FROM talking_photo_jobs t WHERE t.owner_id=v.owner_id AND t.voice_id=v.elevenlabs_id AND t.status NOT IN ('completed','failed','uncertain'))
 OR EXISTS(SELECT 1 FROM video_jobs t WHERE t.owner_id=v.owner_id AND t.voice_id=v.elevenlabs_id AND t.status NOT IN ('completed','failed','uncertain'))
 OR EXISTS(SELECT 1 FROM zap_recordings t WHERE t.owner_id=v.owner_id AND t.voice_id=v.elevenlabs_id AND t.status IN ('pending','processing'))
 OR EXISTS(SELECT 1 FROM zap_messages t WHERE t.owner_id=v.owner_id AND t.voice_id=v.elevenlabs_id AND t.status IN ('pending','processing'))
 OR EXISTS(SELECT 1 FROM zap_previews t WHERE t.owner_id=v.owner_id AND t.voice_id=v.elevenlabs_id AND t.status='processing')`;

export function adminVoiceRoutes(db:Db,c:Config,hasPreviewWork:(owner:string)=>boolean){
  const router=Router();
  router.get('/users/:id/voices',async(req,res)=>{
    const owner=z.uuid().parse(req.params.id);
    const user=(await db.query(`SELECT u.id,u.username,u.active,u.deleting_at,
      (SELECT count(*)::int FROM voices v WHERE v.owner_id=u.id AND v.elevenlabs_id IS NOT NULL AND v.status IN ('ready','verification','deleting','uncertain')) AS cloned_count,
      (SELECT COALESCE(sum(COALESCE(
        (SELECT CASE WHEN jsonb_typeof(j.payload->'duration_seconds')='number' THEN (j.payload->>'duration_seconds')::double precision END
         FROM jobs j WHERE j.voice_id=v.id AND j.kind='clone' AND j.status='completed' ORDER BY j.created_at DESC LIMIT 1),
        CASE WHEN v.elevenlabs_id IS NOT NULL AND v.status<>'failed' THEN v.duration_seconds END,0)),0)
       FROM voices v WHERE v.owner_id=u.id) AS total_clone_seconds,
      (SELECT count(*)::int FROM jobs j JOIN voices v ON v.id=j.voice_id WHERE v.owner_id=u.id AND j.kind='generate' AND j.status='completed') AS generated_count,
      (SELECT COALESCE(sum(j.duration_seconds),0) FROM jobs j JOIN voices v ON v.id=j.voice_id WHERE v.owner_id=u.id AND j.kind='generate' AND j.status='completed') AS total_generated_seconds
      FROM users u WHERE u.id=$1`,[owner])).rows[0];
    if(!user)throw new AppError(404,'Acesso não encontrado.');
    const voices=(await db.query(`SELECT v.id,v.name,v.status,v.created_at,v.duration_seconds,
      (SELECT count(*)::int FROM voice_samples s WHERE s.voice_id=v.id) AS sample_count,
      (SELECT j.error FROM jobs j WHERE j.voice_id=v.id AND j.kind='delete' ORDER BY j.created_at DESC LIMIT 1) AS delete_error,
      v.status NOT IN ('pending','deleting','uncertain') AND NOT (${inUse}) AS can_delete
      FROM voices v WHERE v.owner_id=$1 AND v.status<>'deleted' ORDER BY v.created_at DESC,v.id`,[owner])).rows;
    if(user.deleting_at||hasPreviewWork(owner))for(const voice of voices)voice.can_delete=false;
    res.json({user,voices});
  });
  router.post('/users/:id/voices/delete',async(req,res)=>{
    const owner=z.uuid().parse(req.params.id),key=z.uuid().parse(req.get('idempotency-key'));
    const {voiceIds}=z.object({voiceIds:z.array(z.uuid()).min(1).max(100).refine(ids=>new Set(ids).size===ids.length)}).strict().parse(req.body);
    const fingerprint=createHash('sha256').update(JSON.stringify({owner,voiceIds:[...voiceIds].sort()})).digest('hex');
    const result=await transaction(db,async client=>{
      await client.query('SELECT pg_advisory_xact_lock(827418)');
      const user=(await client.query('SELECT id,deleting_at FROM users WHERE id=$1 FOR UPDATE',[owner])).rows[0];
      if(!user)throw new AppError(404,'Acesso não encontrado.');
      if(user.deleting_at)throw new AppError(409,'A exclusão deste usuário está em andamento.');
      const old=(await client.query(`SELECT j.id,j.kind,j.voice_id,j.fingerprint,v.owner_id FROM jobs j JOIN voices v ON v.id=j.voice_id
        WHERE j.request_key=$1 OR (j.kind='delete' AND j.payload->>'adminDeleteKey'=$1::text)`,[key])).rows;
      if(old.length){
        if(old.length!==voiceIds.length||old.some(j=>j.kind!=='delete'||j.owner_id!==owner||j.fingerprint!==fingerprint||!voiceIds.includes(j.voice_id)))
          throw new AppError(409,'Esta solicitação já foi utilizada com outra seleção.');
        return {queued:old.length,existing:true};
      }
      const voices=(await client.query(`SELECT v.*,(${inUse}) AS in_use FROM voices v WHERE v.owner_id=$1 AND v.id=ANY($2::uuid[]) AND v.status<>'deleted' ORDER BY v.id FOR UPDATE OF v`,[owner,voiceIds])).rows;
      if(voices.length!==voiceIds.length)throw new AppError(404,'Uma das vozes selecionadas não pertence a este usuário ou já foi excluída.');
      if(hasPreviewWork(owner)||voices.some(v=>v.in_use||['pending','deleting','uncertain'].includes(v.status)))
        throw new AppError(409,'Aguarde as operações das vozes selecionadas terminarem ou confira as operações incertas antes de excluir.');
      const pending=(await client.query("SELECT count(*)::int AS n FROM jobs WHERE status IN ('pending','processing')")).rows[0].n;
      if(pending+voices.length>c.MAX_PENDING_JOBS)throw new AppError(429,'A fila não comporta esta seleção agora. Selecione menos vozes ou aguarde os trabalhos terminarem.');
      for(const [i,voice] of voices.entries()){
        await client.query("UPDATE voices SET status='deleting' WHERE id=$1",[voice.id]);
        await client.query("INSERT INTO jobs(id,kind,voice_id,payload,request_key,fingerprint) VALUES($1,'delete',$2,$3,$4,$5)",
          [randomUUID(),voice.id,JSON.stringify({previousStatus:voice.status,adminDeleteKey:key}),i===0?key:randomUUID(),fingerprint]);
      }
      return {queued:voices.length,existing:false};
    });
    res.status(202).json(result);
  });
  return router;
}
