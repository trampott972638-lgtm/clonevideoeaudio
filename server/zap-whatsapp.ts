import makeWASocket, { Browsers, BufferJSON, DisconnectReason, downloadMediaMessage, initAuthCreds, proto, type AuthenticationCreds, type SignalDataTypeMap, type WAMessage, type WAMessageUpdate, type WAVersion, type BaileysEventMap } from '@whiskeysockets/baileys';
import pino from 'pino';
import type { Db } from './db.js';
import { AppError } from './errors.js';
import { directJid, MAX_CHAT_AUDIO_BYTES, trustedChatAudio } from './zap-chat.js';
import type { Config } from './config.js';
import { voiceNoteMetadata, type VoiceNoteMetadata } from './zap-voice-note.js';
import { whatsappWebVersion, whatsappRetryDelay, type WhatsAppWebVersion } from './zap-whatsapp-version.js';
import { whatsappReadState } from './zap-read-state.js';

type ConnectionRuntime = { versions?: Pick<WhatsAppWebVersion, 'get' | 'reject'>; now?: () => number; retryDelay?: (attempt: number, code?: number) => number };
type Session = { socket: ReturnType<typeof makeWASocket>; status: string; code?: string; error?: string; linked: boolean; closed: boolean; epoch: number; connectedAt?: number; version?: WAVersion; pairingReady: Promise<void>; timer?: ReturnType<typeof setTimeout>; writes: Promise<unknown>; authWrites: Set<Promise<unknown>>; incoming: Promise<void>; history: Promise<void> };

export class WhatsAppConnections {
  private sessions = new Map<string, Session>();
  onMessages?: (owner: string, messages: WAMessage[]) => Promise<void>;
  onReceipts?: (owner: string, updates: WAMessageUpdate[]) => Promise<void>;
  onHistory?: (owner: string, history: BaileysEventMap['messaging-history.set']) => Promise<void>;
  onContacts?: (owner: string, contacts: BaileysEventMap['contacts.update']) => Promise<void>;
  onChats?: (owner: string, chats: BaileysEventMap['chats.update'], snapshot?: boolean) => Promise<void>;
  private opening = new Map<string, Promise<void>>();
  private stopped = false;
  private mutations = new Set<string>();
  private retries = new Map<string, number>();
  private epochs = new Map<string, number>();
  private versions?: Pick<WhatsAppWebVersion, 'get' | 'reject'>;
  constructor(private db: Db, private createSocket: typeof makeWASocket = makeWASocket, private mediaConfig?: Config, private runtime: ConnectionRuntime = {}) {
    this.versions = runtime.versions || (createSocket === makeWASocket ? whatsappWebVersion : undefined);
  }

