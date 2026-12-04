import React, { useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api';
import { LoaderCircle } from './icons';

type PreparedImage = {id:string;status:string;error:string|null;has_image:boolean};
const active = (job: PreparedImage) => ['pending','processing'].includes(job.status);
const labels: Record<string,string> = {pending:'Na fila',processing:'Preparando ambiente…',completed:'Ambiente pronto',failed:'Não foi possível preparar',uncertain:'Confira a geração na OpenRouter'};

export function PrepareEnvironment({onSessionExpired}: {onSessionExpired:() => void}) {
  const [face,setFace] = useState<File|null>(null),[scene,setScene] = useState<File|null>(null);
  const [enabled,setEnabled] = useState(false),[loaded,setLoaded] = useState(false),[busy,setBusy] = useState(false);
  const [error,setError] = useState(''),[pollError,setPollError] = useState('');
  const [jobs,setJobs] = useState<PreparedImage[]>([]);
  const key = useRef(crypto.randomUUID()),sending = useRef(false),alive = useRef(false),form = useRef<HTMLFormElement>(null);
  const expire = useRef(onSessionExpired); expire.current=onSessionExpired;
  useEffect(() => {
    alive.current=true;
    let timer: ReturnType<typeof setTimeout>;
    const fail = (e:unknown) => {
      if (e instanceof ApiError && [401,403].includes(e.status)) expire.current();
      else setPollError((e as Error).message);
    };
    const refresh = async () => {
      try {
        const [config,list] = await Promise.all([api<{enabled:boolean}>('/environments/config'),api<PreparedImage[]>('/environments')]);
        if (!alive.current) return;
        setEnabled(config.enabled);setJobs(list);setLoaded(true);setPollError('');
      } catch(e) { if (alive.current) fail(e); }
      finally { if (alive.current) timer=setTimeout(refresh,3000); }
    };
    void refresh();
    return () => {alive.current=false;clearTimeout(timer);};
  },[]);
  const pending=jobs.some(active);
  const submit=async (event:React.FormEvent) => {
    event.preventDefault();
    if (!face || !scene || sending.current || pending) return;
    if ([face,scene].some(file => !['image/jpeg','image/png'].includes(file.type) || file.size>10*1024*1024)) {
      setError('Envie duas imagens JPG ou PNG de até 10 MB cada.');return;
    }
    sending.current=true;setBusy(true);setError('');
    const data=new FormData();data.set('face',face);data.set('scene',scene);
    try {
      const result=await api<{id:string}>('/environments',{method:'POST',body:data},key.current);
      if (!alive.current) return;
      setJobs(old => old.some(job => job.id===result.id) ? old : [{id:result.id,status:'pending',error:null,has_image:false},...old]);
      key.current=crypto.randomUUID();setFace(null);setScene(null);form.current?.reset();
    } catch(e) {
      if (!alive.current) return;
      if (e instanceof ApiError && [401,403].includes(e.status)) expire.current();
      else setError((e as Error).message);
    } finally {sending.current=false;if (alive.current) setBusy(false);}
  };
  return <section className="video-panel environment-panel">
    <div className="page-heading"><h1>Preparar ambiente</h1></div>
    <form className="video-form" onSubmit={submit} ref={form} aria-busy={busy}>
      <p className="video-help">Coloque o rosto no cenário do seu vídeo. Depois, baixe a imagem para usar em Criar vídeo.</p>
      <label htmlFor="environment-face">Foto do rosto</label>
      <input id="environment-face" type="file" accept="image/jpeg,image/png,.jpg,.jpeg,.png" required disabled={busy||pending}
        onChange={e => {setFace(e.target.files?.[0]||null);key.current=crypto.randomUUID();setError('');}} />
      <p className="video-help">Um rosto nítido, bem iluminado e sem filtros.</p>
      <label htmlFor="environment-scene">Print do cenário</label>
      <input id="environment-scene" type="file" accept="image/jpeg,image/png,.jpg,.jpeg,.png" required disabled={busy||pending}
        onChange={e => {setScene(e.target.files?.[0]||null);key.current=crypto.randomUUID();setError('');}} />
      <p className="video-help">Um print do vídeo original com uma pessoa em destaque e o rosto visível. JPG ou PNG, até 10 MB cada.</p>
      {loaded&&!enabled&&<p className="inline-error" role="status">A preparação aguarda a configuração no servidor.</p>}
      {error&&<p className="inline-error" role="alert">{error}</p>}
      {pollError&&<p className="inline-error" role="alert">{pollError}</p>}
      <button type="submit" className="button primary" disabled={!loaded||!enabled||!face||!scene||busy||pending}>
        {busy&&<LoaderCircle className="spin" size={20}/>}{busy?'Enviando…':'Preparar ambiente'}
      </button>
    </form>
    <div className="environment-results" aria-live="polite">
      {jobs.map(job => <article className="video-result" key={job.id}>
        <p className="video-status">{active(job)&&<LoaderCircle className="spin" size={20}/>} {labels[job.status]||job.status}</p>
        {job.error&&<p className="inline-error" role="alert">{job.error}</p>}
        {job.has_image&&<>
          <img className="environment-image" src={`/api/environments/${job.id}/image`} alt="Rosto aplicado ao cenário original" loading="lazy"/>
          <a className="button primary" href={`/api/environments/${job.id}/image?download=1`} download="ambiente-preparado.png">Baixar imagem</a>
          <p className="video-help">Use esta imagem junto com o vídeo original em Criar vídeo.</p>
        </>}
      </article>)}
    </div>
  </section>;
}
