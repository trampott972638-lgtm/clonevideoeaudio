import React, { useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api';
import { LoaderCircle } from './icons';
import { VideoVoiceControls, type VideoVoiceSettings } from './video-voice-controls';
import { SavedVideo } from './saved-video';

type VideoJob = { id: string; status: string; error: string | null; warning?: string | null; has_video: boolean; created_at: string; replace_voice?: boolean; voice_status?: string; voice_name?: string | null; model?:string; remote_id?:string|null };
type Limits = { enabled: boolean; faceReferencesEnabled?:boolean; maxVideoMB: number; maxImageMB: number; minSeconds: number; maxSeconds: number; referenceMaxSeconds?:number };
const faceInputs=[['face_front','De frente, séria'],['face_smile','De frente, sorrindo'],['face_left','Lado esquerdo'],['face_right','Lado direito']] as const;
const active = (job: VideoJob) => ['pending','preparing','submitting','processing','downloading'].includes(job.status);
const labels: Record<string, string> = { pending: 'Na fila', preparing: 'Enviando para o Kling…', submitting: 'Iniciando geração…', processing: 'Criando seu vídeo…', downloading: 'Salvando seu vídeo…', completed: 'Vídeo pronto', failed: 'Não foi possível criar o vídeo', uncertain: 'Confira a geração na Replicate' };

export function VideoPanel({ onSessionExpired }: { onSessionExpired: () => void }) {
  const [limits, setLimits] = useState<Limits | null>(null);
  const [jobs, setJobs] = useState<VideoJob[]>([]);
  const [voiceSettings,setVoiceSettings] = useState<VideoVoiceSettings | null>(null);
  const [video, setVideo] = useState<File | null>(null), [image, setImage] = useState<File | null>(null);
  const [busy, setBusy] = useState(false), [loaded, setLoaded] = useState(false), [error, setError] = useState('');
  const [pollError, setPollError] = useState('');
  const [diagnosing,setDiagnosing]=useState(false);
  const [useFaces,setUseFaces]=useState(false),[faces,setFaces]=useState<Record<string,File>>({});
  const requestKey = useRef(crypto.randomUUID());
  const inFlight = useRef(false);
  const alive = useRef(true);
  const revision = useRef(0);
  const form = useRef<HTMLFormElement>(null);
  const requestRevision=() => {requestKey.current=crypto.randomUUID();setError('');};
  useEffect(() => { requestKey.current = crypto.randomUUID(); },[voiceSettings?.enabled,voiceSettings?.voiceId]);
  useEffect(() => {
    alive.current = true;
    let stopped = false, failures = 0;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const currentRevision = revision.current;
      try {
        const [settings, list] = await Promise.all([api<Limits>('/videos/config'), api<VideoJob[]>('/videos')]);
        if (stopped) return;
        if (currentRevision === revision.current) { setLimits(settings); setJobs(list); }
        setLoaded(true); setPollError(''); failures = 0;
      } catch (e) {
        if (stopped) return;
        if (e instanceof ApiError && [401,403].includes(e.status)) { onSessionExpired(); return; }
        failures++; setPollError((e as Error).message);
      }
      if (!stopped) timer = setTimeout(poll, Math.min(30000, 5000 * 2 ** Math.min(failures, 3)));
    };
    void poll();
    return () => { stopped = true; alive.current = false; clearTimeout(timer); };
  }, [onSessionExpired]);

  const latest = jobs[0];
  const pending = jobs.some(active);
  const refreshDiagnostic=async()=>{
    if(!latest||diagnosing) return;
    const id=latest.id;setDiagnosing(true);setError('');
    try {
      const result=await api<{error:string}>('/videos/'+id+'/diagnostic',{method:'POST'});
      if(!alive.current) return;
      revision.current++;
      setJobs(previous=>previous.map(job=>job.id===id?{...job,error:result.error}:job));
    } catch(e) {
      if(!alive.current) return;
      if(e instanceof ApiError&&[401,403].includes(e.status)) onSessionExpired();
      else setError((e as Error).message);
    } finally {if(alive.current) setDiagnosing(false);}
  };
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!video || !image || inFlight.current || pending) return;
    setError('');
    if (video.size > 100 * 1024 * 1024 || image.size > 10 * 1024 * 1024) {
      setError('Envie um vídeo de até 100 MB e uma imagem de até 10 MB.'); return;
    }
    if(useFaces) {
      if(!limits?.faceReferencesEnabled) {setError('As referências faciais aguardam ativação.');return;}
      if(!faces.face_front||Object.keys(faces).length<2) {setError('Envie a foto frontal séria e pelo menos mais uma referência do rosto.');return;}
      if(Object.values(faces).some(file=>file.size>10*1024*1024||!['image/jpeg','image/png'].includes(file.type))) {setError('As fotos do rosto devem ser JPG ou PNG de até 10 MB cada.');return;}
    }
    inFlight.current = true; setBusy(true);
    try {
      const payload = new FormData(); payload.set('video', video); payload.set('image', image);
      if(useFaces) for(const [name] of faceInputs) if(faces[name]) payload.set(name,faces[name]);
      payload.set('replaceVoice',voiceSettings?.enabled ? '1' : '0');
      if (voiceSettings?.enabled && voiceSettings.voiceId) payload.set('voiceId',voiceSettings.voiceId);
      await api('/videos', { method: 'POST', body: payload }, requestKey.current);
      if (!alive.current) return;
      // The server has accepted ownership of the files; keep the job visible even
      // if the following refresh is interrupted. Never automatically re-submit.
      requestKey.current = crypto.randomUUID();
      revision.current++;
      setVideo(null); setImage(null);setFaces({});setUseFaces(false); form.current?.reset();
      const list = await api<VideoJob[]>('/videos');
      if (alive.current) setJobs(list);
    } catch (e) {
      if (!alive.current) return;
      if (e instanceof ApiError && [401,403].includes(e.status)) onSessionExpired();
      else setError((e as Error).message);
    } finally {
      inFlight.current = false;
      if (alive.current) setBusy(false);
    }
  };
  return <section className="video-panel">
    <div className="page-heading reference-heading"><h1>Criar vídeo</h1>
      <button type="button" className={'button reference-toggle'+(useFaces?' is-active':'')} aria-pressed={useFaces} aria-expanded={useFaces} aria-controls="video-references" disabled={!limits?.faceReferencesEnabled||busy||pending}
        onClick={()=>{setUseFaces(previous=>!previous);setFaces({});requestRevision();}}>
        {useFaces?'Desativar referências':'Ativar referências'}
      </button>
    </div>
    <VideoVoiceControls disabled={busy || pending} onChange={setVoiceSettings} onSessionExpired={onSessionExpired} />
    <form className="video-form" ref={form} onSubmit={submit} aria-busy={busy}>
      <p className="video-help">O vídeo fornece os movimentos. A imagem define o personagem, a roupa e o cenário.</p>
      <label htmlFor="original-video">Vídeo original</label>
      <input id="original-video" type="file" accept="video/mp4,video/quicktime,.mp4,.mov" required disabled={busy || pending}
        onChange={event => { setVideo(event.target.files?.[0] || null); requestKey.current = crypto.randomUUID(); setError(''); }} />
      <label htmlFor="reference-image">Imagem de referência</label>
      <input id="reference-image" type="file" accept="image/jpeg,image/png,.jpg,.jpeg,.png" required disabled={busy || pending}
        onChange={event => { setImage(event.target.files?.[0] || null); requestKey.current = crypto.randomUUID(); setError(''); }} />
      <p className="video-help">Use um enquadramento parecido com o vídeo.</p>
      {useFaces&&<fieldset className="video-face-references" id="video-references" disabled={busy||pending}>
        <legend>Referências do rosto</legend>
          <p className="video-help">Kling 4.0 · custo maior na Replicate.</p>
          <p className="video-help">Use a frontal séria e outra foto da mesma pessoa.</p>
          <div className="video-face-grid">{faceInputs.map(([name,label])=><div className="video-face-input" key={name}>
            <label htmlFor={name}>{label}{name==='face_front'?' *':''}</label>
            <input id={name} type="file" accept="image/jpeg,image/png,.jpg,.jpeg,.png" required={name==='face_front'}
              onChange={e=>{const file=e.target.files?.[0];setFaces(previous=>{const next={...previous};if(file)next[name]=file;else delete next[name];return next;});requestRevision();}}/>
          </div>)}</div>
      </fieldset>}
      {loaded && !limits?.enabled && <p className="inline-error" role="status">A criação de vídeos aguarda a configuração da chave no servidor.</p>}
      {error && <p className="inline-error" role="alert">{error}</p>}
      {pollError && <p className="inline-error" role="alert">{pollError}</p>}
      <button className="button primary" type="submit" disabled={!loaded || !voiceSettings || !limits?.enabled || !video || !image || busy || pending}>
        {busy && <LoaderCircle className="spin" size={20} />}{busy ? 'Enviando…' : 'Criar vídeo'}
      </button>
    </form>
    {latest && <div className="video-result" aria-live="polite">
      <p className={'video-status ' + latest.status}>{active(latest) && <LoaderCircle className="spin" size={20} />}{latest.status === 'uncertain' && latest.voice_status === 'uncertain' ? 'Confira a conversão na ElevenLabs' : latest.status === 'preparing' && latest.voice_status === 'converting' ? 'Trocando a voz do vídeo…' : labels[latest.status] || latest.status}</p>
      {latest.voice_status === 'skipped' && !latest.warning && <p className="video-help">O vídeo não tinha áudio. Nenhuma conversão de voz foi realizada.</p>}
      {latest.status === 'completed' && latest.voice_status === 'ready' && <p className="video-help">Voz aplicada: {latest.voice_name}</p>}
      {latest.error && <p className="inline-error" role="alert">{latest.error}</p>}
      {latest.remote_id&&['failed','uncertain'].includes(latest.status)&&<button type="button" className="button" disabled={diagnosing||busy} onClick={refreshDiagnostic}>
        {diagnosing?'Consultando motivo…':'Atualizar motivo do erro'}
      </button>}
      {latest.warning && <p className="video-warning" role="status">{latest.warning}</p>}
      {latest.has_video && <SavedVideo key={latest.id} id={latest.id} onSessionExpired={onSessionExpired}
        onDeleted={() => {revision.current++;setJobs(previous => previous.filter(job => job.id!==latest.id));}} />}
    </div>}
  </section>;
}
