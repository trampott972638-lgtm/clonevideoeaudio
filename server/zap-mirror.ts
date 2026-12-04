import type { BaileysEventMap, Contact, WAMessage, Chat } from '@whiskeysockets/baileys';
import { transaction, type Db } from './db.js';
import { directJid, type ZapChat } from './zap-chat.js';
import { upsertChatContact, whatsappTime } from './zap-contacts.js';

export class ZapMirror {
  constructor(private db: Db, private chat: ZapChat) {}
  async contacts(owner: string, contacts: Partial<Contact>[]) {
    const ids = new Map<string, string>();
    for (const contact of contacts) {
      const jid = directJid(contact.id); if (!jid) continue;
      const phoneJid = directJid(contact.phoneNumber) || (/^[1-9]\d{7,14}$/.test(contact.phoneNumber || '') ? `${contact.phoneNumber}@s.whatsapp.net` : undefined);
      const jids = [...new Set([jid, directJid(contact.lid), phoneJid].filter(Boolean) as string[])];
      const pn = jids.find(value => value.endsWith('@s.whatsapp.net'));
      const phone = pn?.split('@')[0] || null;
      if (phone && !/^[1-9]\d{7,14}$/.test(phone)) continue;
      const name = contact.name || contact.verifiedName || contact.notify;
      await transaction(this.db, async client => {
        if (!(await client.query('SELECT id FROM users WHERE id=$1 AND active=true FOR UPDATE', [owner])).rows.length) return;
        const id = await upsertChatContact(client, owner, { phone, jids, address: jids.find(value => value.endsWith('@lid')) || jid, name, priority: contact.name ? 3 : contact.verifiedName ? 2 : 1, avatarChanged: contact.imgUrl !== undefined });
        ids.set(jid, id);
      });
    }
    return ids;
  }
  async chats(owner: string, chats: Partial<Chat>[], snapshot = false) {
    for (const chat of chats) {
      const jid = directJid(chat.id); if (!jid) continue;
      const ids = await this.contacts(owner, [{ id: jid, notify: chat.name || undefined, lid: chat.lidJid || undefined, phoneNumber: chat.pnJid || undefined }]);
      const activity = whatsappTime(chat.conversationTimestamp) || whatsappTime(chat.lastMessageRecvTimestamp) || whatsappTime(chat.messages?.[0]?.message?.messageTimestamp);
      if (activity && ids.get(jid)) await this.db.query('UPDATE zap_contacts c SET remote_activity_at=GREATEST(remote_activity_at,$3) FROM users u WHERE c.owner_id=$1 AND c.id=$2 AND u.id=c.owner_id AND u.active=true', [owner, ids.get(jid), activity]);
      // Protobuf snapshots can omit a zero-valued unreadCount. Partial live
      // updates cannot: an omitted field there means "no change".
      const unread = snapshot ? chat.unreadCount ?? 0 : chat.unreadCount;
      // Live positive updates can be increments, not absolute counts. New
      // messages already increment our unread count through capture().
      if (ids.get(jid) && (unread === 0 || unread === null || (snapshot && typeof unread === 'number' && unread > 0))) {
        if (!snapshot || activity) await transaction(this.db, async client => {
          if (!(await client.query('SELECT id FROM users WHERE id=$1 AND active=true FOR UPDATE', [owner])).rows.length) return;
          const keep = snapshot && typeof unread === 'number' ? Math.max(0, unread) : 0;
          if (keep === 0 && activity) await client.query('UPDATE zap_contacts SET remote_read_at=GREATEST(remote_read_at,$3) WHERE owner_id=$1 AND id=$2', [owner, ids.get(jid), activity]);
          await client.query("WITH ranked AS (SELECT id,row_number() OVER(ORDER BY created_at DESC,inbox_seq DESC) AS n FROM zap_messages WHERE owner_id=$1 AND contact_id=$2 AND direction='incoming' AND viewed_at IS NULL AND ($3::timestamptz IS NULL OR created_at<=$3)) UPDATE zap_messages m SET viewed_at=now() FROM ranked r WHERE m.id=r.id AND m.owner_id=$1 AND r.n>$4", [owner, ids.get(jid), activity || null, keep]);
        });
      }
      for (const entry of chat.messages || []) if (entry.message) await this.chat.capture(owner, entry.message as WAMessage, false, true);
    }
  }
  async history(owner: string, history: BaileysEventMap['messaging-history.set']) {
    await this.contacts(owner, (history.lidPnMappings || []).map(mapping => ({ id: mapping.lid, phoneNumber: mapping.pn })));
    await this.contacts(owner, history.contacts || []);
    await this.chats(owner, history.chats || [], true);
    const chronological = [...(history.messages || [])].reverse().sort((a, b) => Number(a.messageTimestamp || 0) - Number(b.messageTimestamp || 0));
    for (const message of chronological) {
      try { await this.chat.capture(owner, message, false, true); }
      catch { console.error(JSON.stringify({ event: 'whatsapp_history_message_failed', owner })); }
    }
  }
}
