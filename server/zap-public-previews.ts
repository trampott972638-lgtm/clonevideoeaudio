import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { transaction, type Db } from './db.js';
import type { Config } from './config.js';
import type { RemoteVoice } from './elevenlabs.js';
import { ZapPreviewAudio } from './zap-preview-audio.js';
import { AppError } from './errors.js';
import { dataPath } from './audio.js';

// Only provider premade voices with the application's fixed demonstration text
// belong here. Private clones, messages and user preferences remain isolated.
export class ZapPublicPreviews {
  private preparing?: Promise<void>;
  constructor(private db: Db, private config: Config) {}

  async prepare(catalogue: RemoteVoice[]) {
    if (this.preparing) return this.preparing;
    const work = this.prepareCatalogue(catalogue).finally(() => { this.preparing = undefined; });
    this.preparing = work;
    return work;
  }
  private async prepareCatalogue(catalogue: RemoteVoice[]) {
    const privateIds = new Set((await this.db.query('SELECT elevenlabs_id FROM voices WHERE elevenlabs_id IS NOT NULL')).rows.map(v => v.elevenlabs_id));
    const existing = new Map((await this.db.query('SELECT voice_id,status FROM zap_public_previews')).rows.map(v => [v.voice_id, v.status]));
    const reader = new ZapPreviewAudio(this.db, this.config);
    for (const voice of catalogue) {
      if (voice.category !== 'premade' || privateIds.has(voice.voice_id) || (existing.has(voice.voice_id) && existing.get(voice.voice_id) !== 'uncertain')) continue;
      const legacy = await this.db.query('SELECT id,owner_id,status FROM zap_previews WHERE voice_id=$1 ORDER BY audio_data IS NULL,id', [voice.voice_id]);
      let bytes: Buffer | undefined;
      for (const old of legacy.rows) {
        if (old.status !== 'ready') continue;
        try { bytes = await reader.load(old.owner_id, old.id); break; } catch (error) { if (!(error instanceof AppError)) throw error; }
      }
      if (existing.has(voice.voice_id)) {
        if (bytes) await this.db.query("UPDATE zap_public_previews SET status='ready',audio_data=$2,error=NULL WHERE voice_id=$1 AND status='uncertain'", [voice.voice_id, bytes]);
        continue;
      }
      const status = bytes ? 'ready' : legacy.rows.length ? 'uncertain' : 'pending';
      const error = status === 'uncertain' ? 'A demonstração anterior não está disponível. Restaure a cópia original; nenhuma nova geração foi solicitada.' : null;
      await this.db.query('INSERT INTO zap_public_previews(id,voice_id,status,audio_data,error) VALUES($1,$2,$3,$4,$5) ON CONFLICT(voice_id) DO NOTHING', [randomUUID(), voice.voice_id, status, bytes || null, error]);
    }
    await this.applyAuthorizedRepair(catalogue, privateIds);
  }
  private async applyAuthorizedRepair(catalogue: RemoteVoice[], privateIds: Set<unknown>) {
    // Explicitly authorized on 2026-11-27: one repair for each of these two
    // premade voices. The durable marker is consumed even when already ready
    // or queued, so restarts and later failures cannot replay the permission.
    for (const name of ['lily', 'adam']) {
      const matches = new Map(catalogue.filter(v => v.category === 'premade' && !privateIds.has(v.voice_id) && new RegExp(`^${name}\\s*(?:[-–—]|$)`, 'i').test(v.name.trim())).map(v => [v.voice_id, v]));
      if (matches.size !== 1) continue;
      const voice = matches.values().next().value!;
      await transaction(this.db, async client => {
        const row = (await client.query('SELECT id,status,audio_data FROM zap_public_previews WHERE voice_id=$1 FOR UPDATE', [voice.voice_id])).rows[0];
        if (!row) return;
        const marker = await client.query('INSERT INTO zap_public_preview_repairs(repair_key,voice_id) VALUES($1,$2) ON CONFLICT(repair_key) DO NOTHING RETURNING repair_key', [`2026-11-27-lily-adam:${name}`, voice.voice_id]);
        if (!marker.rows.length || row.status !== 'uncertain') return;
        await client.query('UPDATE zap_public_previews SET status=$2,error=NULL WHERE id=$1', [row.id, row.audio_data?.length ? 'ready' : 'pending']);
      });
    }
  }
  async load(id: string) {
    const row = (await this.db.query("SELECT audio_data FROM zap_public_previews WHERE id=$1 AND status='ready'", [id])).rows[0];
    if (!row?.audio_data?.length) throw new AppError(404, 'Demonstração não disponível.');
    return Buffer.from(row.audio_data);
  }
  async loadLegacy(owner: string, id: string) {
    // Older tabs built /previews/:id/audio even for a shared ID. They may also
    // retain the owner's old individual ID after promotion to the public pool.
    // Only fixed-text public data can be returned by this compatibility lookup.
    const row = (await this.db.query("SELECT s.audio_data FROM zap_public_previews s WHERE s.status='ready' AND (s.id=$1 OR s.voice_id IN (SELECT voice_id FROM zap_previews WHERE id=$1 AND owner_id=$2)) LIMIT 1", [id, owner])).rows[0];
    if (!row?.audio_data?.length) throw new AppError(404, 'Demonstração não encontrada.');
    return Buffer.from(row.audio_data);
  }
  async process(synthesize: (voice: string, relative: string) => Promise<void>) {
    if (!this.config.OPENROUTER_API_KEY) return;
    const row = (await this.db.query("UPDATE zap_public_previews SET status='processing' WHERE id=(SELECT id FROM zap_public_previews WHERE status='pending' ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id,voice_id")).rows[0];
    if (!row) return;
    const relative = `zap/public-previews/${row.id}.ogg`;
    try {
      // Recheck that the catalogue entry has not become a private voice record.
      if ((await this.db.query('SELECT id FROM voices WHERE elevenlabs_id=$1', [row.voice_id])).rows.length) throw new Error('Private voice');
      await synthesize(row.voice_id, relative);
      const bytes = await readFile(dataPath(this.config, relative));
      if (!bytes.length || bytes.length > 8 * 1024 * 1024) throw new Error('Invalid demonstration');
      await this.db.query("UPDATE zap_public_previews SET status='ready',audio_data=$2,error=NULL WHERE id=$1", [row.id, bytes]);
    } catch {
      await this.db.query("UPDATE zap_public_previews SET status='uncertain',error=$2 WHERE id=$1", [row.id, 'Não foi possível concluir a demonstração. Nenhuma nova tentativa será feita automaticamente.']);
    }
  }
}
