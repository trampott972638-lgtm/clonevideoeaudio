import {rename,rm,stat} from 'node:fs/promises';
import type {Db} from './db.js';
import {transaction} from './db.js';
import type {Config} from './config.js';
import type {ElevenLabs} from './elevenlabs.js';
import {dataPath,probe} from './audio.js';
import {validateImage,validateResult} from './video-media.js';
import {outputUrl} from './kling.js';
import {AppError} from './errors.js';
import {predictionFailure,safeVideoError} from './video-errors.js';
import {TalkingReplicate,type TalkingProvider} from './talking-photo-provider.js';
import {TALK_MODEL,talkingFiles,speechDuration,syncAudio,measureTalkingSpeech,finishTalkingVideo,cleanupTalking} from './talking-photo-media.js';

type SpeechProvider=Pick<ElevenLabs,'generate'|'convertVoice'>;
const exists=async(c:Config,file:string)=>(await stat(dataPath(c,file)).catch(()=>null))?.isFile()||false;
async function markPaidStage(db:Db,job:any,status:string) {
  await transaction(db,async client=>{
    await client.query('SELECT pg_advisory_xact_lock(827418)');
    if(!(await client.query('SELECT id FROM users WHERE id=$1 AND active=true AND deleting_at IS NULL FOR UPDATE',[job.owner_id])).rows.length)
      throw new AppError(409,'Este acesso foi encerrado. Nenhuma próxima etapa paga será enviada.');
    await client.query('UPDATE talking_photo_jobs SET status=$2 WHERE id=$1',[job.id,status]);
  });
}
async function commitAudio(db:Db,c:Config,job:any) {
  const file=talkingFiles(job.id).audio;
  job.audio_path=file;await db.query('UPDATE talking_photo_jobs SET audio_path=$2 WHERE id=$1',[job.id,file]);
  const duration=await measureTalkingSpeech(c,dataPath(c,file),job.id);job.duration_seconds=duration;
  await db.query("UPDATE talking_photo_jobs SET audio_path=$2,duration_seconds=$3,status='preparing' WHERE id=$1",[job.id,file,duration]);
  job.target_seconds=speechDuration(duration);
  await db.query('UPDATE talking_photo_jobs SET target_seconds=$2 WHERE id=$1',[job.id,job.target_seconds]);
  if(job.kind==='audio'&&job.input_path) {
    const original=await probe(c,dataPath(c,job.input_path));
    if(Math.abs(duration-original)>Math.max(0.3,original*0.01))throw new AppError(422,'A conversão mudou a duração da gravação. O áudio foi preservado; o vídeo não será cobrado para evitar fala cortada.');
  }
}
async function publish(db:Db,c:Config,job:any,source:string,warning:string|null) {
  const files=talkingFiles(job.id),duration=await finishTalkingVideo(c,source,dataPath(c,job.audio_path),job.id,job.duration_seconds);
  await transaction(db,async client=>{
    await client.query(`INSERT INTO video_jobs(id,owner_id,request_key,fingerprint,model,mode,orientation,prompt,video_path,image_path,duration_seconds,status,output_path,output_duration_seconds,warning,replace_voice,voice_id,voice_name,voice_status,finished_at)
      VALUES($1,$2,$1,$3,$4,$5,'video','Foto falante',$6,$7,$8,'completed',$9,$10,$11,true,$12,$13,'ready',now()) ON CONFLICT(id) DO NOTHING`,
    [job.id,job.owner_id,'talking:'+job.id,TALK_MODEL,job.resolution==='1080p'?'pro':'std',files.base,job.image_path,job.target_seconds,files.output,duration,warning,job.voice_id,job.voice_name]);
    await client.query("UPDATE talking_photo_jobs SET status='completed',warning=$2,error=NULL,audio_path=NULL,base_path=NULL,finished_at=now() WHERE id=$1",[job.id,warning]);
  });
  await cleanupTalking(c,job,true);
}

export async function recoverTalkingPhotos(db:Db,c:Config) {
  for(const job of (await db.query("SELECT * FROM talking_photo_jobs WHERE status='audio_submitting'")).rows) {
    try {
      if(!await exists(c,talkingFiles(job.id).audio))throw new Error('No committed audio');
      await commitAudio(db,c,job);
    }catch {
      await db.query("UPDATE talking_photo_jobs SET status='uncertain',error='A etapa de voz foi interrompida. Confira a ElevenLabs antes de criar outro pedido.',finished_at=now() WHERE id=$1",[job.id]);
    }
  }
  await db.query("UPDATE talking_photo_jobs SET status='pending' WHERE status='preparing'");
  for(const stage of ['video','sync']) {
    await db.query(`UPDATE talking_photo_jobs SET status='${stage}_processing' WHERE status='${stage}_submitting' AND ${stage}_id IS NOT NULL`);
    await db.query(`UPDATE talking_photo_jobs SET status='uncertain',error='Envio sem confirmação na Replicate. A etapa não será reenviada automaticamente.',finished_at=now() WHERE status='${stage}_submitting' AND ${stage}_id IS NULL`);
  }
  for(const job of (await db.query("SELECT * FROM talking_photo_jobs WHERE status IN ('completed','failed','uncertain')")).rows)await cleanupTalking(c,job);
}

