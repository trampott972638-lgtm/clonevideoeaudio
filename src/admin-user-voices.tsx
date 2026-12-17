import {useEffect,useRef,useState} from 'react';
import {api,ApiError} from './api';
type Voice={id:string;name:string;status:string;duration_seconds:number|null;sample_count:number;can_delete:boolean;delete_error:string|null};
type Detail={user:{username:string;cloned_count:number;total_clone_seconds:number;generated_count:number;total_generated_seconds:number};voices:Voice[]};
const labels:Record<string,string>={pending:'Preparando',ready:'Pronta',verification:'Verificação pendente',failed:'Falhou',uncertain:'Operação incerta',deleting:'Excluindo',missing:'Ausente na ElevenLabs'};
const minutes=(seconds:number|null)=>seconds===null?'—':(Number(seconds)/60).toLocaleString('pt-BR',{maximumFractionDigits:2})+' min';

export function AdminUserVoices({userId,onClose,onChanged,onUnauthorized}:{userId:string;onClose:()=>void;onChanged:()=>Promise<void>;onUnauthorized:()=>void}){
  const [data,setData]=useState<Detail|null>(null),[selected,setSelected]=useState<string[]>([]),[busy,setBusy]=useState(false),[confirm,setConfirm]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const alive=useRef(true),inFlight=useRef(false),key=useRef(crypto.randomUUID());
  const previousDeleting=useRef(false),panel=useRef<HTMLElement>(null);
  const fail=(e:unknown)=>{if(!alive.current)return;if(e instanceof ApiError&&e.status===401)onUnauthorized();else setError((e as Error).message);};
  const load=async()=>{
    const detail=await api<Detail>('/admin/users/'+userId+'/voices');
    if(alive.current){
      setData(detail);
      const deleting=detail.voices.some(v=>v.status==='deleting');
      if(previousDeleting.current&&!deleting)void onChanged().catch(fail);
      previousDeleting.current=deleting;
    }
  };
  useEffect(()=>{
    alive.current=true;panel.current?.scrollIntoView({behavior:'smooth',block:'start'});let timer:ReturnType<typeof setTimeout>;
    const poll=async()=>{try{await load();}catch(e){fail(e);if(e instanceof ApiError&&e.status===401)return;}if(alive.current)timer=setTimeout(poll,4000);};
    void poll();return()=>{alive.current=false;clearTimeout(timer);};
  },[userId]);
  const selectable=data?.voices.filter(v=>v.can_delete)||[];
  const valid=selected.length>0&&selected.every(id=>selectable.some(v=>v.id===id));
  const change=(ids:string[])=>{setSelected(ids);setConfirm(false);key.current=crypto.randomUUID();setNotice('');};
  return <section ref={panel} className="panel admin-user-detail" aria-label="Detalhes do usuário">
    <div className="section-heading"><h2>{data?'Usuário: '+data.user.username:'Carregando usuário…'}</h2><button type="button" className="text-button" disabled={busy} onClick={onClose}>Fechar detalhes</button></div>
    {error&&<p className="form-error" role="alert">{error}</p>}
    {notice&&<p role="status">{notice}</p>}
    {data&&<>
      <dl className="admin-voice-stats">
        <div><dt>Vozes clonadas atuais</dt><dd>{data.user.cloned_count}</dd></div>
        <div><dt>Amostras usadas na clonagem · total histórico</dt><dd>{minutes(data.user.total_clone_seconds)}</dd></div>
        <div><dt>Áudios gerados · total histórico</dt><dd>{data.user.generated_count} · {minutes(data.user.total_generated_seconds)}</dd></div>
      </dl>
      <h3>Vozes deste usuário</h3>
      {!data.voices.length?<p className="subtle">Nenhuma voz cadastrada.</p>:<>
        <label className="admin-voice-select"><input type="checkbox" aria-label="Selecionar vozes disponíveis" checked={selectable.length>0&&selectable.every(v=>selected.includes(v.id))} disabled={busy||!selectable.length} onChange={e=>change(e.target.checked?selectable.slice(0,100).map(v=>v.id):[])}/>Selecionar disponíveis</label>
        <div className="admin-voice-list">{data.voices.map(voice=><div className="admin-voice-row" key={voice.id}>
          <label className="admin-voice-select"><input type="checkbox" aria-label={'Selecionar voz '+voice.name} checked={selected.includes(voice.id)} disabled={busy||!voice.can_delete} onChange={e=>change(e.target.checked?[...selected,voice.id]:selected.filter(id=>id!==voice.id))}/><span><strong>{voice.name}</strong><small>{labels[voice.status]||voice.status} · {voice.sample_count} amostras · {minutes(voice.duration_seconds)}</small></span></label>
          {voice.delete_error&&<p className="inline-error">{voice.delete_error}</p>}
          {!voice.can_delete&&voice.status!=='deleting'&&<small className="subtle">Aguarde ou confira as operações desta voz antes de excluir.</small>}
        </div>)}</div>
        <div className="admin-user-actions"><span>{selected.length} selecionadas</span><button type="button" className="button destructive" disabled={busy||!valid||selected.length>100} onClick={()=>setConfirm(true)}>Excluir selecionadas</button>{selected.length>0&&<button type="button" className="text-button" disabled={busy} onClick={()=>change([])}>Limpar seleção</button>}</div>
        {confirm&&<div className="admin-voice-confirm" role="group" aria-label="Confirmar exclusão das vozes">
          <p>Excluir as {selected.length} vozes selecionadas de <strong>{data.user.username}</strong> do painel e da ElevenLabs? Os áudios já gerados serão preservados. A exclusão não pode ser desfeita.</p>
          <div className="admin-user-actions"><button className="button destructive" disabled={busy||!valid} onClick={async()=>{
            if(inFlight.current||!valid)return;inFlight.current=true;setBusy(true);setError('');setNotice('');
            try{
              const result=await api<{queued:number}>('/admin/users/'+userId+'/voices/delete',{method:'POST',body:JSON.stringify({voiceIds:selected})},key.current);
              if(!alive.current)return;setSelected([]);setConfirm(false);key.current=crypto.randomUUID();setNotice(`${result.queued} vozes enviadas para exclusão. Acompanhe o status na lista.`);
              await load();await onChanged();
            }catch(e){fail(e);}finally{inFlight.current=false;if(alive.current)setBusy(false);}
          }}>{busy?'Solicitando…':'Confirmar exclusão das selecionadas'}</button><button type="button" className="text-button" disabled={busy} onClick={()=>setConfirm(false)}>Cancelar exclusão</button></div>
        </div>}
      </>}
    </>}
  </section>;
}
