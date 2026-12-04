import { DEFAULT_CONNECTION_CONFIG, fetchLatestWaWebVersion, type WAVersion } from '@whiskeysockets/baileys';
import { AppError } from './errors.js';

type Lookup = () => Promise<{ version: WAVersion; isLatest: boolean; error?: unknown }>;
export class WhatsAppWebVersion {
  private cached?: { version: WAVersion; until: number };
  private lastGood?: { version: WAVersion; at: number };
  private loading?: Promise<WAVersion>;
  private rejected = new Set<string>();
  private retryAfter = 0;
  constructor(private lookup: Lookup = () => fetchLatestWaWebVersion({ signal: AbortSignal.timeout(8000) }), private now: () => number = Date.now) {}
  reject(version?: WAVersion) {
    if (version) this.rejected.add(version.join('.'));
    if (!version || this.cached?.version.join('.') === version.join('.')) this.cached = undefined;
  }
  private fallback(): WAVersion {
    const previous = this.lastGood && this.now() - this.lastGood.at < 6 * 60 * 60 * 1000 ? this.lastGood.version : undefined;
    const version = previous && !this.rejected.has(previous.join('.')) ? previous : DEFAULT_CONNECTION_CONFIG.version;
    if (this.rejected.has(version.join('.'))) throw new AppError(503, 'Não foi possível atualizar a conexão com o WhatsApp. A sessão foi mantida; tentaremos novamente.');
    return version;
  }
  async get(): Promise<WAVersion> {
    if (this.cached && this.cached.until > this.now()) return this.cached.version;
    if (this.loading) return this.loading;
    if (this.now() < this.retryAfter) return this.fallback();
    this.loading = this.resolve().finally(() => { this.loading = undefined; });
    return this.loading;
  }
  private async resolve(): Promise<WAVersion> {
    try {
      const result = await this.lookup();
      if (!result.isLatest || !Array.isArray(result.version) || result.version.length !== 3 || !result.version.every(value => Number.isSafeInteger(value) && value >= 0) || result.version[0] < 1) throw new Error('Version unavailable');
      const version: WAVersion = [...result.version];
      this.lastGood = { version, at: this.now() };
      this.cached = { version, until: this.now() + 10 * 60 * 1000 };
      this.retryAfter = 0;
      console.info(JSON.stringify({ event: 'whatsapp_web_version_selected', version: version.join('.'), source: 'whatsapp_web' }));
      return version;
    } catch {
      this.retryAfter = this.now() + 30000;
      const version = this.fallback();
      this.cached = { version, until: this.retryAfter };
      console.warn(JSON.stringify({ event: 'whatsapp_web_version_fallback', version: version.join('.') }));
      return version;
    }
  }
}
export const whatsappWebVersion = new WhatsAppWebVersion();

export function whatsappRetryDelay(attempt: number, code?: number, random = Math.random) {
  if (code === 515 && attempt === 1) return 1000;
  const base = Math.min(300000, 5000 * 2 ** Math.min(Math.max(0, attempt - 1), 6));
  return Math.min(300000, Math.round(base * (1 + random() * 0.2)));
}
