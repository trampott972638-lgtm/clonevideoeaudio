import { readFile, stat } from 'node:fs/promises';
import type { Request, Response } from 'express';
import type { Db } from './db.js';
import type { Config } from './config.js';
import { dataPath } from './audio.js';
import { AppError } from './errors.js';

const MAX_PREVIEW_BYTES = 8 * 1024 * 1024;

// Small, fixed-text demos have a durable database copy. Reading and restoring
// these bytes never calls speech synthesis or the provider's API.
export class ZapPreviewAudio {
  constructor(private db: Db, private config: Config) {}

  private async read(relative: string) {
    const file = dataPath(this.config, relative);
    const info = await stat(file);
    if (!info.isFile() || info.size === 0 || info.size > MAX_PREVIEW_BYTES) throw new AppError(404, 'O arquivo da demonstração salva está vazio ou inválido. Nenhum áudio novo foi gerado.');
    return readFile(file);
  }

  async save(owner: string, id: string, relative: string) {
    const bytes = await this.read(relative);
    await this.db.query("UPDATE zap_previews SET audio_data=$3,status='ready' WHERE id=$1 AND owner_id=$2", [id, owner, bytes]);
  }

  async load(owner: string, id: string) {
    const { rows } = await this.db.query('SELECT audio_path,audio_data,status FROM zap_previews WHERE id=$1 AND owner_id=$2', [id, owner]);
    const row = rows[0];
    if (!row || row.status !== 'ready') throw new AppError(404, 'Demonstração não encontrada.');
    if (row.audio_data?.length) return Buffer.from(row.audio_data);
    // Legacy rows only held a path. Copy their original audio into the database
    // on playback, preserving the sample ID and avoiding any new paid request.
    let bytes: Buffer;
    try { bytes = await this.read(row.audio_path); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      console.warn(JSON.stringify({ event: 'zap_preview_read_failed', previewId: id, code: code || 'INVALID_FILE', storage: this.config.DATA_DIR }));
      if (error instanceof AppError) throw error;
      if (code === 'ENOENT' || code === 'ENOTDIR') throw new AppError(404, 'Esta demonstração está registrada, mas o arquivo não foi encontrado no armazenamento. É necessário restaurar a cópia original. Nenhum áudio novo foi gerado.');
      throw new AppError(503, 'Não foi possível ler a demonstração salva. Verifique as permissões do armazenamento. Nenhum áudio novo foi gerado.');
    }
    await this.db.query('UPDATE zap_previews SET audio_data=$3 WHERE id=$1 AND owner_id=$2 AND audio_data IS NULL', [id, owner, bytes]);
    return bytes;
  }
}

export function sendPreviewAudio(req: Request, res: Response, bytes: Buffer, mime = 'audio/ogg') {
  res.type(mime).set('Accept-Ranges', 'bytes');
  const range = req.get('range');
  if (!range) { res.send(bytes); return; }
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  const invalid = () => { res.set('Content-Range', `bytes */${bytes.length}`).status(416).end(); };
  if (!match || (!match[1] && !match[2])) { invalid(); return; }
  let start: number, end: number;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) { invalid(); return; }
    start = Math.max(0, bytes.length - suffix); end = bytes.length - 1;
  } else {
    start = Number(match[1]); end = match[2] ? Math.min(Number(match[2]), bytes.length - 1) : bytes.length - 1;
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= bytes.length || end < start) { invalid(); return; }
  res.set('Content-Range', `bytes ${start}-${end}/${bytes.length}`).status(206).send(bytes.subarray(start, end + 1));
}
