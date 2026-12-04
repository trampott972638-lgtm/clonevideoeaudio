import { randomUUID } from 'node:crypto';
import { BufferJSON, normalizeMessageContent, proto, type WAMessage, type WAMessageUpdate } from '@whiskeysockets/baileys';
import { transaction, type Db } from './db.js';
import { AppError } from './errors.js';
import { upsertChatContact, whatsappTime } from './zap-contacts.js';

export const MAX_CHAT_AUDIO_BYTES = 20 * 1024 * 1024;
const audioTypes = new Set(['audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/webm', 'audio/wav']);
export function chatAudioType(value?: string | null) { const mime = value?.split(';')[0].trim().toLowerCase(); return mime && audioTypes.has(mime) ? mime : 'audio/ogg'; }
export function directJid(value?: string | null) {
  if (!value) return undefined;
  const match = /^(\d+)(?::\d+)?@(s\.whatsapp\.net|lid)$/.exec(value);
  return match ? `${match[1]}@${match[2]}` : undefined;
}
export function trustedChatAudio(message: WAMessage): WAMessage {
  const audio = normalizeMessageContent(message.message)?.audioMessage;
  if (!audio) throw new AppError(400, 'Mensagem de áudio inválida.');
  if (audio.directPath && (!/^\/(?!\/)/.test(audio.directPath) || /[\\\x00-\x20]/.test(audio.directPath))) throw new AppError(400, 'Endereço de áudio inválido.');
  const url = audio.directPath ? `https://mmg.whatsapp.net${audio.directPath}` : audio.url;
  let parsed: URL;
  try { parsed = new URL(url || ''); } catch { throw new AppError(400, 'Endereço de áudio inválido.'); }
  if (parsed.protocol !== 'https:' || parsed.port || parsed.username || parsed.password || !(parsed.hostname === 'whatsapp.net' || parsed.hostname.endsWith('.whatsapp.net'))) throw new AppError(400, 'Endereço de áudio inválido.');
  return { ...message, message: { audioMessage: { ...audio, url: parsed.href } } };
}
export type ChatTransport = {
  resolvePhone: (owner: string, jid: string) => Promise<string | undefined>;
  downloadAudio: (owner: string, message: WAMessage) => Promise<Buffer>;
};

export async function resolveChatContact(db: Pick<Db, 'query'>, owner: string, id: string) {
  return (await db.query('SELECT id FROM zap_contacts WHERE owner_id=$1 AND id=$2 UNION ALL SELECT contact_id AS id FROM zap_contact_redirects WHERE owner_id=$1 AND old_id=$2 LIMIT 1', [owner, id])).rows[0]?.id as string | undefined;
}

// Only individual text/audio messages enter the inbox. Keys, media and queries
// are always scoped to the connected owner's account, including phone/LID aliases.
export class ZapChat {
  private downloads = new Map<string, Promise<Buffer>>();
  private mediaQueue = new Map<string, { owner: string; id: string }>();
  private mediaWorkers = new Set<Promise<void>>();
  private stopped = false;
  constructor(private db: Db, private transport: ChatTransport) {}

  private async acknowledgeReply(client: Pick<Db, 'query'>, owner: string, contact: string, reply: string, timestamp: Date) {
    await client.query("UPDATE zap_messages SET viewed_at=now() WHERE owner_id=$1 AND contact_id=$2 AND direction='incoming' AND viewed_at IS NULL AND created_at<=$4 AND inbox_seq<(SELECT inbox_seq FROM zap_messages WHERE owner_id=$1 AND id=$3)", [owner, contact, reply, timestamp]);
  }