export async function talkingPhotoTick(db:Db,c:Config,remote:TalkingProvider,speech:SpeechProvider,allowed:(owner:string,voice:string)=>Promise<void>) {
  const jobs=(await db.query("SELECT t.* FROM talking_photo_jobs t JOIN users u ON u.id=t.owner_id WHERE t.status IN ('pending','video_processing','video_downloading','sync_processing','sync_downloading') AND t.next_poll_at<=now() AND (t.status<>'pending' OR (u.active=true AND u.deleting_at IS NULL)) ORDER BY t.created_at LIMIT 5")).rows;
  for(const job of jobs) {
    let phase=job.status;
    const files=talkingFiles(job.id),secrets=[c.REPLICATE_API_TOKEN,c.ELEVENLABS_API_KEY,c.OPENROUTER_API_KEY];
    try {
      if(phase==='pending') {
        const claimed=await transaction(db,async client=>{
          await client.query('SELECT pg_advisory_xact_lock(827418)');
          return (await client.query("UPDATE talking_photo_jobs SET status='preparing' WHERE id=$1 AND status='pending' AND EXISTS(SELECT 1 FROM users WHERE id=talking_photo_jobs.owner_id AND active=true AND deleting_at IS NULL) RETURNING id",[job.id])).rows.length;
        });
        if(!claimed)continue;phase='preparing';
        if(!job.audio_path) {
          if(!(await db.query("SELECT id FROM voices WHERE owner_id=$1 AND elevenlabs_id=$2 AND status='ready'",[job.owner_id,job.voice_id])).rows.length)throw new AppError(422,'A voz clonada não está mais disponível para este acesso.');
          await allowed(job.owner_id,job.voice_id);
          // Never retry an unconfirmed paid voice request, even after restart.
          await rm(dataPath(c,files.audioPart),{force:true});
          await markPaidStage(db,job,'audio_submitting');phase='audio_submitting';
          if(job.kind==='text') await speech.generate(job.voice_id,job.text,dataPath(c,files.audioPart),true,'v2');
          else await speech.convertVoice(job.voice_id,dataPath(c,job.input_path),dataPath(c,files.audioPart));
          await probe(c,dataPath(c,files.audioPart));await rename(dataPath(c,files.audioPart),dataPath(c,files.audio));
          await commitAudio(db,c,job);phase='preparing';
        } else await commitAudio(db,c,job);
        speechDuration(job.duration_seconds);
        if(!job.base_path) {
          const type=await validateImage(c,dataPath(c,job.image_path));
          const image=await remote.upload(dataPath(c,job.image_path),'scene.'+type.extension,type.mime);
          await markPaidStage(db,job,'video_submitting');phase='video_submitting';
          const result=await remote.animate(image,job.target_seconds,job.resolution);job.video_id=result.id;
          await db.query("UPDATE talking_photo_jobs SET status='video_processing',video_id=$2,attempts=0,next_poll_at=now(),error=NULL WHERE id=$1",[job.id,result.id]);phase='video_processing';
        } else {
          const duration=await validateResult(c,dataPath(c,job.base_path));
          if(duration+0.05<job.duration_seconds)throw new AppError(422,'O Kling retornou um vídeo menor que a fala. Nenhuma sincronização foi cobrada; os arquivos recebidos foram preservados.');
          // Only pad silence; never loop/reverse video, accelerate or cut speech.
          const wav=await syncAudio(c,dataPath(c,job.audio_path),job.id,Math.max(duration,job.duration_seconds),job.duration_seconds);
          const video=await remote.upload(dataPath(c,job.base_path),'animation.mp4','video/mp4');
          const audio=await remote.upload(wav,'speech.wav','audio/wav');
          await markPaidStage(db,job,'sync_submitting');phase='sync_submitting';
          const result=await remote.sync(video,audio);job.sync_id=result.id;
          await db.query("UPDATE talking_photo_jobs SET status='sync_processing',sync_id=$2,attempts=0,next_poll_at=now(),error=NULL WHERE id=$1",[job.id,result.id]);phase='sync_processing';
        }
      }
      if(phase==='video_processing'||phase==='sync_processing') {
        const stage=phase==='video_processing'?'video':'sync',id=job[stage+'_id'];
        const result=await remote.get(id);
        if(result.id!==id)throw new AppError(502,'ID de acompanhamento inválido na Replicate.');
        if(['failed','canceled'].includes(result.status))throw new AppError(422,predictionFailure(result,secrets));
        if(result.status!=='succeeded') {
          if(!['starting','processing'].includes(result.status))throw new AppError(503,'Status de acompanhamento desconhecido na Replicate.');
          await db.query("UPDATE talking_photo_jobs SET next_poll_at=now()+interval '8 seconds',attempts=0 WHERE id=$1",[job.id]);continue;
        }
        job[stage+'_url']=outputUrl(result.output);phase=stage+'_downloading';
        await db.query(`UPDATE talking_photo_jobs SET status=$2,${stage}_url=$3,attempts=0,error=NULL WHERE id=$1`,[job.id,phase,job[stage+'_url']]);
      }
      if(phase==='video_downloading') {
        if(!await exists(c,files.base)) {
          await remote.download(job.video_url,dataPath(c,files.basePart));await validateResult(c,dataPath(c,files.basePart));
          await rename(dataPath(c,files.basePart),dataPath(c,files.base));
        }
        await db.query("UPDATE talking_photo_jobs SET status='pending',base_path=$2,attempts=0,next_poll_at=now() WHERE id=$1",[job.id,files.base]);
      }
      if(phase==='sync_downloading') {
        // A crash after local commit must recover the final file, not pay again.
        if(await exists(c,files.output)) await publish(db,c,job,dataPath(c,files.output),null);
        else {await remote.download(job.sync_url,dataPath(c,files.sync));await publish(db,c,job,dataPath(c,files.sync),null);}
      }
    }catch(error) {
      const cause=error instanceof AppError?error:null;
      const paid=['audio_submitting','video_submitting','sync_submitting'].includes(phase);
      if(!paid&&(!cause||cause.status>=500||cause.status===429)&&job.attempts<24) {
        await db.query("UPDATE talking_photo_jobs SET status=$2,attempts=attempts+1,error='Conexão interrompida. Retomando a mesma etapa, sem nova geração.',next_poll_at=now()+interval '30 seconds' WHERE id=$1",[job.id,phase==='preparing'?'pending':phase]);continue;
      }
      const detail=safeVideoError(cause?.message,secrets)||'Operação interrompida. Confira o consumo antes de repetir.';
      const message=`${detail} Etapa: ${phase}.${job.video_id?' ID do vídeo: '+job.video_id+'.':''}${job.sync_id?' ID da sincronização: '+job.sync_id+'.':''} Nenhum reenvio automático foi feito.`;
      // Preserve an already-paid animation if the optional lipsync stage fails.
      if(job.base_path&&job.audio_path) {
        try {await publish(db,c,job,dataPath(c,job.base_path),'Sincronização labial não concluída. Este vídeo usa a fala escolhida, sem ajuste labial. '+message);continue;}catch {/* Keep audio and animation separately if they cannot be combined. */}
      }
      const uncertain=paid&&(!cause||cause.uncertain);
      await db.query('UPDATE talking_photo_jobs SET status=$2,error=$3,finished_at=now() WHERE id=$1',[job.id,uncertain?'uncertain':'failed',message]);
      await cleanupTalking(c,job);
    }
  }
}

