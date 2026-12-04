import type { Db } from './db.js';
import { AppError } from './errors.js';
import { resolveChatContact } from './zap-chat.js';

const DEFAULT_AVATAR = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#283e51"/><circle cx="32" cy="24" r="11" fill="#b2c3d1"/><path d="M12 60v-5a20 20 0 0 1 40 0v5" fill="#b2c3d1"/></svg>');
export function trustedAvatarUrl(value: string) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !['whatsapp.net', 'fbcdn.net', 'fbsbx.com'].some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain))) throw new AppError(400, 'Endereço de foto inválido.');
  return url;
}
export class ZapAvatars {
  private active = 0;
  private waiting: (() => void)[] = [];
  private loading = new Map<string, Promise<{ bytes: Buffer; mime: string }>>();
  private warnings = new Map<string, number>();
  private failures = new Map<string, { until: number; version: number }>();
  constructor(private db: Db, private photo: (owner: string, jid: string, phone?: string | null) => Promise<string | undefined>, private http: typeof fetch = fetch, private now: () => number = Date.now) {}
  async load(owner: string, requested: string) {
    const id = await resolveChatContact(this.db, owner, requested);
    if (!id) throw new AppError(404, 'Contato não encontrado.');
    const key = `${owner}:${id}`, existing = this.loading.get(key); if (existing) return existing;
    const work = this.read(owner, id).finally(() => this.loading.delete(key)); this.loading.set(key, work); return work;
  }
  private async read(owner: string, id: string): Promise<{ bytes: Buffer; mime: string }> {
    const row = (await this.db.query('SELECT c.whatsapp_jid,c.phone,c.avatar_data,c.avatar_mime,c.avatar_checked_at,c.avatar_version FROM zap_contacts c JOIN users u ON u.id=c.owner_id WHERE c.owner_id=$1 AND c.id=$2 AND u.active=true', [owner, id])).rows[0];
    if (!row) throw new AppError(404, 'Contato não encontrado.');
    const fallback = { bytes: DEFAULT_AVATAR, mime: 'image/svg+xml' };
    const failureKey = `${owner}:${id}`, lastFailure = this.failures.get(failureKey);
    if (lastFailure && lastFailure.version === row.avatar_version && lastFailure.until > this.now()) return row.avatar_data?.length ? { bytes: Buffer.from(row.avatar_data), mime: row.avatar_mime } : fallback;
    this.failures.delete(failureKey);
    const ttl = row.avatar_data?.length ? 6 * 3600000 : row.avatar_mime === 'unavailable' ? 10 * 60000 : row.avatar_mime === 'retry' ? 30000 : 0;
    if (row.avatar_checked_at && this.now() - new Date(row.avatar_checked_at).getTime() < ttl) return row.avatar_data?.length ? { bytes: Buffer.from(row.avatar_data), mime: row.avatar_mime } : fallback;
    if (this.active >= 4) await new Promise<void>(resolve => this.waiting.push(resolve));
    else this.active++;
    try {
      let bytes: Buffer | undefined, mime: string | undefined, temporary = false, phase = 'lookup';
      try {
        const value = await this.photo(owner, row.whatsapp_jid || `${row.phone}@s.whatsapp.net`, row.phone);
        if (value) {
          phase = 'download';
          let url = trustedAvatarUrl(value), response!: Response;
          const signal = AbortSignal.timeout(8000);
          for (let redirects = 0; redirects <= 2; redirects++) {
            response = await this.http(url, { redirect: 'manual', signal, headers: { Accept: 'image/jpeg,image/png,image/webp' } });
            if (![301, 302, 303, 307, 308].includes(response.status)) break;
            const location = response.headers.get('location'); await response.body?.cancel();
            if (!location || redirects === 2) throw new Error('Invalid photo redirect');
            url = trustedAvatarUrl(new URL(location, url).href);
          }
          if (!response.ok || !response.body || Number(response.headers.get('content-length')) > 2 * 1024 * 1024) throw new Error('Photo unavailable');
          const reader = response.body.getReader(), parts: Uint8Array[] = []; let size = 0;
          try { while (true) { const { value, done } = await reader.read(); if (done) break; size += value.byteLength; if (size > 2 * 1024 * 1024) throw new Error('Photo too large'); parts.push(value); } } finally { await reader.cancel().catch(() => {}); }
          if (size) {
            const data = Buffer.concat(parts);
            mime = data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? 'image/png' : data[0] === 255 && data[1] === 216 && data[2] === 255 ? 'image/jpeg' : data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP' ? 'image/webp' : undefined;
            if (!mime) throw new Error('Invalid photo content');
            bytes = data;
          } else throw new Error('Empty photo');
        }
      } catch (error) {
        if (error instanceof AppError && error.status === 409) return row.avatar_data?.length ? { bytes: Buffer.from(row.avatar_data), mime: row.avatar_mime } : fallback;
        const failure = error as { output?: { statusCode?: number }; status?: number } | null;
        const status = failure?.output?.statusCode || failure?.status;
        temporary = phase !== 'lookup' || (status !== 403 && status !== 404);
        if (temporary) {
          this.failures.set(failureKey, { until: this.now() + 30000, version: row.avatar_version });
          const warningKey = `${owner}:${phase}:${status || 0}`;
          if (this.now() - (this.warnings.get(warningKey) || 0) > 60000) { this.warnings.set(warningKey, this.now()); console.warn(JSON.stringify({ event: 'whatsapp_avatar_fetch_failed', phase, statusCode: status || null })); }
        }
        if (temporary && row.avatar_data?.length) return { bytes: Buffer.from(row.avatar_data), mime: row.avatar_mime };
      }
      const saved = await this.db.query('UPDATE zap_contacts c SET avatar_data=$3,avatar_mime=$4,avatar_checked_at=now() FROM users u WHERE c.owner_id=$1 AND c.id=$2 AND u.id=c.owner_id AND u.active=true AND c.avatar_version=$5 RETURNING c.id', [owner, id, bytes || null, bytes ? mime : temporary ? 'retry' : 'unavailable', row.avatar_version]);
      if (!saved.rows.length) return fallback;
      return bytes ? { bytes, mime: mime! } : fallback;
    } finally { const next = this.waiting.shift(); if (next) next(); else this.active--; }
  }
}