  async ensure(owner: string, pairing = false) {
    if (this.sessions.has(owner)) return;
    if (this.opening.has(owner)) return this.opening.get(owner);
    const work = this.open(owner, pairing).finally(() => this.opening.delete(owner));
    this.opening.set(owner, work);
    return work;
  }
  private async open(owner: string, pairing: boolean) {
    if (this.stopped) return;
    const epoch = this.epochs.get(owner) || 0;
    if (!(await this.db.query('SELECT id FROM users WHERE id=$1 AND active=true', [owner])).rows.length) throw new AppError(403, 'Este acesso foi encerrado.');
    const stored = await this.db.query('SELECT value FROM zap_auth WHERE owner_id=$1 AND key=$2', [owner, 'creds']);
    if (!stored.rows.length && !pairing) return;
    const creds: AuthenticationCreds = stored.rows.length ? JSON.parse(stored.rows[0].value, BufferJSON.reviver) : initAuthCreds();
    if (!pairing && !creds.registered && !creds.account) return;
    const version = await this.versions?.get();
    if (this.stopped || (this.epochs.get(owner) || 0) !== epoch) return;
    const authWrites = new Set<Promise<unknown>>();
    const write = async (key: string, value: unknown) => {
      if ((this.epochs.get(owner) || 0) !== epoch) return;
      const saving = value == null ? this.db.query('DELETE FROM zap_auth WHERE owner_id=$1 AND key=$2', [owner, key]) : this.db.query('INSERT INTO zap_auth(owner_id,key,value) SELECT id,$2,$3 FROM users WHERE id=$1 AND active=true ON CONFLICT(owner_id,key) DO UPDATE SET value=EXCLUDED.value', [owner, key, JSON.stringify(value, BufferJSON.replacer)]);
      authWrites.add(saving);
      try { await saving; } finally { authWrites.delete(saving); }
    };
    let pairingReady!: () => void, pairingFailed!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => { pairingReady = resolve; pairingFailed = reject; });
    void ready.catch(() => {});
    // Desktop + full history advertises DARWIN/WIN32 and can be rejected with
    // 428 before authentication. Keep the known working WEB_BROWSER profile;
    // history reception and on-demand retrieval remain enabled independently.
    const socket = this.createSocket({ ...(version ? { version } : {}), logger: pino({ level: 'silent' }), browser: Browsers.ubuntu('Chrome'), qrTimeout: 180000, markOnlineOnConnect: false, syncFullHistory: true, auth: { creds, keys: {
      get: async (type, ids) => {
        if ((this.epochs.get(owner) || 0) !== epoch) return {};
        const result: Record<string, SignalDataTypeMap[typeof type]> = {};
        for (const id of ids) {
          const { rows } = await this.db.query('SELECT value FROM zap_auth WHERE owner_id=$1 AND key=$2', [owner, `${type}:${id}`]);
          if (rows.length) {
            let value = JSON.parse(rows[0].value, BufferJSON.reviver);
            if (type === 'app-state-sync-key') value = proto.Message.AppStateSyncKeyData.fromObject(value);
            result[id] = value;
          }
        }
        return (this.epochs.get(owner) || 0) === epoch ? result : {};
      },
      set: async data => {
        for (const [type, entries] of Object.entries(data)) for (const [id, value] of Object.entries(entries || {})) await write(`${type}:${id}`, value);
      },
    } } });
    const session: Session = { socket, status: 'connecting', writes: Promise.resolve(), authWrites, incoming: Promise.resolve(), history: Promise.resolve(), linked: Boolean(creds.account || creds.registered), closed: false, epoch, version, pairingReady: ready };
    this.sessions.set(owner, session);
    const enqueue = (work: () => Promise<void> | undefined) => {
      if (this.sessions.get(owner) !== session) return;
      session.incoming = session.incoming.then(async () => { if (this.sessions.get(owner) === session) await work(); }).catch(() => { console.error(JSON.stringify({ event: 'whatsapp_inbox_update_failed', owner })); });
    };
    socket.ev.on('messages.upsert', ({ messages }) => enqueue(() => this.onMessages?.(owner, messages)));
    const history = (work: () => Promise<void> | undefined) => {
      session.history = session.history.then(async () => { if (this.sessions.get(owner) === session) await work(); }).catch(() => { console.error(JSON.stringify({ event: 'whatsapp_history_update_failed', owner })); });
    };
    socket.ev.on('messaging-history.set', payload => this.onHistory ? history(() => this.onHistory?.(owner, payload)) : enqueue(() => this.onMessages?.(owner, payload.messages)));
    socket.ev.on('contacts.upsert', contacts => history(() => this.onContacts?.(owner, contacts)));
    socket.ev.on('contacts.update', contacts => history(() => this.onContacts?.(owner, contacts)));
    socket.ev.on('lid-mapping.update', mapping => history(() => this.onContacts?.(owner, [{ id: mapping.lid, phoneNumber: mapping.pn }])));
    socket.ev.on('chats.upsert', chats => history(() => this.onChats?.(owner, chats, true)));
    // Read notifications must stay in order with live messages, even while a
    // large historical batch is being imported on the separate history queue.
    socket.ev.on('chats.update', chats => enqueue(() => this.onChats?.(owner, chats, false)));
    socket.ev.on('messages.update', updates => enqueue(() => this.onReceipts?.(owner, updates)));
    socket.ev.on('message-receipt.update', updates => enqueue(() => this.onReceipts?.(owner, updates.map(({ key, receipt }) => ({ key, update: { status: receipt.readTimestamp ? 4 : 3 } })))));
    socket.ev.on('creds.update', () => {
      if (this.sessions.get(owner) !== session) return;
      session.writes = session.writes.then(() => write('creds', creds)).catch(() => { session.status = 'error'; socket.end(new Error('Credential persistence failed')); });
    });
    socket.ev.on('connection.update', update => {
      if (this.sessions.get(owner) !== session || session.closed) return;
      // The transport opening precedes the WhatsApp handshake. The first pairing
      // challenge signals readiness, even when no QR is displayed to the user.
      if (update.qr) pairingReady();
      if (update.isNewLogin) session.linked = true;
      if (update.connection === 'open') {
        clearTimeout(session.timer); session.connectedAt = (this.runtime.now || Date.now)();
        session.status = 'connected'; session.code = undefined; session.error = undefined;
        creds.registered = true;
        session.writes = session.writes.then(() => write('creds', creds)).catch(() => { session.status = 'error'; socket.end(new Error('Credential persistence failed')); });
      }
      if (update.connection === 'close') {
        session.closed = true;
        clearTimeout(session.timer);
        const code = (update.lastDisconnect?.error as { output?: { statusCode?: number } })?.output?.statusCode;
        if (code === 405) this.versions?.reject(session.version);
        console.warn(JSON.stringify({ event: 'whatsapp_connection_closed', statusCode: code ?? null, phase: session.status, clientVersion: session.version?.join('.') || 'bundled' }));
        pairingFailed(new AppError(409, 'A conexão com o WhatsApp foi interrompida. Gere um novo código.'));
        session.status = 'disconnected';
        session.code = undefined;
        session.error = code === DisconnectReason.timedOut ? 'O pareamento expirou. Gere um novo código.' : 'O WhatsApp interrompeu a conexão. Gere um novo código.';
        if (code === DisconnectReason.loggedOut) {
          this.retries.delete(owner);
          session.writes = session.writes.then(() => this.db.query('DELETE FROM zap_auth WHERE owner_id=$1', [owner])).catch(() => {});
        } else if (code === DisconnectReason.connectionReplaced || code === DisconnectReason.forbidden || code === DisconnectReason.multideviceMismatch) {
          this.retries.delete(owner);
          session.error = code === DisconnectReason.connectionReplaced ? 'Outra conexão assumiu esta sessão do WhatsApp. Verifique se há outro servidor usando a mesma conta.' : 'O WhatsApp recusou esta conexão. Confira os aparelhos conectados antes de parear novamente.';
        } else if ((creds.registered || session.linked) && !this.stopped) {
          this.reconnect(owner, session, code);
        } else session.status = 'disconnected';
      }
    });
  }
  private reconnect(owner: string, session: Session, code?: number) {
    if (this.stopped || this.sessions.get(owner) !== session) return;
    clearTimeout(session.timer);
    const now = (this.runtime.now || Date.now)();
    const stable = session.connectedAt !== undefined && now - session.connectedAt >= 60000;
    const attempt = (stable ? 0 : this.retries.get(owner) || 0) + 1;
    session.connectedAt = undefined;
    this.retries.set(owner, attempt);
    session.status = 'connecting';
    session.error = 'Reconectando ao WhatsApp. A sessão foi mantida.';
    const wait = (this.runtime.retryDelay || whatsappRetryDelay)(attempt, code);
    console.info(JSON.stringify({ event: 'whatsapp_reconnect_scheduled', statusCode: code ?? null, attempt, delayMs: wait }));
    session.timer = setTimeout(() => {
      void (async () => {
        await session.writes;
        await Promise.allSettled([...session.authWrites]);
        if (this.stopped || this.sessions.get(owner) !== session) return;
        session.socket.end(undefined);
        this.sessions.delete(owner);
        try { await this.ensure(owner); }
        catch (error) {
          if (this.stopped || this.sessions.has(owner) || (this.epochs.get(owner) || 0) !== session.epoch) return;
          this.sessions.set(owner, session);
          if (error instanceof AppError && error.status === 403) { session.status = 'disconnected'; session.error = error.message; this.retries.delete(owner); return; }
          this.reconnect(owner, session, code);
          session.error = error instanceof AppError ? error.message : 'Não foi possível reconectar agora. A sessão foi mantida; tentaremos novamente.';
        }
      })().catch(() => { if (!this.stopped && this.sessions.get(owner) === session) this.reconnect(owner, session, code); });
    }, wait);
    session.timer.unref();
  }
  async status(owner: string): Promise<{ status: string; code: string | null; error?: string | null }> {
    if (!this.mutations.has(owner)) await this.ensure(owner);
    const s = this.sessions.get(owner);
    return { status: s?.status || (this.mutations.has(owner) ? 'connecting' : 'disconnected'), code: s?.code || null, error: s?.error || null };
  }
  async pair(owner: string, phone: string) {
    if (this.mutations.has(owner)) throw new AppError(409, 'Aguarde a tentativa de conexão em andamento.');
    this.mutations.add(owner);
    try {
    await this.disconnectSession(owner);
    await this.ensure(owner, true);
    const session = this.sessions.get(owner)!;
    // Wait for the server pairing challenge, not just the WebSocket transport.
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([session.pairingReady, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new AppError(504, 'O WhatsApp não respondeu. Tente conectar novamente.')), 30000); })]); }
    finally { clearTimeout(timeout); }
    const code = await session.socket.requestPairingCode(phone);
    if (this.sessions.get(owner) !== session || session.closed || session.status === 'disconnected') throw new AppError(409, 'A conexão foi interrompida. Gere um novo código.');
    session.code = code;
    session.status = 'pairing';
    return { status: session.status, code: session.code };
    } catch (error) {
      const session = this.sessions.get(owner);
      if (session && session.status !== 'connected') {
        session.socket.end(undefined);
        session.status = 'disconnected'; session.code = undefined;
        session.error = error instanceof AppError ? error.message : 'Não foi possível gerar o código. Tente novamente.';
      }
      throw error instanceof AppError ? error : new AppError(502, 'Não foi possível gerar o código. Tente novamente.');
    } finally { this.mutations.delete(owner); }
  }
  async disconnect(owner: string) {
    if (this.mutations.has(owner)) throw new AppError(409, 'Aguarde a tentativa de conexão em andamento.');
    this.mutations.add(owner);
    try { await this.disconnectSession(owner); } finally { this.mutations.delete(owner); }
  }
  async revoke(owner: string) { await this.disconnectSession(owner); }
  private async disconnectSession(owner: string) {
    this.epochs.set(owner, (this.epochs.get(owner) || 0) + 1);
    await this.opening.get(owner)?.catch(() => {});
    const session = this.sessions.get(owner);
    this.sessions.delete(owner);
    this.retries.delete(owner);
    if (session) {
      clearTimeout(session.timer);
      if (session.status === 'connected') await session.socket.logout().catch(() => {});
      session.socket.end(undefined);
      await session.writes;
      await Promise.allSettled([...session.authWrites]);
      await session.incoming;
      await session.history;
    }
    await this.db.query('DELETE FROM zap_auth WHERE owner_id=$1', [owner]);
  }
  private async sendPayload(owner: string, recipient: string, content: Parameters<ReturnType<typeof makeWASocket>['sendMessage']>[1], messageId?: string) {
    const active = await this.db.query('SELECT id FROM users WHERE id=$1 AND active=true', [owner]);
    if (!active.rows.length) throw new AppError(403, 'Acesso bloqueado.');
    await this.ensure(owner);
    const session = this.sessions.get(owner);
    if (session?.status !== 'connected') throw new AppError(409, 'Conecte seu WhatsApp no menu Zap.');
    const jid = directJid(recipient.includes('@') ? recipient : `${recipient}@s.whatsapp.net`);
    if (!jid) throw new AppError(400, 'Contato inválido.');
    const result = await session.socket.sendMessage(jid, content, { messageId });
    if (!result?.key.id) throw new Error('WhatsApp não confirmou o envio.');
    return result.key.id;
  }
  async send(owner: string, phone: string, file: string, messageId?: string) {
    let metadata: VoiceNoteMetadata | undefined;
    if (this.mediaConfig) {
      try { metadata = await voiceNoteMetadata(this.mediaConfig, file); }
      catch { console.warn(JSON.stringify({ event: 'zap_voice_note_metadata_unavailable', owner })); }
    }
    return this.sendPayload(owner, phone, { audio: { url: file }, mimetype: 'audio/ogg; codecs=opus', ptt: true, ...metadata }, messageId);
  }
  async sendText(owner: string, recipient: string, text: string, messageId?: string) { return this.sendPayload(owner, recipient, { text }, messageId); }
  async resolvePhone(owner: string, jid: string) {
    return (await this.sessions.get(owner)?.socket.signalRepository?.lidMapping?.getPNForLID(jid)) || undefined;
  }
  async profilePhoto(owner: string, jid: string, phone?: string | null) {
    const session = this.sessions.get(owner);
    if (session?.status !== 'connected') throw new AppError(409, 'Conecte seu WhatsApp.');
    const pn = phone && /^[1-9]\d{7,14}$/.test(phone) ? `${phone}@s.whatsapp.net` : jid.endsWith('@lid') ? directJid(await this.resolvePhone(owner, jid)) : undefined;
    const addresses = [...new Set([pn, directJid(jid)].filter(Boolean) as string[])];
    const deadline = Date.now() + 12000;
    for (const type of ['preview', 'image'] as const) for (const address of addresses) {
      if (this.sessions.get(owner) !== session || session.status !== 'connected') throw new AppError(409, 'Conecte seu WhatsApp.');
      const timeoutMs = Math.min(5000, deadline - Date.now());
      if (timeoutMs <= 0) throw new AppError(504, 'A consulta da foto demorou demais.');
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const url = await Promise.race([session.socket.profilePictureUrl(address, type, timeoutMs), new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new AppError(504, 'A consulta da foto demorou demais.')), timeoutMs); })]);
        if (url) return url;
      } catch (error) {
        const status = (error as { output?: { statusCode?: number }; status?: number }).output?.statusCode || (error as AppError).status;
        if (status !== 404 && status !== 400) throw error;
      } finally { clearTimeout(timeout); }
    }
    return undefined;
  }

  async readState(owner: string) {
    const session = this.sessions.get(owner);
    if (!session || session.status !== 'connected') throw new AppError(409, 'Conecte seu WhatsApp.');
    const reads = await whatsappReadState(session.socket);
    if (this.sessions.get(owner) !== session || session.closed) throw new AppError(409, 'O WhatsApp desconectou durante a sincronização.');
    const resolved = await Promise.all(reads.map(async read => ({ ...read, jid: read.jid.endsWith('@lid') ? (await this.resolvePhone(owner, read.jid)) || read.jid : read.jid })));
    return resolved;
  }
  async requestHistory(owner: string, key: { remoteJid: string; id: string; fromMe: boolean }, timestamp: number) {
    const session = this.sessions.get(owner);
    if (session?.status !== 'connected') throw new AppError(409, 'Conecte seu WhatsApp para sincronizar o histórico.');
    return session.socket.fetchMessageHistory(100, key, timestamp);
  }
  async downloadAudio(owner: string, message: WAMessage) {
    const active = await this.db.query('SELECT id FROM users WHERE id=$1 AND active=true', [owner]);
    if (!active.rows.length) throw new AppError(403, 'Este acesso foi encerrado.');
    const session = this.sessions.get(owner);
    if (session?.status !== 'connected') throw new AppError(409, 'Conecte seu WhatsApp para baixar o áudio.');
    let stream: Awaited<ReturnType<typeof downloadMediaMessage<'stream'>>> | undefined, expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = (async () => {
      try { stream = await downloadMediaMessage(trustedChatAudio(message), 'stream', { host: 'mmg.whatsapp.net' }); }
      catch (error) {
        const failure = error as { status?: number; output?: { statusCode?: number } };
        const status = failure.status ?? failure.output?.statusCode;
        if (expired || (status !== 404 && status !== 410)) throw error;
        if (this.sessions.get(owner) !== session || session.status !== 'connected') throw new AppError(409, 'Conecte seu WhatsApp para baixar o áudio.');
        const refreshed = await session.socket.updateMediaMessage(message);
        if (expired) throw new AppError(504, 'O download do áudio demorou demais. Tente novamente.');
        stream = await downloadMediaMessage(trustedChatAudio(refreshed), 'stream', { host: 'mmg.whatsapp.net' });
      }
      if (expired) { stream.destroy(); throw new AppError(504, 'O download do áudio demorou demais. Tente novamente.'); }
      const chunks: Buffer[] = []; let size = 0;
      try {
        for await (const value of stream) {
          const chunk = Buffer.from(value); size += chunk.length;
          if (size > MAX_CHAT_AUDIO_BYTES) throw new AppError(413, 'Este áudio excede o limite de 20 MB.');
          chunks.push(chunk);
        }
      } finally { stream.destroy(); }
      return Buffer.concat(chunks);
    })();
    try { return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => { expired = true; stream?.destroy(); reject(new AppError(504, 'O download do áudio demorou demais. Tente novamente.')); }, 30000); })]); }
    finally { clearTimeout(timer); }
  }
  async restore() {
    const owners = await this.db.query("SELECT a.owner_id FROM zap_auth a JOIN users u ON u.id=a.owner_id WHERE a.key='creds' AND u.active=true");
    for (const row of owners.rows) await this.ensure(row.owner_id).catch(() => console.error('Não foi possível restaurar uma conexão do Zap.'));
  }
  async ready(owner: string) {
    await this.ensure(owner);
    for (let attempt = 0; attempt < 20 && this.sessions.get(owner)?.status === 'connecting'; attempt++) await new Promise(resolve => setTimeout(resolve, 500));
    if (this.sessions.get(owner)?.status !== 'connected') throw new AppError(409, 'Conecte seu WhatsApp no menu Zap.');
  }
  async stop() {
    this.stopped = true;
    await Promise.allSettled([...this.opening.values()]);
    for (const session of this.sessions.values()) { clearTimeout(session.timer); session.socket.end(undefined); await session.writes; await Promise.allSettled([...session.authWrites]); await session.incoming; await session.history; }
    this.sessions.clear();
    this.retries.clear();
  }
}
