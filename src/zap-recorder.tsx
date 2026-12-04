import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { Check, LoaderCircle, Mic, Square, Trash2, X } from './icons';
import { prepareRecording } from './recording-quality';

type Draft = { id: string; status: 'pending' | 'processing' | 'ready' | 'failed' | 'uncertain'; voiceId: string; voiceName: string; duration: number; error: string | null; used: boolean };
const elapsed = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
export function useZapRecorder({ contactId, voiceId, busy, send, report, canSend }: { contactId?: string; voiceId: string | null; busy: boolean; canSend: boolean; send: (id: string) => Promise<boolean>; report: (error: unknown) => void }) {
  const [active, setActive] = useState(false), [recording, setRecording] = useState(false), [starting, setStarting] = useState(false), [working, setWorking] = useState(false), [restoring, setRestoring] = useState(true);
  const [blob, setBlob] = useState<Blob | null>(null), [url, setUrl] = useState(''), [draft, setDraft] = useState<Draft | null>(null), [error, setError] = useState(''), [seconds, setSeconds] = useState(0);
  const [preparing, setPreparing] = useState(false);
  const preparation = useRef<AbortController | null>(null);
  const alive = useRef(true), recorder = useRef<MediaRecorder | null>(null), stream = useRef<MediaStream | null>(null), started = useRef(0), requestKey = useRef(crypto.randomUUID());
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; preparation.current?.abort(); const rec = recorder.current; if (rec && rec.state !== 'inactive') { rec.onstop = null; rec.stop(); } stream.current?.getTracks().forEach(track => track.stop()); };
  }, []);
  useEffect(() => { if (!blob) { setUrl(''); return; } const next = URL.createObjectURL(blob); setUrl(next); return () => URL.revokeObjectURL(next); }, [blob]);
  useEffect(() => {
    let cancelled = false; setRestoring(true);
    void api<Draft[]>(`/zap/recordings${contactId ? `?contactId=${contactId}` : ''}`).then(rows => { if (!cancelled && rows.length) { setDraft(rows[0]); setSeconds(rows[0].duration); setActive(true); } }).catch(e => { if (!cancelled) report(e); }).finally(() => { if (!cancelled) setRestoring(false); });
    return () => { cancelled = true; };
  }, [contactId]);
  useEffect(() => {
    if (!draft || !['pending', 'processing'].includes(draft.status)) return;
    let cancelled = false, inFlight = false;
    const timer = setInterval(async () => {
      if (inFlight) return; inFlight = true;
      try { const next = await api<Draft>(`/zap/recordings/${draft.id}`); if (!cancelled) setDraft(next); }
      catch (e) { if (!cancelled) report(e); } finally { inFlight = false; }
    }, 1500);
    return () => { cancelled = true; clearInterval(timer); };
  }, [draft?.id, draft?.status]);
  const stop = () => { if (recorder.current?.state === 'recording') recorder.current.stop(); };
  useEffect(() => {
    if (!recording) return;
    const update = () => { const value = (Date.now() - started.current) / 1000; setSeconds(value); if (value >= 299) stop(); };
    const hidden = () => { if (document.visibilityState === 'hidden') stop(); };
    const timer = setInterval(update, 200); document.addEventListener('visibilitychange', hidden);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', hidden); };
  }, [recording]);
  const start = async () => {
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) { setError('Seu navegador precisa permitir o microfone em uma conexão HTTPS.'); setActive(true); return; }
    setStarting(true); setError(''); setActive(true);
    try {
      // Record the microphone without call-oriented processing that can make
      // the local preview sound metallic or pump its volume between words.
      const media = await navigator.mediaDevices.getUserMedia({ audio: {
        echoCancellation: false, noiseSuppression: false, autoGainControl: false,
        channelCount: { ideal: 1 }, sampleRate: { ideal: 48000 },
      } });
      if (!alive.current) { media.getTracks().forEach(track => track.stop()); return; }
      stream.current = media;
      const mimeType = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'].find(type => MediaRecorder.isTypeSupported(type));
      const rec = new MediaRecorder(media, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: 256000 });
      recorder.current = rec; const chunks: Blob[] = []; let total = 0;
      rec.ondataavailable = event => { if (event.data.size) { chunks.push(event.data); total += event.data.size; if (total >= 19 * 1024 * 1024) stop(); } };
      rec.onstop = async () => {
        media.getTracks().forEach(track => track.stop()); if (!alive.current) return;
        setRecording(false); const result = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
        if (!result.size) { setError('A gravação ficou vazia. Tente novamente.'); return; }
        setPreparing(true);
        const controller = new AbortController(); preparation.current = controller;
        try {
          const prepared = await prepareRecording(result, { maxBytes: 20 * 1024 * 1024, durationHint: (Date.now() - started.current) / 1000, signal: controller.signal });
          if (alive.current && !controller.signal.aborted) { setBlob(prepared.blob); setSeconds(prepared.duration); setError(prepared.notice || ''); requestKey.current = crypto.randomUUID(); }
        } catch { /* Closing the page cancels only local preparation. */ }
        finally { if (alive.current) setPreparing(false); }
      };
      rec.onerror = () => { media.getTracks().forEach(track => track.stop()); if (alive.current) { setRecording(false); setError('A gravação foi interrompida. Tente novamente.'); } };
      started.current = Date.now(); setSeconds(0); rec.start(250); setRecording(true);
    } catch { stream.current?.getTracks().forEach(track => track.stop()); if (alive.current) setError('Não foi possível acessar o microfone. Confira a permissão do navegador.'); }
    finally { if (alive.current) setStarting(false); }
  };
  const convert = async () => {
    if (!blob || !voiceId || working) return;
    setWorking(true); setError('');
    const form = new FormData(); form.set('audio', blob, 'gravacao'); form.set('voiceId', voiceId); if (contactId) form.set('contactId', contactId);
    try { const next = await api<Draft>('/zap/recordings', { method: 'POST', body: form }, requestKey.current); if (alive.current) setDraft(next); }
    catch (e) { if (alive.current) { setError((e as Error).message); report(e); } }
    finally { if (alive.current) setWorking(false); }
  };
  const discard = async () => {
    setWorking(true); setError('');
    try { if (draft) await api(`/zap/recordings/${draft.id}`, { method: 'DELETE' }); if (alive.current) { setDraft(null); setBlob(null); setActive(false); setSeconds(0); requestKey.current = crypto.randomUUID(); } }
    catch (e) { if (alive.current) { setError((e as Error).message); report(e); } }
    finally { if (alive.current) setWorking(false); }
  };
  const pending = !!draft && ['pending', 'processing'].includes(draft.status);
  const audioUrl = draft?.status === 'ready' ? `/api/zap/recordings/${draft.id}/audio` : url || (draft && pending ? `/api/zap/recordings/${draft.id}/audio?original=1` : '');
  return {
    active, locked: working || starting || recording || preparing,
    trigger: <button type="button" className={`zap-chat-record-trigger${recording ? ' is-recording' : ''}`} aria-label={recording ? 'Parar gravação' : active ? 'Fechar gravação' : 'Gravar áudio'} title={recording ? 'Parar gravação' : active ? 'Fechar gravação' : 'Gravar áudio'} disabled={busy || working || starting || restoring || preparing || (!voiceId && !active)} onClick={() => { if (recording) stop(); else if (active) setActive(false); else if (blob || draft) setActive(true); else void start(); }}>{starting || restoring || preparing ? <LoaderCircle size={20} className="zap-sample-loading" /> : recording ? <Square size={19} /> : active ? <X size={20} /> : <Mic size={21} />}</button>,
    panel: active && <section className="zap-record-panel" aria-label="Gravação de áudio">
      <div className="zap-record-heading"><strong>{recording ? 'Gravando' : preparing ? 'Ajustando volume…' : pending ? 'Convertendo voz…' : draft?.status === 'ready' ? `Prévia · ${draft.voiceName}` : 'Sua gravação'}</strong><span>{elapsed(seconds)} / 5:00</span></div>
      {recording ? <div className="zap-record-live"><span className="zap-record-dot" /><span>Microfone ativo</span><button type="button" className="button zap-record-done" onClick={stop}><Check size={18} />Pronto</button></div> : <>
        {audioUrl && <audio controls preload="metadata" src={audioUrl} aria-label={draft?.status === 'ready' ? 'Ouvir áudio convertido' : 'Ouvir gravação original'} onPlay={event => { const current = event.currentTarget; current.closest('.zap-chat-shell')?.querySelectorAll('audio').forEach(player => { if (player !== current) player.pause(); }); }} />}
        {(error || draft?.error) && <p className="inline-error" role="alert">{error || draft?.error}</p>}
        <div className="zap-record-actions"><button type="button" className="zap-record-discard" aria-label="Descartar gravação" disabled={busy || working || pending || preparing} onClick={() => void discard()}><Trash2 size={16} />Descartar</button>{draft?.status === 'ready' && !draft.used ? <button type="button" className="button primary" disabled={busy || working || !canSend} onClick={async () => { if (await send(draft.id) && alive.current) { setDraft(null); setBlob(null); setActive(false); } }}>Enviar áudio</button> : !draft && blob ? <button type="button" className="button primary" disabled={busy || working || !voiceId} onClick={() => void convert()}>{working ? 'Enviando gravação…' : 'Converter voz'}</button> : pending || preparing ? <span className="zap-record-pending" role="status"><LoaderCircle size={16} className="zap-sample-loading" />{preparing ? 'Preparando gravação' : 'Preparando prévia'}</span> : null}</div>
        {!draft && blob && <p className="zap-record-cost">Converter voz utiliza créditos.</p>}
      </>}
    </section>,
  };
}
