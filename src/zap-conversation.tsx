import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError } from './api';
import { ArrowRight, Check, LoaderCircle, Mic, Pause, Play } from './icons';
import './zap-chat.css';
import { useZapRecorder } from './zap-recorder';
import { ContactAvatar } from './zap-contact-avatar';

export type ZapContact = { id: string; name: string; phone: string | null; avatar_url?: string; last_message?: string | null; last_kind?: string; last_message_at?: string; last_direction?: string; unread_count?: number };
export type ChatMessage = { id: string; text: string; status: string; error: string | null; has_audio: boolean; audio_ready?: boolean; read_cursor?: string | null; sort_seq?: string; created_at: string; direction: 'incoming' | 'outgoing'; kind: 'text' | 'audio'; delivery_state?: 'sent' | 'delivered' | 'read' | null };
const labels: Record<string, string> = { pending: 'Na fila', processing: 'Preparando envio', sent: 'Enviado', failed: 'Falhou', uncertain: 'Conferir envio' };
const clock = (value: number) => { const n = Number.isFinite(value) ? Math.floor(value) : 0; return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`; };
export function contactInitials(name: string) { return name.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join('').toLocaleUpperCase(); }

function ChatAudio({ message, onSessionError }: { message: ChatMessage; onSessionError: (error: unknown) => void }) {
  const ref = useRef<HTMLAudioElement>(null), mounted = useRef(true);
  const [playing, setPlaying] = useState(false), [waiting, setWaiting] = useState(false), [error, setError] = useState('');
  const [time, setTime] = useState(0), [duration, setDuration] = useState(0), [speed, setSpeed] = useState(1);
  const url = `/api/zap/messages/${message.id}/audio`;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  return <div className="zap-chat-audio">
    <audio ref={ref} src={url} preload={message.audio_ready ? 'metadata' : 'none'} aria-label={message.direction === 'incoming' ? 'Áudio recebido' : 'Áudio enviado'}
      onPlay={e => { setPlaying(true); const current = e.currentTarget; current.closest('.zap-chat-shell')?.querySelectorAll('audio').forEach(player => { if (player !== current) player.pause(); }); }}
      onPause={() => { setPlaying(false); setWaiting(false); }} onEnded={() => setPlaying(false)}
      onWaiting={() => setWaiting(true)} onCanPlay={() => setWaiting(false)} onLoadedData={() => setError('')}
      onDurationChange={e => setDuration(e.currentTarget.duration)} onTimeUpdate={e => setTime(e.currentTarget.currentTime)}
      onError={async () => {
        setPlaying(false); setWaiting(false);
        let reason = 'Não foi possível carregar o áudio.';
        try {
          const response = await fetch(`${url}?check=1`);
          if (response.status === 401 || response.status === 403) { if (mounted.current) onSessionError(new ApiError('Entre novamente para continuar.', response.status)); return; }
          const body = await response.json().catch(() => ({})); if (typeof body.error === 'string') reason = body.error;
        } catch {}
        if (mounted.current) setError(reason);
      }} />
    <div className="zap-chat-audio-controls">
      <button type="button" className="zap-chat-play" aria-label={`${playing ? 'Pausar' : 'Reproduzir'} áudio ${message.direction === 'incoming' ? 'recebido' : 'enviado'}`} disabled={!!error} onClick={async () => {
        if (!ref.current) return;
        if (playing) { ref.current.pause(); return; }
        try { setWaiting(true); await ref.current.play(); setWaiting(false); } catch { setWaiting(false); }
      }}>{waiting ? <LoaderCircle className="zap-sample-loading" size={20} /> : playing ? <Pause size={20} /> : <Play size={20} />}</button>
      <div className="zap-chat-audio-track"><input aria-label="Posição do áudio" type="range" min="0" max={Number.isFinite(duration) && duration > 0 ? duration : 1} step="0.1" value={time} disabled={!duration || !Number.isFinite(duration) || !!error} onChange={e => { if (ref.current) ref.current.currentTime = Number(e.target.value); setTime(Number(e.target.value)); }} /><span>{clock(time)} / {clock(duration)}</span></div>
      <button type="button" className="zap-chat-speed" aria-label={`Velocidade do áudio: ${speed}x`} onClick={() => { const next = speed === 1 ? 1.5 : speed === 1.5 ? 2 : 1; setSpeed(next); if (ref.current) ref.current.playbackRate = next; }}>{speed}x</button>
    </div>
    {error && <div className="zap-chat-audio-error"><p role="alert">{error}</p><button type="button" onClick={async () => { setError(''); setWaiting(true); const player = ref.current; if (!player) return; player.load(); player.playbackRate = speed; try { await player.play(); } catch {} finally { if (mounted.current) setWaiting(false); } }}>Tentar novamente</button></div>}
  </div>;
}

function dayLabel(date: Date) {
  const today = new Date(), yesterday = new Date(); yesterday.setDate(today.getDate() - 1);
  return date.toDateString() === today.toDateString() ? 'Hoje' : date.toDateString() === yesterday.toDateString() ? 'Ontem' : date.toLocaleDateString('pt-BR', { day: 'numeric', month: 'long', year: date.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
}

export function ZapConversation({ contact, name, phone, text, sendText, messages, busy, connected, hasVoice, voiceId, onSendRecording, loading, hasOlder, loadingOlder, historyBusy, onPhoneHistory, onName, onPhone, onText, onSendText, onSend, onOlder, onClose, onViewed, onSessionError }: {
  contact: ZapContact | null; name: string; phone: string; text: string; sendText: boolean; messages: ChatMessage[]; busy: boolean; connected: boolean; hasVoice: boolean; voiceId: string | null; onSendRecording: (id: string) => Promise<boolean>;
  loading: boolean; hasOlder: boolean; loadingOlder: boolean; historyBusy: boolean; onPhoneHistory: () => Promise<boolean>; onName: (value: string) => void; onPhone: (value: string) => void; onText: (value: string) => void; onSendText: (value: boolean) => void;
  onSend: () => void; onOlder: () => Promise<boolean>; onClose: () => void; onViewed: (cursor: string) => void; onSessionError: (error: unknown) => void;
}) {
  const recorder = useZapRecorder({ contactId: contact?.id, voiceId, busy, send: onSendRecording, report: onSessionError, canSend: connected && (!!contact || (!!name.trim() && !!phone.trim())) });
  const dialog = useRef<HTMLDialogElement>(null), thread = useRef<HTMLDivElement>(null), textarea = useRef<HTMLTextAreaElement>(null);
  const atBottom = useRef(true), previousScroll = useRef<{ height: number; top: number; firstId: string } | null>(null);
  const [showLatest, setShowLatest] = useState(false);
  useEffect(() => {
    const el = dialog.current; el?.showModal();
    const viewport = window.visualViewport;
    const resize = () => {
      const mobile = window.matchMedia('(max-width: 600px)').matches;
      el?.style.setProperty('--zap-chat-height', `${mobile ? viewport?.height || innerHeight : Math.min(840, (viewport?.height || innerHeight) - 48)}px`);
      el?.style.setProperty('--zap-chat-top', `${mobile ? viewport?.offsetTop || 0 : 0}px`);
      if (atBottom.current && thread.current) thread.current.scrollTop = thread.current.scrollHeight;
    };
    resize(); viewport?.addEventListener('resize', resize); viewport?.addEventListener('scroll', resize); window.addEventListener('resize', resize);
    return () => { viewport?.removeEventListener('resize', resize); viewport?.removeEventListener('scroll', resize); window.removeEventListener('resize', resize); el?.close(); };
  }, []);
  useLayoutEffect(() => {
    const el = thread.current; if (!el) return;
    if (previousScroll.current && previousScroll.current.firstId === messages[0]?.id) return;
    if (previousScroll.current) { el.scrollTop = previousScroll.current.top + el.scrollHeight - previousScroll.current.height; previousScroll.current = null; }
    else if (atBottom.current) { el.scrollTop = el.scrollHeight; setShowLatest(false); }
    else setShowLatest(true);
  }, [messages]);
  useLayoutEffect(() => { const el = textarea.current; if (el) { el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 116)}px`; } }, [text, recorder.active]);
  const readCursor = messages.reduce((cursor, message) => message.read_cursor && BigInt(message.read_cursor) > BigInt(cursor) ? message.read_cursor : cursor, '0');
  const markViewed = () => { if (contact && !loading && atBottom.current && document.visibilityState === 'visible' && readCursor !== '0') onViewed(readCursor); };
  useEffect(() => {
    markViewed();
    document.addEventListener('visibilitychange', markViewed); window.addEventListener('focus', markViewed);
    return () => { document.removeEventListener('visibilitychange', markViewed); window.removeEventListener('focus', markViewed); };
  }, [readCursor, loading, onViewed]);
  const submit = (e: FormEvent) => { e.preventDefault(); if (recorder.active) return; atBottom.current = true; onSend(); };
  const title = contact?.name || 'Nova conversa';
  return <dialog ref={dialog} className="modal zap-chat-modal" aria-label={title} onCancel={e => { e.preventDefault(); if (!busy && !recorder.locked) onClose(); }}>
    <div className="zap-chat-shell">
      <header className="zap-chat-header"><button type="button" className="icon-button zap-chat-back" aria-label="Fechar" disabled={busy || recorder.locked} onClick={onClose}><ArrowRight size={22} /></button><ContactAvatar className="zap-chat-avatar" url={contact?.avatar_url} refreshKey={connected ? 'connected' : 'disconnected'} /><div className="zap-chat-person"><h2>{title}</h2><p>{contact?.phone ? `+${contact.phone}` : contact ? 'WhatsApp' : 'Novo contato'}<span className={`zap-chat-connection${connected ? ' is-connected' : ''}`}>{connected ? 'Conectado' : 'Desconectado'}</span></p></div><span className="zap-chat-header-icon"><Mic size={20} /></span></header>
      <form className="zap-chat-form" onSubmit={submit}>
        {!contact && <div className="zap-chat-new-contact"><label>Nome da pessoa<input required maxLength={100} autoComplete="name" value={name} disabled={busy} placeholder="Nome do contato" onChange={e => onName(e.target.value)} /></label><label>Número do WhatsApp<input required type="tel" maxLength={40} autoComplete="tel" value={phone} disabled={busy} placeholder="55 11 99999-9999" onChange={e => onPhone(e.target.value)} /></label></div>}
        <div className="zap-chat-thread-wrap"><div ref={thread} className="zap-chat-messages" role="region" aria-label="Mensagens da conversa" aria-busy={loading} tabIndex={0} onScroll={e => { const el = e.currentTarget; atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; if (atBottom.current) { setShowLatest(false); markViewed(); } }}>
          {hasOlder && <button type="button" className="zap-chat-load-older" disabled={loadingOlder} onClick={async () => { if (thread.current) previousScroll.current = { height: thread.current.scrollHeight, top: thread.current.scrollTop, firstId: messages[0]?.id }; const added = await onOlder(); if (!added) previousScroll.current = null; }}>{loadingOlder ? 'Carregando…' : 'Carregar mensagens anteriores'}</button>}
          {contact && !hasOlder && !loading && <button type="button" className="zap-chat-load-older" disabled={historyBusy} onClick={async () => { if (thread.current) previousScroll.current = { height: thread.current.scrollHeight, top: thread.current.scrollTop, firstId: messages[0]?.id }; const added = await onPhoneHistory(); if (!added) previousScroll.current = null; }}>{historyBusy ? 'Buscando histórico…' : 'Buscar histórico no WhatsApp'}</button>}
          {loading && !messages.length ? <div className="zap-chat-empty"><LoaderCircle size={26} className="zap-sample-loading" /><p>Carregando conversa…</p></div> : !messages.length ? <div className="zap-chat-empty"><span><Mic size={28} /></span><strong>Comece a conversa</strong></div> : messages.map((message, index) => {
            const date = new Date(message.created_at), previous = messages[index - 1];
            const outgoing = message.direction !== 'incoming';
            return <div className="zap-chat-message-group" key={message.id}>
              {(!previous || new Date(previous.created_at).toDateString() !== date.toDateString()) && <div className="zap-chat-day"><span>{dayLabel(date)}</span></div>}
              <article data-message-id={message.id} className={`zap-chat-bubble ${outgoing ? 'is-outgoing' : 'is-incoming'}${message.kind === 'audio' ? ' is-audio' : ''}`} aria-label={`${outgoing ? 'Mensagem enviada' : 'Mensagem recebida'} às ${date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`}>
                {message.text && <p className="zap-chat-text">{message.text}</p>}
                {message.has_audio && <ChatAudio message={message} onSessionError={onSessionError} />}
                {message.kind === 'audio' && !message.has_audio && message.status === 'processing' && <div className="zap-chat-preparing"><LoaderCircle size={16} className="zap-sample-loading" />Gerando áudio…</div>}
                {message.error && (message.status === 'failed' || message.status === 'uncertain') && <p className="zap-chat-send-error" role="alert">{message.error}</p>}
                <footer className="zap-chat-message-meta">{outgoing && message.status !== 'sent' && <span>{labels[message.status]}</span>}<time dateTime={message.created_at}>{date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}</time>{outgoing && message.status === 'sent' && <span className={`zap-chat-checks${message.delivery_state === 'read' ? ' is-read' : ''}`} aria-label={message.delivery_state === 'read' ? 'Lida' : message.delivery_state === 'delivered' ? 'Entregue' : 'Enviada'}><Check size={14} />{(message.delivery_state === 'delivered' || message.delivery_state === 'read') && <Check size={14} />}</span>}</footer>
              </article>
            </div>;
          })}
        </div>{showLatest && <button type="button" className="zap-chat-latest" onClick={() => { if (thread.current) thread.current.scrollTop = thread.current.scrollHeight; atBottom.current = true; setShowLatest(false); markViewed(); }}>Ir para o fim <ArrowRight size={15} /></button>}</div>
        <div className="zap-chat-composer">
          {!connected && <p className="zap-chat-notice">Conecte seu WhatsApp para enviar.</p>}
          {!sendText && !hasVoice && <p className="zap-chat-notice">Selecione uma voz em Trocar voz.</p>}
          {recorder.panel}
          <div className="zap-chat-compose-row">{!recorder.active && <textarea ref={textarea} aria-label="Mensagem" required maxLength={2000} rows={1} placeholder={sendText ? 'Escreva sua mensagem…' : 'Escreva para enviar em áudio…'} disabled={busy} value={text} onChange={e => onText(e.target.value)} />}{recorder.active && <span className="zap-record-mode">Mensagem de voz</span>}{recorder.trigger}{!recorder.active && <button type="submit" className="zap-chat-send" aria-label="Enviar" disabled={busy || !connected || (!sendText && !hasVoice) || !text.trim()}>{busy ? <LoaderCircle size={22} className="zap-sample-loading" /> : <ArrowRight size={23} />}</button>}</div>
          {!recorder.active && <div className="zap-chat-compose-options"><label className="zap-chat-text-toggle"><input type="checkbox" checked={sendText} disabled={busy} onChange={e => onSendText(e.target.checked)} /><span>Enviar como texto</span></label><span className="zap-chat-mode">{text.length > 1700 ? `${text.length} / 2.000` : sendText ? 'Texto' : <><Mic size={13} />Áudio · voz padrão</>}</span></div>}
        </div>
      </form>
    </div>
  </dialog>;
}
