import React, { useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api';
import { X } from './icons';
import { ZapVoicePicker, type ZapVoice } from './zap-voice-picker';

export type VideoVoiceSettings = { enabled: boolean; voiceId: string | null; voiceName: string | null };

export function VideoVoiceControls({ disabled, onChange, onSessionExpired }: {
  disabled: boolean; onChange: (value: VideoVoiceSettings) => void; onSessionExpired: () => void;
}) {
  const [settings,setSettings] = useState<VideoVoiceSettings | null>(null);
  const [open,setOpen] = useState(false), [busy,setBusy] = useState(false), [error,setError] = useState('');
  const [voices,setVoices] = useState<ZapVoice[]>([]), [chosen,setChosen] = useState('');
  const [previewErrors,setPreviewErrors] = useState<Record<string,string>>({});
  const dialog = useRef<HTMLDialogElement>(null), alive = useRef(true), inFlight = useRef(false);
  const failedPreviews = useRef(new Set<string>());
  const report = (e: unknown) => {
    if (!alive.current) return;
    if (e instanceof ApiError && [401,403].includes(e.status)) onSessionExpired();
    else setError((e as Error).message);
  };
  const accept = (value: VideoVoiceSettings) => { setSettings(value); onChange(value); };
  useEffect(() => {
    alive.current = true;
    void api<VideoVoiceSettings>('/videos/preferences').then(value => { if (alive.current) accept(value); }).catch(report);
    return () => { alive.current = false; };
  },[]);
  useEffect(() => {
    if (!open) return;
    const el = dialog.current; el?.showModal();
    return () => el?.close();
  },[open]);
  const preparing = voices.some(v => !v.previewId && !v.previewUrl && v.previewStatus !== 'uncertain');
  useEffect(() => {
    if (!open || !preparing) return;
    let cancelled = false, fetching = false;
    const timer = setInterval(async () => {
      if (fetching) return; fetching = true;
      try { const list = await api<ZapVoice[]>('/zap/voices'); if (!cancelled) setVoices(list); }
      catch (e) { if (!cancelled) report(e); }
      finally { fetching = false; }
    },2500);
    return () => { cancelled = true; clearInterval(timer); };
  },[open,preparing]);
  const action = async (run: () => Promise<void>) => {
    if (inFlight.current || disabled) return;
    inFlight.current = true; setBusy(true); setError('');
    try { await run(); } catch (e) { report(e); }
    finally { inFlight.current = false; if (alive.current) setBusy(false); }
  };
  const save = async (value: Pick<VideoVoiceSettings,'enabled'|'voiceId'>) => {
    const next = await api<VideoVoiceSettings>('/videos/preferences',{method:'PUT',body:JSON.stringify(value)});
    if (alive.current) accept(next);
  };
  return <>
    <div className="video-voice-controls">
      <div className="video-voice-actions">
        <button type="button" role="switch" aria-checked={!!settings?.enabled} aria-label="Troca de voz"
          className={'button secondary video-voice-toggle' + (settings?.enabled ? ' is-on' : '')} disabled={!settings || disabled || busy}
          onClick={() => void action(() => save({enabled:!settings!.enabled,voiceId:settings!.voiceId}))}>
          {settings?.enabled ? 'Desativar troca de voz' : 'Ativar troca de voz'}
        </button>
        <button type="button" className="button secondary zap-change-voice" disabled={!settings || disabled || busy}
          onClick={() => void action(async () => {
            const list = await api<ZapVoice[]>('/zap/previews/prepare',{method:'POST'});
            if (alive.current) { setChosen(settings?.voiceId || ''); setVoices(list); setOpen(true); }
          })}>Trocar voz</button>
      </div>
      <p className="video-help">{settings?.enabled ? `Troca ativada · ${settings.voiceName || 'Selecione uma voz'}` : 'Troca desativada · o áudio original será mantido.'}</p>
      {error && !open && <p className="inline-error" role="alert">{error}</p>}
    </div>
    {open && <dialog ref={dialog} className="modal zap-voice-modal" aria-label="Trocar voz" onCancel={event => {event.preventDefault(); if (!busy) setOpen(false);}}>
      <div className="modal-inner">
        <button type="button" className="icon-button modal-close" aria-label="Fechar" disabled={busy} onClick={() => setOpen(false)}><X size={20} /></button>
        <h2>Trocar voz</h2>
        {error && <p className="inline-error video-picker-error" role="alert">{error}</p>}
        <ZapVoicePicker voices={voices} chosen={chosen} onChoose={setChosen} busy={busy} errors={previewErrors}
          onPreviewReady={(voice,url) => {
            failedPreviews.current.delete(url);
            setPreviewErrors(previous => {const next={...previous}; delete next[voice.id]; return next;});
          }}
          onPreviewError={async (voice,url) => {
            if (failedPreviews.current.has(url)) return; failedPreviews.current.add(url);
            let message = 'Não foi possível reproduzir a demonstração salva. Nenhum áudio novo foi gerado.';
            try {
              const response = await fetch(url,{headers:{Range:'bytes=0-0'}});
              if ([401,403].includes(response.status)) {onSessionExpired(); return;}
              if (!response.ok) {const body=await response.json().catch(() => ({})); if (typeof body.error==='string') message=body.error;}
              else await response.body?.cancel();
            } catch {}
            if (alive.current) setPreviewErrors(previous => ({...previous,[voice.id]:message}));
          }}
          onSave={() => void action(async () => {
            await save({enabled:settings!.enabled,voiceId:chosen});
            if (alive.current) setOpen(false);
          })} />
      </div>
    </dialog>}
  </>;
}
