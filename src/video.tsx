import React, { useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api';
import { LoaderCircle } from './icons';
import { VideoVoiceControls, type VideoVoiceSettings } from './video-voice-controls';

type VideoJob = { id: string; status: string; error: string | null; has_video: boolean; created_at: string; replace_voice?: boolean; voice_status?: string; voice_name?: string | null };
type Limits = { enabled: boolean; maxVideoMB: number; maxImageMB: number; minSeconds: number; maxSeconds: number };
const active = (job: VideoJob) => ['pending','preparing','submitting','processing','downloading'].includes(job.status);
const labels: Record<string, string> = { pending: 'Na fila', preparing: 'Enviando para o Kling…', submitting: 'Iniciando geração…', processing: 'Criando seu vídeo…', downloading: 'Salvando seu vídeo…', completed: 'Vídeo pronto', failed: 'Não foi possível criar o vídeo', uncertain: 'Confira a geração na Replicate' };

export function VideoPanel({ onSessionExpired }: { onSessionExpired: () => void }) {
  const [limits, setLimits] = useState<Limits | null>(null);
  const [jobs, setJobs] = useState<VideoJob[]>([]);
  const [voiceSettings,setVoiceSettings] = useState<VideoVoiceSettings | null>(null);
  const [video, setVideo] = useState<File | null>(null), [image, setImage] = useState<File | null>(null);
  const [busy, setBusy] = useState(false), [loaded, setLoaded] = useState(false), [error, setError] = useState('');
  const [pollError, setPollError] = useState('');
  const [mediaError, setMediaError] = useState('');
  const requestKey = useRef(crypto.randomUUID());
  const inFlight = useRef(false);
  const alive = useRef(true);
  const revision = useRef(0);
  const form = useRef<HTMLFormElement>(null);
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
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!video || !image || inFlight.current || pending) return;
    setError(''); setMediaError('');
    if (video.size > 100 * 1024 * 1024 || image.size > 10 * 1024 * 1024) {
      setError('Envie um vídeo de até 100 MB e uma imagem de até 10 MB.'); return;
    }
    inFlight.current = true; setBusy(true);
    try {
      const payload = new FormData(); payload.set('video', video); payload.set('image', image);
      payload.set('replaceVoice',voiceSettings?.enabled ? '1' : '0');
      if (voiceSettings?.enabled && voiceSettings.voiceId) payload.set('voiceId',voiceSettings.voiceId);
      await api('/videos', { method: 'POST', body: payload }, requestKey.current);
      if (!alive.current) return;
      // The server has accepted ownership of the files; keep the job visible even
      // if the following refresh is interrupted. Never automatically re-submit.
      requestKey.current = crypto.randomUUID();
      revision.current++;
      setVideo(null); setImage(null); form.current?.reset();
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
    <div className="page-heading"><h1>Criar vídeo</h1></div>
    <VideoVoiceControls disabled={busy || pending} onChange={setVoiceSettings} onSessionExpired={onSessionExpired} />
    <form className="video-form" ref={form} onSubmit={submit} aria-busy={busy}>
      <p className="video-help">O vídeo fornece os movimentos. A imagem define o personagem, a roupa e o cenário.</p>
      <label htmlFor="original-video">Vídeo original</label>
      <input id="original-video" type="file" accept="video/mp4,video/quicktime,.mp4,.mov" required disabled={busy || pending}
        onChange={event => { setVideo(event.target.files?.[0] || null); requestKey.current = crypto.randomUUID(); setError(''); }} />
      <p className="video-help">MP4 ou MOV · {limits?.minSeconds ?? 3}–{limits?.maxSeconds ?? 30} segundos · até 100 MB</p>
      <label htmlFor="reference-image">Imagem de referência</label>
      <input id="reference-image" type="file" accept="image/jpeg,image/png,.jpg,.jpeg,.png" required disabled={busy || pending}
        onChange={event => { setImage(event.target.files?.[0] || null); requestKey.current = crypto.randomUUID(); setError(''); }} />
      <p className="video-help">JPG ou PNG · até 10 MB. Use uma foto normal ou editada, com enquadramento parecido com o vídeo.</p>
      {loaded && !limits?.enabled && <p className="inline-error" role="status">A criação de vídeos aguarda a configuração da chave no servidor.</p>}
      {error && <p className="inline-error" role="alert">{error}</p>}
      {pollError && <p className="inline-error" role="alert">{pollError}</p>}
      <button className="button primary" type="submit" disabled={!loaded || !voiceSettings || !limits?.enabled || !video || !image || busy || pending}>
        {busy && <LoaderCircle className="spin" size={20} />}{busy ? 'Enviando…' : 'Criar vídeo'}
      </button>
    </form>
    {latest && <div className="video-result" aria-live="polite">
      <p className={'video-status ' + latest.status}>{active(latest) && <LoaderCircle className="spin" size={20} />}{latest.status === 'uncertain' && latest.voice_status === 'uncertain' ? 'Confira a conversão na ElevenLabs' : latest.status === 'preparing' && latest.voice_status === 'converting' ? 'Trocando a voz do vídeo…' : labels[latest.status] || latest.status}</p>
      {latest.voice_status === 'skipped' && <p className="video-help">O vídeo não tinha áudio. Nenhuma conversão de voz foi realizada.</p>}
      {latest.status === 'completed' && latest.voice_status === 'ready' && <p className="video-help">Voz aplicada: {latest.voice_name}</p>}
      {latest.error && <p className="inline-error" role="alert">{latest.error}</p>}
      {latest.has_video && <>
        <video key={latest.id} controls playsInline preload="metadata" src={`/api/videos/${latest.id}/video`} aria-label="Vídeo criado" onError={() => setMediaError('Não foi possível reproduzir o vídeo. Tente baixá-lo ou recarregue a página.')} />
        <a className="button primary" href={`/api/videos/${latest.id}/video?download=1`}>Baixar vídeo</a>
        {mediaError && <p className="inline-error" role="alert">{mediaError}</p>}
      </>}
    </div>}
  </section>;
}
