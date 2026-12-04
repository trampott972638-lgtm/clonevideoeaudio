import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { transaction, type Db } from './db.js';
import type { Config } from './config.js';
import type { ElevenLabs } from './elevenlabs.js';
import { AppError } from './errors.js';
import { dataPath, encodeOgg, probe } from './audio.js';
import { MAX_CHAT_AUDIO_BYTES, resolveChatContact } from './zap-chat.js';
import { sendPreviewAudio } from './zap-preview-audio.js';

const exec = promisify(execFile);
const metadata = 'id,status,voice_id,voice_name,duration_seconds,error,used_at';
export type RecordingVoice = { id: string; name: string };
export class ZapRecordings {
  constructor(private db: Db, private config: Config, private provider: ElevenLabs, private voices: (owner: string) => Promise<RecordingVoice[]>) {}
  private shape(row: Record<string, any>) { return { id: row.id, status: row.status, voiceId: row.voice_id, voiceName: row.voice_name, duration: row.duration_seconds, error: row.error, used: !!row.used_at }; }
  paths(owner: string, id: string) { return ['.input.ogg', '.source.mp3', '.ogg', '.encoding.ogg'].map(suffix => dataPath(this.config, `zap/${owner}/recording-${id}${suffix}`)); }
  private async clean(owner: string, id: string) { await Promise.all(this.paths(owner, id).map(file => rm(file, { force: true }).catch(() => {}))); }
  private async recover(owner: string, row: Record<string, any>) {
    if (row.status !== 'uncertain' || row.used_at) return row;
    const output = this.paths(owner, row.id)[2];
    try {
      const bytes = await readFile(output);
      if (!bytes.length || bytes.length > MAX_CHAT_AUDIO_BYTES) return row;
      await probe(this.config, output);
      const saved = (await this.db.query(`UPDATE zap_recordings SET status='ready',audio_data=$3,source_data=NULL,error=NULL WHERE owner_id=$1 AND id=$2 AND status='uncertain' AND used_at IS NULL RETURNING ${metadata}`, [owner, row.id, bytes])).rows[0];
      if (saved) { await this.clean(owner, row.id); return saved; }
    } catch { /* Keep the paid result for a later recovery; never generate again. */ }
    return row;
  }
  async processNext() {
    const row = (await this.db.query("UPDATE zap_recordings SET status='processing' WHERE id=(SELECT r.id FROM zap_recordings r JOIN users u ON u.id=r.owner_id WHERE r.status='pending' AND u.active=true ORDER BY r.created_at LIMIT 1 FOR UPDATE OF r SKIP LOCKED) RETURNING *")).rows[0];
    if (!row) return false;
    const [input, source, output, stage] = this.paths(row.owner_id, row.id);
    let submitted = false, converted = false, persisted = false;
    try {
      if (!(await this.voices(row.owner_id)).some(voice => voice.id === row.voice_id)) throw new AppError(404, 'A voz desta gravação não está disponível.');
      await mkdir(path.dirname(input), { recursive: true });
      await writeFile(input, row.source_data, { flag: 'wx' });
      submitted = true;
      await this.provider.convertVoice(row.voice_id, input, source);
      await encodeOgg(this.config, source, stage);
      const bytes = await readFile(stage);
      if (!bytes.length || bytes.length > MAX_CHAT_AUDIO_BYTES) throw new AppError(413, 'O áudio convertido excede o tamanho permitido.');
      await rename(stage, output);
      converted = true;
      await this.db.query("UPDATE zap_recordings SET status='ready',audio_data=$3,source_data=NULL,error=NULL WHERE owner_id=$1 AND id=$2", [row.owner_id, row.id, bytes]);
      persisted = true;
    } catch (error) {
      // A provider submission is never repeated automatically, even when the
      // response or local conversion fails after credits may have been consumed.
      const uncertain = submitted && (!(error instanceof AppError) || error.uncertain || error.status === 422 || error.status === 413);
      const message = uncertain ? 'A conversão não foi concluída com segurança. Confira o consumo antes de gravar e converter novamente.' : error instanceof AppError ? error.message : 'Não foi possível preparar a gravação.';
      await this.db.query('UPDATE zap_recordings SET status=$3,error=$4 WHERE owner_id=$1 AND id=$2', [row.owner_id, row.id, uncertain ? 'uncertain' : 'failed', message]);
    } finally {
      if (converted && !persisted) await Promise.all([input, source].map(file => rm(file, { force: true }).catch(() => {})));
      else await this.clean(row.owner_id, row.id);
    }
    return true;
  }
  routes() {
    const router = Router();
    const upload = multer({ storage: multer.diskStorage({ destination: (_req, _file, cb) => cb(null, dataPath(this.config, 'uploads')), filename: (_req, _file, cb) => cb(null, randomUUID()) }), limits: { fileSize: MAX_CHAT_AUDIO_BYTES, files: 1, fields: 2, fieldSize: 1024, parts: 3 } }).single('audio');
    router.post('/', async (req: Request, res: Response) => {
      const owner = res.locals.userId, key = z.uuid().parse(req.get('idempotency-key'));
      if (Number(req.get('content-length')) > MAX_CHAT_AUDIO_BYTES + 65536) throw new AppError(413, 'A gravação deve ter no máximo 20 MB.');
      await mkdir(dataPath(this.config, 'uploads'), { recursive: true });
      let prepared: string | undefined;
      try {
        await new Promise<void>((resolve, reject) => upload(req, res, error => error ? reject(new AppError(error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE' ? 413 : 422, 'Envie uma gravação de até 20 MB.')) : resolve()));
        if (!req.file?.size) throw new AppError(422, 'Grave um áudio antes de converter.');
        const body = z.object({ voiceId: z.string().regex(/^[\w-]+$/).max(200), contactId: z.uuid().optional() }).parse(req.body);
        const original = await readFile(req.file.path);
        const fingerprint = createHash('sha256').update(original).update(JSON.stringify(body)).digest('hex');
        const old = (await this.db.query('SELECT * FROM zap_recordings WHERE owner_id=$1 AND request_key=$2', [owner, key])).rows[0];
        if (old) { if (old.fingerprint !== fingerprint) throw new AppError(409, 'Esta gravação já foi enviada com outros dados.'); res.status(202).json(this.shape(old)); return; }
        const voice = (await this.voices(owner)).find(item => item.id === body.voiceId);
        if (!voice) throw new AppError(404, 'Voz indisponível.');
        const knownDuration = await probe(this.config, req.file.path, true);
        if (knownDuration > 300) throw new AppError(422, 'A gravação deve ter no máximo 5 minutos.');
        prepared = req.file.path + '.ogg';
        // Bound unknown-duration browser recordings before any paid request.
        await exec(this.config.FFMPEG_PATH, ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-i', req.file.path, '-map', '0:a:0', '-vn', '-t', '301', '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '64k', '-application', 'voip', '-f', 'ogg', '-y', prepared], { timeout: 120000, maxBuffer: 1024 * 1024, windowsHide: true }).catch(() => { throw new AppError(422, 'Não foi possível ler a gravação. Grave novamente.'); });
        const duration = await probe(this.config, prepared);
        if (duration > 300) throw new AppError(422, 'A gravação deve ter no máximo 5 minutos.');
        const bytes = await readFile(prepared);
        if (bytes.length > MAX_CHAT_AUDIO_BYTES) throw new AppError(413, 'A gravação excede o tamanho permitido.');
        const row = await transaction(this.db, async client => {
          if (!(await client.query('SELECT id FROM users WHERE id=$1 AND active=true FOR UPDATE', [owner])).rows.length) throw new AppError(403, 'Este acesso foi encerrado.');
          const duplicate = (await client.query('SELECT * FROM zap_recordings WHERE owner_id=$1 AND request_key=$2', [owner, key])).rows[0];
          if (duplicate) { if (duplicate.fingerprint !== fingerprint) throw new AppError(409, 'Esta gravação já foi enviada com outros dados.'); return duplicate; }
          const contact = body.contactId ? await resolveChatContact(client, owner, body.contactId) : null;
          if (body.contactId && !contact) throw new AppError(404, 'Contato não encontrado.');
          const count = (await client.query('SELECT count(*)::int AS n FROM zap_recordings WHERE owner_id=$1 AND used_at IS NULL', [owner])).rows[0].n;
          if (count >= 5) throw new AppError(429, 'Descarte as gravações anteriores antes de converter outra.');
          return (await client.query('INSERT INTO zap_recordings(id,owner_id,contact_id,voice_id,voice_name,request_key,fingerprint,source_data,duration_seconds) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *', [randomUUID(), owner, contact, voice.id, voice.name, key, fingerprint, bytes, duration])).rows[0];
        });
        res.status(202).json(this.shape(row));
      } finally { if (req.file?.path) await rm(req.file.path, { force: true }).catch(() => {}); if (prepared) await rm(prepared, { force: true }).catch(() => {}); }
    });
    router.get('/', async (req, res) => {
      const owner = res.locals.userId;
      const contact = req.query.contactId ? await resolveChatContact(this.db, owner, z.uuid().parse(req.query.contactId)) : null;
      if (req.query.contactId && !contact) throw new AppError(404, 'Contato não encontrado.');
      const rows = (await this.db.query(`SELECT ${metadata} FROM zap_recordings WHERE owner_id=$1 AND used_at IS NULL AND contact_id IS NOT DISTINCT FROM $2::uuid ORDER BY created_at DESC LIMIT 5`, [owner, contact])).rows;
      res.json(await Promise.all(rows.map(async row => this.shape(await this.recover(owner, row)))));
    });
    router.get('/:id', async (req, res) => {
      const row = (await this.db.query(`SELECT ${metadata} FROM zap_recordings WHERE owner_id=$1 AND id=$2`, [res.locals.userId, z.uuid().parse(req.params.id)])).rows[0];
      if (!row) throw new AppError(404, 'Gravação não encontrada.');
      res.json(this.shape(await this.recover(res.locals.userId, row)));
    });
    router.get('/:id/audio', async (req, res) => {
      const owner = res.locals.userId, id = z.uuid().parse(req.params.id);
      const row = (await this.db.query('SELECT r.*,m.audio_data AS sent_audio FROM zap_recordings r LEFT JOIN zap_messages m ON m.recording_id=r.id AND m.owner_id=r.owner_id WHERE r.owner_id=$1 AND r.id=$2', [owner, id])).rows[0];
      const bytes = req.query.original === '1' ? row?.source_data : row?.audio_data || row?.sent_audio;
      if (!bytes?.length) throw new AppError(404, 'Áudio não disponível.');
      sendPreviewAudio(req, res, Buffer.from(bytes));
    });
    router.delete('/:id', async (req, res) => {
      const owner = res.locals.userId, id = z.uuid().parse(req.params.id);
      await transaction(this.db, async client => {
        await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [owner]);
        const row = (await client.query('SELECT status,used_at FROM zap_recordings WHERE owner_id=$1 AND id=$2 FOR UPDATE', [owner, id])).rows[0];
        if (!row) throw new AppError(404, 'Gravação não encontrada.');
        if (row.status === 'processing' || row.used_at) throw new AppError(409, 'Aguarde a conversão ou o envio desta gravação terminar.');
        await client.query('DELETE FROM zap_recordings WHERE owner_id=$1 AND id=$2', [owner, id]);
      });
      await this.clean(owner, id); res.sendStatus(204);
    });
    return router;
  }
}