  async capture(owner: string, message: WAMessage, waitForAudio = true, historical = false) {
    if (this.stopped) return;
    const jid = directJid(message.key.remoteJid), alternate = directJid(message.key.remoteJidAlt);
    if (!jid || !message.key.id || !message.message || message.message.viewOnceMessage || message.message.viewOnceMessageV2 || message.message.viewOnceMessageV2Extension) return;
    const content = normalizeMessageContent(message.message);
    const audio = content?.audioMessage;
    const mediaText = content?.imageMessage ? `📷 Imagem${content.imageMessage.caption ? ': ' + content.imageMessage.caption : ''}` : content?.videoMessage ? `🎬 Vídeo${content.videoMessage.caption ? ': ' + content.videoMessage.caption : ''}` : content?.documentMessage ? `📄 ${content.documentMessage.fileName || 'Documento'}` : content?.stickerMessage ? 'Figurinha' : content?.locationMessage || content?.liveLocationMessage ? '📍 Localização' : content?.contactMessage || content?.contactsArrayMessage ? 'Contato compartilhado' : content?.pollCreationMessage || content?.pollCreationMessageV2 || content?.pollCreationMessageV3 ? 'Enquete' : content?.reactionMessage ? `Reação: ${content.reactionMessage.text || ''}` : '';
    const text = content?.conversation || content?.extendedTextMessage?.text || mediaText;
    if (!audio && !text) return;
    let pn = [jid, alternate].find(value => value?.endsWith('@s.whatsapp.net'));
    if (!pn && jid.endsWith('@lid')) pn = directJid(await this.transport.resolvePhone(owner, jid));
    const phone = pn?.endsWith('@s.whatsapp.net') ? pn.split('@')[0] : null;
    const address = [jid, alternate].find(value => value?.endsWith('@lid')) || jid;
    if (phone && !/^[1-9]\d{7,14}$/.test(phone)) return;
    const fromMe = !!message.key.fromMe;
    const validTime = whatsappTime(message.messageTimestamp);
    if (historical && !validTime) return;
    const timestamp = validTime || new Date();
    const id = await transaction(this.db, async client => {
      if (!(await client.query('SELECT id FROM users WHERE id=$1 AND active=true FOR UPDATE', [owner])).rows.length) return;
      const old = (await client.query('SELECT id,contact_id,direction,created_at,inbox_seq::text AS inbox_seq FROM zap_messages WHERE owner_id=$1 AND provider_id=$2', [owner, message.key.id])).rows[0];
      if (old) {
        if (fromMe && !historical && old.direction === 'outgoing') await this.acknowledgeReply(client, owner, old.contact_id, old.id, timestamp);
        if (!fromMe && old.direction === 'incoming' && message.status != null && message.status >= proto.WebMessageInfo.Status.READ) await this.acknowledgeIncoming(client, owner, old.contact_id, new Date(old.created_at), old.inbox_seq);
        return; // Includes echoes of queued sends with preassigned WhatsApp IDs.
      }
      const contact = await upsertChatContact(client, owner, { phone, jids: [jid, alternate, pn].filter(Boolean) as string[], address, name: !fromMe ? message.pushName : undefined, priority: 1, activity: timestamp });
      const readAt = (await client.query('SELECT remote_read_at FROM zap_contacts WHERE owner_id=$1 AND id=$2', [owner, contact])).rows[0]?.remote_read_at;
      const read = historical || (!fromMe && (message.status != null && message.status >= proto.WebMessageInfo.Status.READ || readAt && timestamp < new Date(readAt)));
      const id = randomUUID();
      const saved = await client.query("INSERT INTO zap_messages(id,owner_id,contact_id,text,status,provider_id,direction,kind,created_at,audio_mime,media_message,delivery_state,viewed_at) VALUES($1,$2,$3,$4,'sent',$5,$6,$7,$8,$9,$10,$11,CASE WHEN $6='incoming' AND NOT $12 THEN NULL ELSE now() END) RETURNING inbox_seq::text AS inbox_seq", [id, owner, contact, text.slice(0, 65536), message.key.id, fromMe ? 'outgoing' : 'incoming', audio ? 'audio' : 'text', timestamp, chatAudioType(audio?.mimetype), audio ? JSON.stringify(message, BufferJSON.replacer) : null, fromMe ? 'sent' : null, !!read]);
      if (!fromMe && message.status != null && message.status >= proto.WebMessageInfo.Status.READ) await this.acknowledgeIncoming(client, owner, contact, timestamp, saved.rows[0].inbox_seq);
      if (fromMe && !historical) await this.acknowledgeReply(client, owner, contact, id, timestamp);
      return id;
    });
    if (id && audio && !historical) {
      if (waitForAudio) await this.prepareAudio(owner, id);
      else { this.mediaQueue.set(`${owner}:${id}`, { owner, id }); this.pumpMedia(); }
    }
  }