export function startTalkingPhotoWorker(db:Db,c:Config,speech:SpeechProvider,allowed:(owner:string,voice:string)=>Promise<void>) {
  let stopped=false,wake:(()=>void)|undefined;
  const pause=()=>new Promise<void>(resolve=>{const timer=setTimeout(()=>{wake=undefined;resolve();},2000);wake=()=>{clearTimeout(timer);resolve();};});
  const done=(async()=>{
    if(!c.REPLICATE_API_TOKEN)return;
    const remote=new TalkingReplicate(c.REPLICATE_API_TOKEN);
    while(!stopped) {
      const client=await db.connect();let disconnected=false;const onError=()=>{disconnected=true;};client.on('error',onError);
      try {
        if((await client.query('SELECT pg_try_advisory_lock(827432) AS acquired')).rows[0]?.acquired) {
          const locked:Db={query:client.query.bind(client),connect:async()=>({query:client.query.bind(client),release(){}}) as import('pg').PoolClient};
          await recoverTalkingPhotos(locked,c);
          while(!stopped&&!disconnected){await talkingPhotoTick(locked,c,remote,speech,allowed);if(!stopped)await pause();}
          if(disconnected)throw new Error('Talking photo worker lost its database lock.');
          await client.query('SELECT pg_advisory_unlock(827432)');
        }
      }finally{client.removeListener('error',onError);client.release();}
      if(!stopped)await pause();
    }
  })();return {done,stop(){stopped=true;wake?.();}};
}
