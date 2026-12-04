import React, { useState } from 'react';

export function SavedVideo({ id, label = 'Vídeo criado', preload = 'metadata' }: { id: string; label?: string; preload?: 'none' | 'metadata' }) {
  const [error,setError]=useState('');
  return <>
    <video controls playsInline preload={preload} src={`/api/videos/${id}/video`} aria-label={label}
      onPlay={event => document.querySelectorAll('video').forEach(player => {if(player!==event.currentTarget) player.pause();})}
      onError={() => setError('Não foi possível reproduzir o vídeo. Tente baixá-lo ou recarregue a página.')} />
    <a className="button primary" href={`/api/videos/${id}/video?download=1`}>Baixar vídeo</a>
    {error && <p className="inline-error" role="alert">{error}</p>}
  </>;
}
