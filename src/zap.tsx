import React, { useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api';
import { Trash2, X } from './icons';
import { ZapVoicePicker, type ZapVoice } from './zap-voice-picker';
import { fillChatGap, compareChatMessages } from './zap-chat-sync';
import { ContactAvatar, contactTime } from './zap-contact-avatar';
import { ZapConversation, type ZapContact as Contact, type ChatMessage as Message } from './zap-conversation';

type Connection = { status: string; code: string | null; error?: string | null };
type State = { contacts: Contact[]; voiceId: string | null; connection: Connection };

function Dialog({ title, close, busy, children, dismissOnBackdrop = true, className = '' }: { title: string; close: () => void; busy: boolean; children: React.ReactNode; dismissOnBackdrop?: boolean; className?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const el = ref.current; el?.showModal(); return () => el?.close(); }, []);
  return <dialog ref={ref} className={`modal ${className}`} aria-label={title} onCancel={e => { e.preventDefault(); if (!busy) close(); }} onClick={e => { if (dismissOnBackdrop && e.target === ref.current && !busy) close(); }}><div className="modal-inner">
    <button type="button" className="icon-button modal-close" aria-label="Fechar" disabled={busy} onClick={close}><X size={20} /></button>
    <h2>{title}</h2>{children}
  </div></dialog>;
}

