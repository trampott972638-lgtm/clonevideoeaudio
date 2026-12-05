import React, { useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api';
import { LoaderCircle } from './icons';

type PreparedImage = {id:string;status:string;error:string|null;has_image:boolean};
const active = (job: PreparedImage) => ['pending','processing'].includes(job.status);
const labels: Record<string,string> = {pending:'Na fila',processing:'Preparando ambiente…',completed:'Ambiente pronto',failed:'Não foi possível preparar',uncertain:'Confira a geração na OpenRouter'};

export function PrepareEnvironment({onSessionExpired}: {onSessionExpired:() => void}) {
  const [face,setFace] = useState<File|null>(null),[scene,setScene] = useState<File|null>(null);
  const [useReferences,setUseReferences]=useState(false),[references,setReferences]=useState<File[]>([]);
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
    if ([face,scene,...(useReferences?references:[])].some(file => !['image/jpeg','image/png'].includes(file.type) || file.size>10*1024*1024)) {
      setError('Use imagens JPG ou PNG de até 10 MB cada.');return;
    }
    sending.current=true;setBusy(true);setError('');
    const data=new FormData();data.set('face',face);data.set('scene',scene);
    if(useReferences) for(const file of references) data.append('references',file);
    try {
      const result=await api<{id:string}>('/environments',{method:'POST',body:data},key.current);
      if (!alive.current) return;
      setJobs(old => old.some(job => job.id===result.id) ? old : [{id:result.id,status:'pending',error:null,has_image:false},...old]);
      key.current=crypto.randomUUID();setFace(null);setScene(null);setReferences([]);setUseReferences(false);form.current?.reset();
    } catch(e) {
      if (!alive.current) return;
      if (e instanceof ApiError && [401,403].includes(e.status)) expire.current();
      else setError((e as Error).message);
    } finally {sending.current=false;if (alive.current) setBusy(false);}
  };
  return <section className="video-panel environment-panel">
    <div className="page-heading reference-heading"><h1>Preparar ambiente</h1>
      <button type="button" className={'button reference-toggle'+(useReferences?' is-active':'')} aria-pressed={useReferences} aria-expanded={useReferences} aria-controls="environment-references" disabled={busy||pending}
        onClick={()=>{setUseReferences(previous=>!previous);setReferences([]);key.current=crypto.randomUUID();setError('');}}>
        {useReferences?'Desativar referências':'Ativar referências'}
      </button>
    </div>
    <form className="video-form" onSubmit={submit} ref={form} aria-busy={busy}>
      <p className="video-help">Coloque o rosto no cenário do seu vídeo. Depois, baixe a imagem para usar em Criar vídeo.</p>
      <label htmlFor="environment-face">Foto do rosto</label>
      <input id="environment-face" type="file" accept="image/jpeg,image/png,.jpg,.jpeg,.png" required disabled={busy||pending}
        onChange={e => {setFace(e.target.files?.[0]||null);key.current=crypto.randomUUID();setError('');}} />
      <p className="video-help">Um rosto nítido, bem iluminado e sem filtros.</p>
      <label htmlFor="environment-scene">Print do cenário</label>
      <input id="environment-scene" type="file" accept="image/jpeg,image/png,.jpg,.jpeg,.png" required disabled={busy||pending}
        onChange={e => {setScene(e.target.files?.[0]||null);key.current=crypto.randomUUID();setError('');}} />
      <p className="video-help">Uma pessoa em destaque, com o rosto visível.</p>
      {useReferences&&<fieldset className="video-face-references" id="environment-references" disabled={busy||pending}>
        <legend>Referências do rosto</legend>
        <p className="video-help">Outros ângulos e expressões da mesma pessoa.</p>
        <label htmlFor="environment-references-upload">Adicionar fotos de referência</label>
        <input id="environment-references-upload" type="file" multiple accept="image/jpeg,image/png,.jpg,.jpeg,.png"
          onChange={e=>{
            const selected=Array.from(e.target.files||[]);e.target.value='';
            if(references.length+selected.length>10) {setError('Você pode adicionar até 10 fotos de referência.');return;}
            if(selected.some(file=>!['image/jpeg','image/png'].includes(file.type)||file.size>10*1024*1024)) {setError('Use imagens JPG ou PNG de até 10 MB cada.');return;}
            setReferences(previous=>[...previous,...selected]);key.current=crypto.randomUUID();setError('');
          }}/>
        {references.length>0&&<ul className="reference-photo-list">{references.map((file,index)=><li key={index}>
          <span title={file.name}>{file.name}</span>
          <button type="button" className="reference-remove" aria-label={`Remover referência ${index+1}`} onClick={()=>{setReferences(previous=>previous.filter((_,i)=>i!==index));key.current=crypto.randomUUID();setError('');}}>Remover</button>
        </li>)}</ul>}
      </fieldset>}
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
