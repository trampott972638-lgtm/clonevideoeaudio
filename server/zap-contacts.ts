import { randomUUID } from 'node:crypto';
import type { Db } from './db.js';

export function whatsappTime(value: unknown): Date | undefined {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 && seconds * 1000 < Date.now() + 300000 ? new Date(seconds * 1000) : undefined;
}

// Called under the owner's transaction lock, shared by live messages and sync.
export async function upsertChatContact(client: Pick<Db, 'query'>, owner: string, input: { phone: string | null; jids: string[]; address: string; name?: string | null; priority?: number; activity?: Date; avatarChanged?: boolean }) {
  const { phone, jids, address, activity } = input;
  const name = input.name?.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 100);
  const priority = name ? input.priority || 1 : 0;
  const matches = (await client.query('SELECT id,phone,whatsapp_jid FROM zap_contacts WHERE owner_id=$1 AND (phone=$2 OR whatsapp_jid=ANY($3::text[])) ORDER BY (phone IS NOT NULL) DESC,updated_at ASC,id ASC FOR UPDATE', [owner, phone, jids])).rows;
  const contact = matches[0]?.id as string | undefined;
  if (contact) {
    for (const duplicate of matches.slice(1)) {
      await client.query('UPDATE zap_contacts c SET remote_read_at=GREATEST(c.remote_read_at,d.remote_read_at),remote_activity_at=GREATEST(c.remote_activity_at,d.remote_activity_at),name=CASE WHEN d.name_priority>c.name_priority THEN d.name ELSE c.name END,name_priority=GREATEST(c.name_priority,d.name_priority),avatar_data=COALESCE(c.avatar_data,d.avatar_data),avatar_mime=COALESCE(c.avatar_mime,d.avatar_mime) FROM zap_contacts d WHERE c.owner_id=$1 AND c.id=$2 AND d.owner_id=$1 AND d.id=$3', [owner, contact, duplicate.id]);
      await client.query('UPDATE zap_contact_redirects SET contact_id=$3 WHERE owner_id=$1 AND contact_id=$2', [owner, duplicate.id, contact]);
      await client.query('INSERT INTO zap_contact_redirects(owner_id,old_id,contact_id) VALUES($1,$2,$3) ON CONFLICT(owner_id,old_id) DO UPDATE SET contact_id=EXCLUDED.contact_id', [owner, duplicate.id, contact]);
      await client.query('UPDATE zap_recordings SET contact_id=$3 WHERE owner_id=$1 AND contact_id=$2', [owner, duplicate.id, contact]);
      await client.query('UPDATE zap_messages SET contact_id=$3 WHERE owner_id=$1 AND contact_id=$2', [owner, duplicate.id, contact]);
      await client.query("UPDATE zap_messages m SET viewed_at=now() FROM zap_contacts c WHERE m.owner_id=$1 AND c.owner_id=$1 AND m.contact_id=$2 AND c.id=$2 AND m.direction='incoming' AND m.viewed_at IS NULL AND m.created_at<c.remote_read_at", [owner, contact]);
      await client.query('DELETE FROM zap_contacts WHERE owner_id=$1 AND id=$2', [owner, duplicate.id]);
    }
    await client.query("UPDATE zap_contacts SET phone=COALESCE(phone,$3),whatsapp_jid=CASE WHEN whatsapp_jid LIKE '%@lid' THEN whatsapp_jid ELSE $4 END,name=CASE WHEN $6::text IS NOT NULL AND $7>=name_priority THEN $6 ELSE name END,name_priority=GREATEST(name_priority,$7),remote_activity_at=GREATEST(remote_activity_at,$5),updated_at=GREATEST(updated_at,$5),avatar_data=CASE WHEN $8 THEN NULL ELSE avatar_data END,avatar_checked_at=CASE WHEN $8 THEN NULL ELSE avatar_checked_at END,avatar_version=avatar_version+CASE WHEN $8 THEN 1 ELSE 0 END WHERE owner_id=$1 AND id=$2", [owner, contact, phone, address, activity || null, name || null, priority, !!input.avatarChanged]);
    return contact;
  }
  const id = randomUUID();
  await client.query('INSERT INTO zap_contacts(id,owner_id,name,phone,whatsapp_jid,updated_at,name_priority,remote_activity_at) VALUES($1,$2,$3,$4,$5,COALESCE($6,now()),$7,$6)', [id, owner, name || phone || 'Contato WhatsApp', phone, address, activity || null, priority]);
  return id;
}
