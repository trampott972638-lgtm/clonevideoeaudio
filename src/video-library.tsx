import React, { useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api';
import { SavedVideo } from './saved-video';

type Video = { id: string; saved_at: string; voice_status: string; voice_name: string | null; warning?: string|null };
type Page = { videos: Video[]; hasMore: boolean; nextCursor: string | null };
const merge=(previous:Video[],next:Video[]) => [...new Map([...previous,...next].map(video => [video.id,video])).values()]
  .sort((a,b) => Date.parse(b.saved_at)-Date.parse(a.saved_at) || b.id.localeCompare(a.id));
const date=(value:string) => new Date(value).toLocaleString('pt-BR',{dateStyle:'short',timeStyle:'short'});

export function VideoLibrary({onSessionExpired}:{onSessionExpired:()=>void}) {
  const [videos,setVideos]=useState<Video[]>([]),[loaded,setLoaded]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const [cursor,setCursor]=useState<string|null>(null);
  const alive=useRef(true),expanded=useRef(false),loadingMore=useRef(false);
  const deleted=useRef(new Set<string>());
  useEffect(() => {
    alive.current=true;
    let stopped=false,timer:ReturnType<typeof setTimeout>;
    const poll=async () => {
      try {
        const page=await api<Page>('/videos/library');
        if(stopped) return;
        setVideos(previous => merge(previous,page.videos).filter(video => !deleted.current.has(video.id)));setLoaded(true);setError('');
        if(!expanded.current) setCursor(page.nextCursor);
      } catch(e) {
        if(stopped) return;
        if(e instanceof ApiError && [401,403].includes(e.status)) {onSessionExpired();return;}
        setError((e as Error).message);
      }
      if(!stopped) timer=setTimeout(poll,5000);
    };
    void poll();return () => {stopped=true;alive.current=false;clearTimeout(timer);};
  },[onSessionExpired]);
  const more=async () => {
    if(!cursor || loadingMore.current) return;
    loadingMore.current=true;expanded.current=true;setBusy(true);
    try {
      const page=await api<Page>('/videos/library?before='+cursor);
      if(alive.current) {setVideos(previous => merge(previous,page.videos).filter(video => !deleted.current.has(video.id)));setCursor(page.nextCursor);setError('');}
    } catch(e) {
      if(!alive.current) return;
      if(e instanceof ApiError && [401,403].includes(e.status)) onSessionExpired();
      else setError((e as Error).message);
    } finally {loadingMore.current=false;if(alive.current) setBusy(false);}
  };
  return <section className="video-library">
    <div className="page-heading"><h1>Vídeos</h1></div>
    {error && <p className="inline-error" role="alert">{error}</p>}
    {!loaded && !error && <p className="subtle" role="status">Carregando vídeos…</p>}
    {loaded && !videos.length && <div className="empty"><h3>Nenhum vídeo salvo</h3><p>Os vídeos ficam aqui automaticamente quando a criação termina.</p></div>}
    <div className="saved-videos-grid">{videos.map((video,index) => <article key={video.id} className="video-result saved-video-card">
      <h2>Vídeo de {date(video.saved_at)}</h2>
      {video.voice_status==='ready' && video.voice_name && <p className="video-help">Voz aplicada: {video.voice_name}</p>}
      {video.warning && <p className="video-warning" role="status">{video.warning}</p>}
      <SavedVideo id={video.id} label={`Vídeo salvo ${index+1}`} preload="none" onSessionExpired={onSessionExpired}
        onDeleted={() => {deleted.current.add(video.id);setVideos(previous => previous.filter(item => item.id!==video.id));}} />
    </article>)}</div>
    {cursor && <button type="button" className="button secondary video-load-more" disabled={busy} onClick={() => void more()}>{busy?'Carregando…':'Carregar mais'}</button>}
  </section>;
}
