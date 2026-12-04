import { decodePatches, decodeSyncdSnapshot, extractSyncdPatches, newLTHashState, S_WHATSAPP_NET, type WASocket, type SignalDataTypeMap } from '@whiskeysockets/baileys';
import type { Db } from './db.js';
import { transaction } from './db.js';
import { directJid } from './zap-chat.js';
import { whatsappTime } from './zap-contacts.js';

export type WhatsAppRead = { jid: string; timestamp: Date };

// Read a separate, authenticated snapshot. Never reset/write the socket's
// app-state version, credentials or the phone's read status to repair our UI.
export async function whatsappReadState(socket: Pick<WASocket, 'query' | 'authState'>): Promise<WhatsAppRead[]> {
  let state = newLTHashState();
  const mutations = new Map<string, WhatsAppRead | null>();
  const cache = new Map<string, SignalDataTypeMap['app-state-sync-key'] | undefined>();
  const keys = async (id: string) => {
    if (!cache.has(id)) cache.set(id, (await socket.authState.keys.get('app-state-sync-key', [id]))[id]);
    return cache.get(id);
  };
  for (let page = 0; page < 20; page++) {
    const previousVersion = state.version;
    const result = await socket.query({ tag: 'iq', attrs: { to: S_WHATSAPP_NET, xmlns: 'w:sync:app:state', type: 'set' }, content: [{ tag: 'sync', attrs: {}, content: [{ tag: 'collection', attrs: { name: 'regular_low', version: String(state.version), return_snapshot: String(!state.version) } }] }] }, 15000);
    const collection = (await extractSyncdPatches(result, { signal: AbortSignal.timeout(15000) })).regular_low;
    if (!collection) throw new Error('WhatsApp read snapshot unavailable');
    const apply = (entries: Awaited<ReturnType<typeof decodeSyncdSnapshot>>['mutationMap']) => {
      for (const mutation of Object.values(entries)) {
        const action = mutation.syncAction.value?.markChatAsReadAction;
        const jid = directJid(mutation.index[1]);
        const timestamp = whatsappTime(action?.messageRange?.lastMessageTimestamp);
        if (action && jid) mutations.set(jid, action.read && timestamp ? { jid, timestamp } : null);
      }
    };
    if (collection.snapshot) {
      const decoded = await decodeSyncdSnapshot('regular_low', collection.snapshot, keys, undefined, true);
      state = decoded.state; apply(decoded.mutationMap);
    }
    if (collection.patches.length) {
      const decoded = await decodePatches('regular_low', collection.patches, state, keys, { signal: AbortSignal.timeout(15000) }, undefined, undefined, true);
      state = decoded.state; apply(decoded.mutationMap);
    }
    if (!collection.hasMorePatches) return [...mutations.values()].filter((read): read is WhatsAppRead => read !== null);
    if (state.version <= previousVersion) throw new Error('WhatsApp read snapshot did not advance');
  }
  throw new Error('WhatsApp read snapshot incomplete');
}

export class ZapReadState {
  private pending = new Map<string, Promise<void>>();
  private attempts = new Map<string, number>();
  private complete = new Set<string>();
  private stopped = false;
  constructor(private db: Db, private fetchReads: (owner: string) => Promise<WhatsAppRead[]>) {}

  prepare(owner: string) {
    if (this.stopped || this.complete.has(owner) || this.pending.has(owner) || Date.now() - (this.attempts.get(owner) || 0) < 60000) return;
    this.attempts.set(owner, Date.now());
    const work = this.repair(owner).catch(() => { console.warn(JSON.stringify({ event: 'whatsapp_read_state_retry_pending' })); }).finally(() => this.pending.delete(owner));
    this.pending.set(owner, work);
  }

  private async repair(owner: string) {
    if ((await this.db.query("SELECT key FROM zap_auth WHERE owner_id=$1 AND key='zap-read-state-v1'", [owner])).rows.length) { this.complete.add(owner); return; }
    const cursor = (await this.db.query('SELECT COALESCE(max(inbox_seq),0)::text AS cursor FROM zap_messages WHERE owner_id=$1', [owner])).rows[0].cursor;
    const reads = await this.fetchReads(owner);
    const applied = await transaction(this.db, async client => {
      if (!(await client.query('SELECT id FROM users WHERE id=$1 AND active=true FOR UPDATE', [owner])).rows.length) return false;
      // Apply the snapshot in one query so a large address book does not hold
      // the owner's inbox lock for thousands of database round trips.
      await client.query("WITH reads AS (SELECT * FROM jsonb_to_recordset($2::jsonb) AS r(jid text,timestamp timestamptz)), matched AS (SELECT c.id,max(r.timestamp) AS read_at FROM zap_contacts c JOIN reads r ON (c.whatsapp_jid=r.jid OR r.jid=c.phone||'@s.whatsapp.net') WHERE c.owner_id=$1 GROUP BY c.id) UPDATE zap_contacts c SET remote_read_at=GREATEST(c.remote_read_at,m.read_at) FROM matched m WHERE c.owner_id=$1 AND c.id=m.id", [owner, JSON.stringify(reads)]);
      await client.query("UPDATE zap_messages m SET viewed_at=now() FROM zap_contacts c WHERE m.owner_id=$1 AND c.owner_id=$1 AND m.contact_id=c.id AND m.direction='incoming' AND m.viewed_at IS NULL AND (m.created_at<c.remote_read_at OR (m.created_at=c.remote_read_at AND m.inbox_seq<=$2))", [owner, cursor]);
      await client.query("INSERT INTO zap_auth(owner_id,key,value) VALUES($1,'zap-read-state-v1','true') ON CONFLICT(owner_id,key) DO NOTHING", [owner]);
      return true;
    });
    if (applied) this.complete.add(owner);
  }

  async stop() { this.stopped = true; await Promise.allSettled([...this.pending.values()]); }
}
