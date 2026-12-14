import React,{useEffect,useRef,useState} from 'react';
import {api,ApiError} from './api';
import {SavedVideo} from './saved-video';
import {prepareRecording} from './recording-quality';

function TalkingRecorder({disabled,onReady,onLocked}:{disabled:boolean;onReady:(file:File)=>void;onLocked:(value:boolean)=>void}) {
  const [recording,setRecording]=useState(false),[preparing,setPreparing]=useState(false),[seconds,setSeconds]=useState(0),[error,setError]=useState('');
  const recorder=useRef<MediaRecorder|null>(null),stream=useRef<MediaStream|null>(null),alive=useRef(true),controller=useRef<AbortController|null>(null),started=useRef(0);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;controller.current?.abort();if(recorder.current){recorder.current.onstop=null;if(recorder.current.state!=='inactive')recorder.current.stop();}stream.current?.getTracks().forEach(track=>track.stop());};},[]);
  useEffect(()=>{
    if(!recording)return;
    const timer=setInterval(()=>{const value=(Date.now()-started.current)/1000;setSeconds(Math.min(30,value));if(value>=29.5&&recorder.current?.state==='recording')recorder.current.stop();},200);
    return()=>clearInterval(timer);
  },[recording]);
  const start=async()=>{
    if(disabled||preparing||recording)return;setError('');setPreparing(true);onLocked(true);
    try {
      if(!navigator.mediaDevices?.getUserMedia||typeof MediaRecorder==='undefined')throw new Error('Microfone indisponível. Use Enviar arquivo ou abra o site em HTTPS.');
      const media=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:false,noiseSuppression:false,autoGainControl:false,channelCount:{ideal:1},sampleRate:{ideal:48000}}});
      if(!alive.current){media.getTracks().forEach(track=>track.stop());return;}
      stream.current=media;
      const mimeType=['audio/webm;codecs=opus','audio/mp4','audio/ogg;codecs=opus'].find(type=>MediaRecorder.isTypeSupported(type));
      const rec=new MediaRecorder(media,{...(mimeType?{mimeType}:{}),audioBitsPerSecond:256000});recorder.current=rec;
      const chunks:Blob[]=[];let size=0;
      rec.ondataavailable=event=>{if(event.data.size){chunks.push(event.data);size+=event.data.size;if(size>19*1024*1024&&rec.state==='recording')rec.stop();}};
      rec.onstop=async()=>{
        media.getTracks().forEach(track=>track.stop());if(!alive.current)return;setRecording(false);setPreparing(true);
        const abort=new AbortController();controller.current=abort;
        try {
          const blob=new Blob(chunks,{type:rec.mimeType||'audio/webm'});
          const prepared=await prepareRecording(blob,{maxBytes:20*1024*1024,durationHint:(Date.now()-started.current)/1000,signal:abort.signal});
          if(prepared.duration>30)throw new Error('A gravação excedeu 30 segundos. Grave uma fala um pouco menor.');
          if(alive.current&&!abort.signal.aborted)onReady(new File([prepared.blob],'gravacao.wav',{type:prepared.blob.type}));
        }catch(e){if(alive.current)setError((e as Error).message||'Não foi possível preparar a gravação.');}
        finally{if(alive.current){setPreparing(false);onLocked(false);}}
      };
      rec.onerror=()=>{media.getTracks().forEach(track=>track.stop());if(alive.current){setRecording(false);setPreparing(false);onLocked(false);setError('A gravação foi interrompida.');}};
      started.current=Date.now();setSeconds(0);rec.start(200);setRecording(true);setPreparing(false);
    }catch(e){stream.current?.getTracks().forEach(track=>track.stop());if(alive.current){setError((e as Error).message||'Não foi possível acessar o microfone.');setPreparing(false);onLocked(false);}}
  };
  return <div className="talking-recorder">
    <button type="button" className="button secondary" disabled={disabled||preparing} onClick={()=>{if(recording){if(recorder.current?.state==='recording')recorder.current.stop();}else void start();}}>{preparing?'Preparando áudio…':recording?'Parar gravação':'Gravar agora'}</button>
    {recording&&<span role="status">Gravando · {Math.floor(seconds)} s</span>}
    {error&&<p className="inline-error" role="alert">{error}</p>}
  </div>;
}