export function ZapPanel({ notify, onSessionExpired }: { notify: (text: string, error?: boolean) => void; onSessionExpired: () => void }) {
  const [state, setState] = useState<State | null>(null), [modal, setModal] = useState<'voice' | 'conversation' | 'connection' | 'delete-contact' | null>(null);
  const connected=state?.connection.status==='connected';
  const connectionLive=useRef(connected);connectionLive.current=connected;
  const [busy, setBusy] = useState(false), [voices, setVoices] = useState<ZapVoice[]>([]), [chosen, setChosen] = useState('');
  const [contact, setContact] = useState<Contact | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Contact | null>(null);
  const contactsRevision = useRef(0);
  const viewedCursors = useRef(new Map<string, bigint>()), viewingContacts = useRef(new Set<string>());
  const [name, setName] = useState(''), [phone, setPhone] = useState(''), [text, setText] = useState(''), [accountPhone, setAccountPhone] = useState('');
  const [messages, setMessages] = useState<Message[]>([]);
  const latestMessages = useRef(messages); latestMessages.current = messages;
  const [sendText, setSendText] = useState(false), [loadingMessages, setLoadingMessages] = useState(false);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [hasOlder, setHasOlder] = useState(false), [loadingOlder, setLoadingOlder] = useState(false);
  const mergeMessages = (previous: Message[], next: Message[]) => [...new Map([...previous, ...next].map(message => [message.id, message])).values()].sort(compareChatMessages);
  const syncPhoneHistory = async (target: string, before?: string, manual = false) => {
    if (historyBusy || sessionEnded.current || !connectionLive.current) return false;
    const revision = conversationRevision.current; setHistoryBusy(true);
    try {
      const result = await api<{ requested: boolean }>(`/zap/contacts/${target}/history`, { method: 'POST' });
      if(!alive.current||revision!==conversationRevision.current||!connectionLive.current) return false;
      if (!result.requested) { if (manual) notify('O WhatsApp ainda não disponibilizou mais histórico desta conversa.'); return false; }
      for (let attempt = 0; attempt < 15; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        if (!alive.current || revision !== conversationRevision.current || sessionEnded.current || !connectionLive.current) return false;
        const rows = await api<Message[]>(`/zap/contacts/${target}/messages${before ? '?before=' + before : ''}`);
        if(!alive.current||revision!==conversationRevision.current||!connectionLive.current) return false;
        if (rows.length) { setMessages(previous => mergeMessages(previous, rows)); setHasOlder(rows.length === 100); return true; }
      }
      if (manual) notify('O WhatsApp não retornou mensagens anteriores agora.');
    } catch (error) { if (manual) handleError(error); }
    finally { if (alive.current && revision === conversationRevision.current) setHistoryBusy(false); }
    return false;
  };
  const [previewErrors, setPreviewErrors] = useState<Record<string, string>>({});
  const [copiedCode, setCopiedCode] = useState(''), [copyError, setCopyError] = useState('');
  useEffect(() => {
    if (!copiedCode) return;
    const timer = setTimeout(() => setCopiedCode(''), 2000);
    return () => clearTimeout(timer);
  }, [copiedCode]);
  const key = useRef(crypto.randomUUID());
  const conversationRevision = useRef(0);
  const alive = useRef(true);
  const sessionEnded = useRef(false);
  const failedPreviews = useRef(new Set<string>());
  const handleError = (error: unknown) => {
    if (!alive.current || sessionEnded.current) return;
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) { sessionEnded.current = true; onSessionExpired(); }
    else notify((error as Error).message, true);
  };
  const connectionRevision = useRef(0), connectionUpdating = useRef(false);
  useEffect(() => {
    let cancelled = false;
    void api('/zap/previews/prepare', { method: 'POST' }).catch(e => { if (!cancelled) handleError(e); });
    return () => { cancelled = true; };
  }, []);
  const hasPreparingVoices = voices.some(v => !v.previewId && !v.previewUrl && v.previewStatus !== 'uncertain');
  useEffect(() => {
    if (modal !== 'voice' || !hasPreparingVoices) return;
    let cancelled = false, inFlight = false;
    const timer = setInterval(async () => {
      if (inFlight) return;
      inFlight = true;
      try { const next = await api<ZapVoice[]>('/zap/voices'); if (!cancelled) setVoices(next); } catch (e) { if (!cancelled) handleError(e); } finally { inFlight = false; }
    }, 2500);
    return () => { cancelled = true; clearInterval(timer); };
  }, [modal, hasPreparingVoices]);
  useEffect(() => { alive.current = true; let inFlight = false;
    const load = async () => { if (inFlight || connectionUpdating.current || sessionEnded.current) return; inFlight = true; const revision = connectionRevision.current, listRevision = contactsRevision.current; try { const next = await api<State>('/zap/state'); if (alive.current && !sessionEnded.current) setState(current => ({ ...next, contacts: listRevision === contactsRevision.current ? next.contacts : current?.contacts || next.contacts, connection: revision === connectionRevision.current ? next.connection : current?.connection || next.connection })); } catch (e) { handleError(e); } finally { inFlight = false; } };
    void load(); const timer = setInterval(() => void load(), 5000);
    return () => { alive.current = false; clearInterval(timer); };
  }, []);
  useEffect(() => {
    if (!contact || modal !== 'conversation' || !connected) return;
    let cancelled = false, inFlight = false, first = true;
    const load = async () => {
      if (sessionEnded.current || inFlight || !connectionLive.current) return;
      inFlight = true;
      try {
        const latest = await api<Message[]>(`/zap/contacts/${contact.id}/messages`);
        const rows = first ? latest : await fillChatGap(latestMessages.current, latest, id => cancelled || sessionEnded.current || !connectionLive.current ? Promise.resolve([]) : api<Message[]>(`/zap/contacts/${contact.id}/messages?before=${id}`));
        if (!cancelled&&connectionLive.current) { setMessages(previous => mergeMessages(previous, rows)); if (first) { setHasOlder(rows.length === 100); if (rows.length < 100) void syncPhoneHistory(contact.id, rows[0]?.id); } first = false; }
      } catch (e) { if (!cancelled) handleError(e); }
      finally { inFlight = false; if (!cancelled) setLoadingMessages(false); }
    };
    void load(); const timer = setInterval(() => void load(), 2500);
    return () => { cancelled = true; clearInterval(timer); };
  }, [contact?.id, modal, connected]);
  useEffect(()=>{
    if(connected) return;
    conversationRevision.current++;
    setHistoryBusy(false);setLoadingMessages(false);setLoadingOlder(false);
    if(contact) {
      setContact(null);setMessages([]);setHasOlder(false);setText('');
      setModal(current=>current==='conversation'?null:current);
    }
  },[connected]);
  const action = async (fn: () => Promise<void>) => { if (sessionEnded.current) return; setBusy(true); try { await fn(); } catch (e) { handleError(e); } finally { setBusy(false); } };
  const changeConnection = async (fn: () => Promise<Connection>) => {
    connectionUpdating.current = true; connectionRevision.current++;
    setState(s => s ? { ...s, connection: { status: 'connecting', code: null } } : s);
    try { const next = await fn(); if (alive.current) setState(s => s ? { ...s, connection: next } : s); }
    catch (error) { if (alive.current) setState(s => s ? { ...s, connection: { status: 'disconnected', code: null, error: (error as Error).message } } : s); throw error; }
    finally { connectionUpdating.current = false; connectionRevision.current++; }
  };
  const openConversation = (c: Contact | null) => { conversationRevision.current++; setHistoryBusy(false); setContact(c); setName(c?.name || ''); setPhone(c?.phone || ''); setText(''); setSendText(false); setMessages([]); setHasOlder(false); setLoadingOlder(false); setLoadingMessages(!!c); key.current = crypto.randomUUID(); setModal('conversation'); };
  const sendMessage = async (recordingId?: string) => {
    if (sessionEnded.current) return false;
    setBusy(true); let queued = false;
    try {
      const body = { ...(contact ? { contactId: contact.id } : { name, phone }), text: recordingId ? '' : text, kind: recordingId ? 'audio' : sendText ? 'text' : 'audio', ...(recordingId ? { recordingId } : {}) };
      const result = await api<{ id: string; contactId: string }>('/zap/messages', { method: 'POST', body: JSON.stringify(body) }, key.current);
      queued = true; key.current = crypto.randomUUID(); setText('');
      const next = await api<State>('/zap/state'); setState(next); setContact(next.contacts.find(c => c.id === result.contactId) || null);
      const rows = await api<Message[]>(`/zap/contacts/${result.contactId}/messages`); setMessages(previous => mergeMessages(previous, rows));
    } catch (error) { handleError(error); }
    finally { setBusy(false); }
    return queued;
  };
  const connection = state?.connection;
  useEffect(() => { setCopiedCode(''); setCopyError(''); }, [connection?.code]);
  return <>
    <div className="page-heading zap-heading"><h1>Zap</h1><div className="zap-actions">
      <button className="button primary" disabled={!state} onClick={() => openConversation(null)}>Nova conversa</button>
      <button className="button secondary zap-change-voice" disabled={busy || !state} onClick={() => void action(async () => { setChosen(state?.voiceId || ''); setVoices(await api<ZapVoice[]>('/zap/previews/prepare', { method: 'POST' })); setModal('voice'); })}>Trocar voz</button>
    </div></div>
    <div className="zap-status"><button className="button zap-connect" onClick={() => setModal('connection')}>{connection?.status === 'connected' ? 'WhatsApp conectado' : connection?.status === 'connecting' ? 'Conectando WhatsApp…' : connection?.status === 'pairing' ? 'Concluir pareamento' : 'Conectar WhatsApp'}</button></div>
    <section className="panel zap-contacts" aria-label="Contatos">
      {!state ? <p className="subtle">Carregando…</p> : !connected ? <p className="subtle" role="status">Conecte o WhatsApp para ver suas conversas.</p> : !state.contacts.length ? <p className="subtle">Nenhuma conversa ainda.</p> : state.contacts.map(c => <div className={`zap-contact-row${(c.unread_count || 0) > 0 ? ' has-unread' : ''}`} key={c.id}><button className="zap-contact" type="button" onClick={() => openConversation(c)}><ContactAvatar url={c.avatar_url} refreshKey={connection?.status} /><span className="zap-contact-details"><strong>{c.name}</strong><span className="subtle">{[c.phone ? `+${c.phone}` : 'WhatsApp', c.last_kind === 'audio' ? 'Áudio' : c.last_message].filter(Boolean).join(' · ')}</span></span><span className="zap-contact-meta">{c.last_message_at && <time className="zap-contact-time" dateTime={c.last_message_at} title={new Date(c.last_message_at).toLocaleString('pt-BR')}>{contactTime(c.last_message_at)}</time>}{(c.unread_count || 0) > 0 && <span className="zap-contact-unread" aria-label={`${c.unread_count} ${c.unread_count === 1 ? 'mensagem não visualizada' : 'mensagens não visualizadas'}`}>{c.unread_count! > 99 ? '99+' : c.unread_count}</span>}</span></button><button type="button" className="zap-contact-delete" aria-label={`Excluir contato ${c.name}`} title="Excluir contato" disabled={busy} onClick={() => { setDeleteTarget(c); setModal('delete-contact'); }}><Trash2 size={15} /></button></div>)}
    </section>
    {modal === 'delete-contact' && deleteTarget && <Dialog title="Excluir contato" busy={busy} close={() => { setModal(null); setDeleteTarget(null); }}>
      <p className="zap-delete-description">Excluir <strong>{deleteTarget.name}</strong> e o histórico deste contato no Zap?</p>
      <div className="confirm-actions"><button type="button" className="button secondary" disabled={busy} onClick={() => { setModal(null); setDeleteTarget(null); }}>Cancelar</button><button type="button" className="button zap-delete-confirm" disabled={busy} onClick={() => void action(async () => {
        const target = deleteTarget;
        await api(`/zap/contacts/${target.id}`, { method: 'DELETE' });
        contactsRevision.current++;
        setState(previous => previous ? { ...previous, contacts: previous.contacts.filter(item => item.id !== target.id) } : previous);
        if (contact?.id === target.id) { conversationRevision.current++; setContact(null); setMessages([]); }
        setModal(null); setDeleteTarget(null); notify('Contato excluído.');
      })}>{busy ? 'Excluindo…' : 'Excluir contato'}</button></div>
    </Dialog>}
    {modal === 'connection' && <Dialog title="WhatsApp" busy={busy} dismissOnBackdrop={false} close={() => setModal(null)}>
      {connection?.status === 'connected' ? <><p className="subtle">Conectado</p><button className="button secondary" disabled={busy} onClick={() => void action(() => changeConnection(async () => { await api('/zap/connection', { method: 'DELETE' }); return (await api<State>('/zap/state')).connection; }))}>Desconectar</button></> : <form className="zap-form" onSubmit={e => { e.preventDefault(); void action(() => changeConnection(() => api<Connection>('/zap/pair', { method: 'POST', body: JSON.stringify({ phone: accountPhone }) }))); }}>
        <label htmlFor="zap-account">Número do WhatsApp</label><input id="zap-account" type="tel" placeholder="55 11 99999-9999" required disabled={busy} maxLength={40} value={accountPhone} onChange={e => setAccountPhone(e.target.value)} />
        {connection?.error && <p className="inline-error" role="alert">{connection.error}</p>}
        {connection?.code && <><div className="zap-code-actions"><output className="zap-code">{connection.code}</output><button type="button" className="button secondary zap-copy" onClick={async () => {
          const code = connection.code;
          if (!code) return;
          setCopyError('');
          try { await navigator.clipboard.writeText(code); setCopiedCode(code); }
          catch { setCopyError('Não foi possível copiar. Selecione o código e copie manualmente.'); }
        }}><span aria-live="polite">{copiedCode === connection.code ? 'Copiado!' : 'Copiar código'}</span></button></div>{copyError && <p className="inline-error" role="alert">{copyError}</p>}<p className="subtle">No WhatsApp: Aparelhos conectados → Conectar com número de telefone.</p></>}
        <button className="button primary" disabled={busy}>{busy ? 'Conectando…' : connection?.code ? 'Gerar novo código' : 'Gerar código'}</button>
      </form>}
    </Dialog>}
    {modal === 'voice' && <Dialog title="Trocar voz" className="zap-voice-modal" busy={busy} close={() => setModal(null)}>
      <ZapVoicePicker voices={voices} chosen={chosen} onChoose={setChosen} busy={busy} errors={previewErrors}
        onPreviewReady={(voice, url) => {
          failedPreviews.current.delete(url);
          setPreviewErrors(previous => { if (!previous[voice.id]) return previous; const next = { ...previous }; delete next[voice.id]; return next; });
        }}
        onPreviewError={async (voice, url) => {
          if (sessionEnded.current || failedPreviews.current.has(url)) return;
          failedPreviews.current.add(url);
          let message = 'Não foi possível reproduzir a demonstração salva. Nenhum áudio novo foi gerado.';
          try {
            const response = await fetch(url, { headers: { Range: 'bytes=0-0' } });
            if (response.status === 401 || response.status === 403) { handleError(new ApiError('Entre novamente para continuar.', response.status)); return; }
            if (!response.ok) { const body = await response.json().catch(() => ({})); if (typeof body.error === 'string') message = body.error; }
          } catch {}
          if (alive.current) setPreviewErrors(p => ({ ...p, [voice.id]: message }));
        }}
        onSave={() => void action(async () => { await api('/zap/voice', { method: 'PUT', body: JSON.stringify({ voiceId: chosen }) }); setState(s => s ? { ...s, voiceId: chosen } : s); setModal(null); })} />
    </Dialog>}
    {modal === 'conversation' && (!contact||connected) && <ZapConversation contact={state?.contacts.find(item => item.id === contact?.id) || contact} name={name} phone={phone} text={text} sendText={sendText} messages={messages}
      busy={busy} connected={connection?.status === 'connected'} hasVoice={!!state?.voiceId} voiceId={state?.voiceId || null} onSendRecording={sendMessage} loading={loadingMessages} hasOlder={hasOlder} loadingOlder={loadingOlder} historyBusy={historyBusy} onPhoneHistory={() => contact ? syncPhoneHistory(contact.id, messages[0]?.id, true) : Promise.resolve(false)}
      onName={value => { setName(value); key.current = crypto.randomUUID(); }} onPhone={value => { setPhone(value); key.current = crypto.randomUUID(); }}
      onText={value => { setText(value); key.current = crypto.randomUUID(); }} onSendText={value => { setSendText(value); key.current = crypto.randomUUID(); }}
      onClose={() => { conversationRevision.current++; setModal(null); }} onSessionError={handleError}
      onViewed={cursor => {
        const target = contact?.id;
        if (!target || !connectionLive.current || !alive.current || sessionEnded.current || document.visibilityState !== 'visible' || viewingContacts.current.has(target) || (viewedCursors.current.get(target) || 0n) >= BigInt(cursor)) return;
        viewingContacts.current.add(target);
        void api<{ contactId: string; unreadCount: number }>(`/zap/contacts/${target}/read`, { method: 'POST', body: JSON.stringify({ cursor }) }).then(result => {
          if (!alive.current || sessionEnded.current) return;
          viewedCursors.current.set(target, BigInt(cursor)); contactsRevision.current++;
          setState(previous => previous ? { ...previous, contacts: previous.contacts.map(item => item.id === target || item.id === result.contactId ? { ...item, unread_count: result.unreadCount } : item) } : previous);
        }).catch(handleError).finally(() => { viewingContacts.current.delete(target); });
      }}
      onOlder={async () => {
        if (!contact || !messages.length || loadingOlder || !connectionLive.current) return false;
        const revision = conversationRevision.current; setLoadingOlder(true);
        try { const rows = await api<Message[]>(`/zap/contacts/${contact.id}/messages?before=${messages[0].id}`); if (revision === conversationRevision.current) { setMessages(previous => mergeMessages(previous, rows)); setHasOlder(rows.length === 100); } return rows.length > 0; }
        catch (error) { if (revision === conversationRevision.current) { handleError(error); setMessages(previous => [...previous]); } return false; }
        finally { if (revision === conversationRevision.current) setLoadingOlder(false); }
      }}
      onSend={() => void sendMessage()} />}
  </>;
}