  private async prepareAudio(owner: string, id: string) {
    await this.loadAudio(owner, id).catch(async () => {
      await this.db.query("UPDATE zap_messages SET error='Não foi possível baixar este áudio. Toque em tentar novamente.' WHERE owner_id=$1 AND id=$2 AND audio_data IS NULL", [owner, id]);
    });
  }
  private pumpMedia() {
    // Slow media must not hold text reception or create an unbounded download burst.
    while (!this.stopped && this.mediaWorkers.size < 2 && this.mediaQueue.size) {
      const [key, item] = this.mediaQueue.entries().next().value!;
      this.mediaQueue.delete(key);
      const work = this.prepareAudio(item.owner, item.id).catch(() => {}).finally(() => { this.mediaWorkers.delete(work); this.pumpMedia(); });
      this.mediaWorkers.add(work);
    }
  }
  async drainMedia() {
    while (this.downloads.size || this.mediaQueue.size || this.mediaWorkers.size) await Promise.allSettled([...this.downloads.values(), ...this.mediaWorkers]);
  }
  async stop() {
    this.stopped = true; this.mediaQueue.clear();
    await Promise.allSettled([...this.downloads.values(), ...this.mediaWorkers]);
  }

  async receipts(owner: string, updates: WAMessageUpdate[]) {
    for (const { key, update } of updates) {
      if (!key.id || !directJid(key.remoteJid) || !update.status || update.status < 2) continue;
      if (!key.fromMe) {
        if (update.status >= proto.WebMessageInfo.Status.READ) await transaction(this.db, async client => {
          if (!(await client.query('SELECT id FROM users WHERE id=$1 AND active=true FOR UPDATE', [owner])).rows.length) return;
          const message = (await client.query("SELECT contact_id,created_at,inbox_seq::text AS inbox_seq FROM zap_messages WHERE owner_id=$1 AND provider_id=$2 AND direction='incoming'", [owner, key.id])).rows[0];
          // messageTimestamp on a receipt is the time of reading, not the
          // original message time. Use the stored message as the boundary.
          if (message) await this.acknowledgeIncoming(client, owner, message.contact_id, new Date(message.created_at), message.inbox_seq);
        });
        continue;
      }
      const delivery = update.status >= 4 ? 'read' : update.status === 3 ? 'delivered' : 'sent';
      await this.db.query("UPDATE zap_messages SET status='sent',error=NULL,delivery_state=CASE WHEN delivery_state='read' THEN 'read' WHEN delivery_state='delivered' AND $3='sent' THEN 'delivered' ELSE $3 END WHERE owner_id=$1 AND provider_id=$2 AND direction='outgoing'", [owner, key.id, delivery]);
    }
  }

  private async acknowledgeIncoming(client: Pick<Db, 'query'>, owner: string, contact: string, timestamp: Date, cursor: string) {
    await client.query('UPDATE zap_contacts SET remote_read_at=GREATEST(remote_read_at,$3) WHERE owner_id=$1 AND id=$2', [owner, contact, timestamp]);
    await client.query("UPDATE zap_messages SET viewed_at=now() WHERE owner_id=$1 AND contact_id=$2 AND direction='incoming' AND viewed_at IS NULL AND (created_at<$3 OR (created_at=$3 AND inbox_seq<=$4))", [owner, contact, timestamp, cursor]);
  }

  loadAudio(owner: string, id: string): Promise<Buffer> {
    const key = `${owner}:${id}`, existing = this.downloads.get(key);
    if (existing) return existing;
    const work = (async () => {
      const row = (await this.db.query('SELECT m.audio_data,m.media_message FROM zap_messages m JOIN users u ON u.id=m.owner_id WHERE m.owner_id=$1 AND m.id=$2 AND u.active=true', [owner, id])).rows[0];
      if (!row) throw new AppError(404, 'Áudio não encontrado.');
      if (row.audio_data?.length) return Buffer.from(row.audio_data);
      if (!row.media_message) throw new AppError(404, 'Áudio indisponível.');
      const message: WAMessage = JSON.parse(row.media_message, BufferJSON.reviver);
      if (Number(normalizeMessageContent(message.message)?.audioMessage?.fileLength) > MAX_CHAT_AUDIO_BYTES) throw new AppError(413, 'Este áudio excede o limite de 20 MB.');
      const bytes = await this.transport.downloadAudio(owner, message);
      if (!bytes.length || bytes.length > MAX_CHAT_AUDIO_BYTES) throw new AppError(413, 'Este áudio excede o limite de 20 MB.');
      await this.db.query('UPDATE zap_messages SET audio_data=$3,error=NULL WHERE owner_id=$1 AND id=$2', [owner, id, bytes]);
      return bytes;
    })().finally(() => this.downloads.delete(key));
    this.downloads.set(key, work);
    return work;
  }
}