type TalkJob={id:string;status:string;error:string|null;warning:string|null;voice_name:string;has_video:boolean;has_audio:boolean;has_base:boolean};
const terminal=(job:TalkJob)=>['completed','failed','uncertain'].includes(job.status);
const labels:Record<string,string>={pending:'Na fila',preparing:'Preparando arquivos',audio_submitting:'Criando a fala',video_submitting:'Iniciando animação',video_processing:'Animando a foto',video_downloading:'Salvando animação',sync_submitting:'Iniciando sincronização',sync_processing:'Sincronizando a boca',sync_downloading:'Salvando vídeo final',completed:'Vídeo pronto',failed:'Não foi possível concluir',uncertain:'Confira o consumo antes de repetir'};

export function TalkingPhoto({onSessionExpired}:{onSessionExpired:()=>void}) {
  const [mode,setMode]=useState<'text'|'record'|'upload'>('text'),[image,setImage]=useState<File|null>(null),[audio,setAudio]=useState<File|null>(null),[text,setText]=useState(''),[voice,setVoice]=useState('');
  const [voices,setVoices]=useState<{id:string;name:string}[]>([]),[jobs,setJobs]=useState<TalkJob[]>([]),[enabled,setEnabled]=useState(false),[loaded,setLoaded]=useState(false);
  const [busy,setBusy]=useState(false),[locked,setLocked]=useState(false),[error,setError]=useState(''),[formVersion,setFormVersion]=useState(0),[audioUrl,setAudioUrl]=useState('');
  const alive=useRef(true),inFlight=useRef(false),key=useRef(crypto.randomUUID()),revision=useRef(0);
  const expire=useRef(onSessionExpired);expire.current=onSessionExpired;
  const report=(e:unknown)=>{if(!alive.current)return;if(e instanceof ApiError&&[401,403].includes(e.status))expire.current();else setError((e as Error).message);};
  const changed=()=>{key.current=crypto.randomUUID();setError('');};
  useEffect(()=>{
    alive.current=true;let timer:ReturnType<typeof setTimeout>;
    void api<{id:string;name:string}[]>('/talking-photos/voices').then(value=>{if(alive.current)setVoices(value);}).catch(report);
    const poll=async()=>{
      const previous=revision.current;
      try {const [config,list]=await Promise.all([api<{enabled:boolean}>('/talking-photos/config'),api<TalkJob[]>('/talking-photos')]);if(alive.current&&previous===revision.current){setEnabled(config.enabled);setJobs(list);setLoaded(true);}}
      catch(e){report(e);if(e instanceof ApiError&&[401,403].includes(e.status))return;}
      if(alive.current)timer=setTimeout(poll,3000);
    };void poll();return()=>{alive.current=false;clearTimeout(timer);};
  },[]);
  useEffect(()=>{if(!audio){setAudioUrl('');return;}const url=URL.createObjectURL(audio);setAudioUrl(url);return()=>URL.revokeObjectURL(url);},[audio]);
  const pending=jobs.some(job=>!terminal(job)),disabled=busy||pending;
  const submit=async(event:React.FormEvent)=>{
    event.preventDefault();if(!image||!voice||inFlight.current||disabled||locked)return;
    if(mode==='text'&&!text.trim()||mode!=='text'&&!audio){setError('Informe a fala ou selecione um áudio.');return;}
    if(image.size>10*1024*1024||(audio?.size||0)>20*1024*1024){setError('A foto deve ter até 10 MB e o áudio até 20 MB.');return;}
    setBusy(true);inFlight.current=true;setError('');
    try {
      const body=new FormData();body.set('image',image);body.set('voiceId',voice);body.set('kind',mode==='text'?'text':'audio');
      if(mode==='text')body.set('text',text);else body.set('audio',audio!);
      const result=await api<{id:string}>('/talking-photos',{method:'POST',body},key.current);
      if(!alive.current)return;
      revision.current++;setJobs(previous=>[{id:result.id,status:'pending',error:null,warning:null,voice_name:voices.find(v=>v.id===voice)?.name||'',has_video:false,has_audio:false,has_base:false},...previous.filter(job=>job.id!==result.id)]);
      setImage(null);setAudio(null);setText('');setFormVersion(value=>value+1);key.current=crypto.randomUUID();
    }catch(e){report(e);}finally{inFlight.current=false;if(alive.current)setBusy(false);}
  };
  return <section className="video-panel talking-photo-panel">
    <div className="page-heading"><h1>Foto falante</h1></div>
    <form key={formVersion} className="video-form" onSubmit={submit} aria-busy={busy}>
      <p className="video-help">Até 30 segundos. O fluxo cobra voz, animação e sincronização labial.</p>
      <fieldset disabled={disabled||locked} className="talking-inputs">
        <label htmlFor="talking-image">Foto do cenário</label>
        <input id="talking-image" type="file" required accept="image/jpeg,image/png,.jpg,.jpeg,.png" onChange={e=>{setImage(e.target.files?.[0]||null);changed();}}/>
        <p className="video-help">Use uma foto com apenas uma pessoa, rosto e boca visíveis.</p>
        <label>Como deseja criar a fala?</label>
        <div className="talking-mode" role="group" aria-label="Forma de criar a fala">
          {([['text','Escrever texto'],['record','Gravar áudio'],['upload','Enviar arquivo']] as const).map(([value,label])=><button type="button" key={value} className={'button secondary'+(mode===value?' is-active':'')} aria-pressed={mode===value} onClick={()=>{setMode(value);setAudio(null);changed();}}>{label}</button>)}
        </div>
        {mode==='text'&&<><label htmlFor="talking-text">O que a pessoa vai falar?</label><textarea id="talking-text" rows={4} required maxLength={500} value={text} onChange={e=>{setText(e.target.value);changed();}}/></>}
        {mode==='upload'&&<><label htmlFor="talking-audio">Arquivo de áudio</label><input id="talking-audio" type="file" required accept="audio/*,.mp3,.wav,.m4a,.ogg,.flac,.webm" onChange={e=>{setAudio(e.target.files?.[0]||null);changed();}}/></>}
        <label htmlFor="talking-voice">Voz clonada</label>
        <select id="talking-voice" required value={voice} onChange={e=>{setVoice(e.target.value);changed();}}><option value="">Escolha a voz</option>{voices.map(v=><option key={v.id} value={v.id}>{v.name}</option>)}</select>
      </fieldset>
      {mode==='record'&&<TalkingRecorder disabled={disabled} onLocked={setLocked} onReady={file=>{setAudio(file);changed();}}/>}
      {audioUrl&&<audio className="talking-audio-preview" controls src={audioUrl} aria-label="Sua fala"/>}
      {loaded&&!voices.length&&<p className="video-help">Nenhuma voz clonada disponível nesta conta.</p>}
      {loaded&&!enabled&&<p className="inline-error">Configure a chave da Replicate no servidor.</p>}
      {error&&<p className="inline-error" role="alert">{error}</p>}
      <button type="submit" className="button primary" disabled={!loaded||!enabled||disabled||locked||!image||!voice||(mode!=='text'&&!audio)}>{busy?'Enviando…':'Criar vídeo falante'}</button>
    </form>
    <div className="environment-results" aria-live="polite">{jobs.map(job=><article className="video-result" key={job.id}>
      <p className="video-status">{labels[job.status]||job.status}</p>
      {job.error&&<p className="inline-error" role="alert">{job.error}</p>}
      {job.warning&&<p className="video-warning">{job.warning}</p>}
      {job.has_video&&<SavedVideo id={job.id} onSessionExpired={onSessionExpired} onDeleted={()=>{revision.current++;setJobs(previous=>previous.filter(item=>item.id!==job.id));}}/>}
      {terminal(job)&&job.has_audio&&<a className="button secondary" href={`/api/talking-photos/${job.id}/audio?download=1`}>Baixar fala convertida</a>}
      {terminal(job)&&job.has_base&&!job.has_video&&<a className="button secondary" href={`/api/talking-photos/${job.id}/base?download=1`}>Baixar animação recebida</a>}
    </article>)}</div>
  </section>;
}
