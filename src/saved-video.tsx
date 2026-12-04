import React, { useRef, useState } from 'react';
import { api, ApiError } from './api';

export function SavedVideo({ id, label = 'Vídeo criado', preload = 'metadata', onDeleted, onSessionExpired }: { id: string; label?: string; preload?: 'none' | 'metadata'; onDeleted?: () => void; onSessionExpired?: () => void }) {
  const [error,setError]=useState('');
  const [confirming,setConfirming]=useState(false),[deleting,setDeleting]=useState(false);
  const inFlight=useRef(false);
  const remove=async () => {
    if (inFlight.current) return;
    inFlight.current=true;setDeleting(true);setError('');
    try {
      await api(`/videos/${id}`,{method:'DELETE'});
      onDeleted?.();
    } catch(e) {
      if(e instanceof ApiError && [401,403].includes(e.status)) onSessionExpired?.();
      else setError((e as Error).message);
    } finally {inFlight.current=false;setDeleting(false);}
  };
  return <>
    <video controls playsInline preload={preload} src={`/api/videos/${id}/video`} aria-label={label}
      onPlay={event => document.querySelectorAll('video').forEach(player => {if(player!==event.currentTarget) player.pause();})}
      onError={() => setError('Não foi possível reproduzir o vídeo. Tente baixá-lo ou recarregue a página.')} />
    <div className="saved-video-actions">
      <a className="button primary" href={`/api/videos/${id}/video?download=1`}>Baixar vídeo</a>
      {onDeleted && !confirming && <button type="button" className="button secondary" onClick={() => setConfirming(true)}>Apagar vídeo</button>}
    </div>
    {onDeleted && confirming && <div className="video-delete-confirm" role="group" aria-label="Confirmar exclusão do vídeo">
      <p>Apagar este vídeo? Esta ação é permanente.</p>
      <div className="saved-video-actions">
        <button type="button" className="button secondary" disabled={deleting} onClick={() => setConfirming(false)}>Cancelar</button>
        <button type="button" className="button video-delete-button" disabled={deleting} onClick={() => void remove()}>{deleting?'Apagando…':'Sim, apagar'}</button>
      </div>
    </div>}
    {error && <p className="inline-error" role="alert">{error}</p>}
  </>;
}
