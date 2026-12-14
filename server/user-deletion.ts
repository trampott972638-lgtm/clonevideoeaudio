import { rm, readdir } from 'node:fs/promises';
import { transaction, type Db } from './db.js';
import type { Config } from './config.js';
import type { ElevenLabs } from './elevenlabs.js';
import { dataPath } from './audio.js';
import { AppError } from './errors.js';
import type { Zap } from './zap.js';
import { videoVoiceFiles } from './video-voice.js';
import {talkingFiles} from './talking-photo-media.js';

export class UserDeletion {
  private running = new Set<string>();
  constructor(private db: Db, private config: Config, private provider: ElevenLabs, private zap: Zap) {}

  async remove(owner: string) {
    if (this.running.has(owner)) throw new AppError(409, 'A exclusão deste usuário já está em andamento.');
    this.running.add(owner);
    try {
      // Freeze access and all queued work before touching external or local data.
      // Keep the account marked for deletion on failure so the admin can retry.
      await transaction(this.db, async client => {
        await client.query('SELECT pg_advisory_xact_lock(827418)');
        if (!(await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [owner])).rows.length) throw new AppError(404, 'Acesso não encontrado.');
        await client.query('UPDATE users SET active=false,deleting_at=COALESCE(deleting_at,now()) WHERE id=$1', [owner]);
        await client.query('DELETE FROM sessions WHERE user_id=$1', [owner]);
        await client.query("UPDATE environment_jobs SET status='failed',error='Acesso em exclusão.',finished_at=now() WHERE owner_id=$1 AND status='pending'", [owner]);
        await client.query("UPDATE video_jobs SET status='failed',error='Acesso em exclusão.',finished_at=now() WHERE owner_id=$1 AND status='pending'", [owner]);
        await client.query("UPDATE talking_photo_jobs SET status='failed',error='Acesso em exclusão.',finished_at=now() WHERE owner_id=$1 AND status='pending'",[owner]);
        await client.query("UPDATE jobs SET status='failed',error='Acesso em exclusão.',finished_at=now() WHERE voice_id IN (SELECT id FROM voices WHERE owner_id=$1) AND status='pending'", [owner]);
        await client.query("UPDATE zap_messages SET status='failed',error='Acesso em exclusão.' WHERE owner_id=$1 AND status='pending'", [owner]);
        await client.query("UPDATE zap_recordings SET status='failed',error='Acesso em exclusão.' WHERE owner_id=$1 AND status='pending'", [owner]);
      });
      await this.zap.connections.revoke(owner);
      if((await this.db.query("SELECT id FROM talking_photo_jobs WHERE owner_id=$1 AND status NOT IN ('pending','completed','failed','uncertain')",[owner])).rows.length)
        throw new AppError(409,'O acesso foi encerrado. Aguarde a foto falante terminar e clique em Excluir novamente.');
      if ((await this.db.query("SELECT id FROM environment_jobs WHERE owner_id=$1 AND status='processing'",[owner])).rows.length)
        throw new AppError(409,'O acesso foi encerrado. Aguarde a preparação do ambiente terminar e clique em Excluir novamente.');
      if ((await this.db.query("SELECT id FROM video_jobs WHERE owner_id=$1 AND status IN ('preparing','submitting','processing','downloading')", [owner])).rows.length)
        throw new AppError(409, 'O acesso foi encerrado. Aguarde a geração do vídeo terminar e clique em Excluir novamente.');
      this.zap.cancelPreviewPreparation(owner);
      const processing = await this.db.query("SELECT id FROM jobs WHERE voice_id IN (SELECT id FROM voices WHERE owner_id=$1) AND status='processing' UNION ALL SELECT id FROM zap_messages WHERE owner_id=$1 AND status='processing' UNION ALL SELECT id FROM zap_recordings WHERE owner_id=$1 AND status='processing'", [owner]);
      if (processing.rows.length || this.zap.hasPreviewWork(owner)) throw new AppError(409, 'O acesso foi encerrado. Aguarde a operação em andamento terminar e clique em Excluir novamente.');

      const [voices, samples, jobs, messages, previews] = await Promise.all([
        this.db.query('SELECT id,elevenlabs_id,sample_path,status FROM voices WHERE owner_id=$1', [owner]),
        this.db.query('SELECT s.file_path FROM voice_samples s JOIN voices v ON v.id=s.voice_id WHERE v.owner_id=$1', [owner]),
        this.db.query('SELECT j.id,j.output_path,j.payload FROM jobs j JOIN voices v ON v.id=j.voice_id WHERE v.owner_id=$1', [owner]),
        this.db.query('SELECT id,audio_path FROM zap_messages WHERE owner_id=$1', [owner]),
        this.db.query('SELECT id,audio_path FROM zap_previews WHERE owner_id=$1', [owner]),
      ]);
      const files = new Set<string>();
      for(const job of (await this.db.query('SELECT id,image_path,input_path FROM talking_photo_jobs WHERE owner_id=$1',[owner])).rows) {
        for(const file of [job.image_path,job.input_path,...Object.values(talkingFiles(job.id))])if(file)files.add(file);
      }
      for (const image of (await this.db.query('SELECT scene_path,face_path,output_path,id,reference_paths FROM environment_jobs WHERE owner_id=$1',[owner])).rows) {
        for (const file of [image.scene_path,image.face_path,...(image.reference_paths||[]),image.output_path,`outputs/environment-${image.id}.png.part`,`outputs/environment-${image.id}.png`]) if (file) files.add(file);
      }
      const add = (value: unknown) => { if (typeof value === 'string' && value) files.add(value); };
      for (const video of (await this.db.query('SELECT id,video_path,image_path,output_path,face_paths FROM video_jobs WHERE owner_id=$1', [owner])).rows) {
        for(const file of video.face_paths||[]) add(file);
        add(video.video_path); add(video.image_path); add(video.output_path);
        add(`outputs/video-${video.id}.mp4`); add(`outputs/video-${video.id}.mp4.part`);
        for (const file of videoVoiceFiles(video.id)) add(file);
      }
      for (const row of voices.rows) add(row.sample_path);
      for (const row of samples.rows) add(row.file_path);
      for (const row of jobs.rows) {
        add(row.output_path);
        for (const input of row.payload?.files || []) add(input);
        for (const suffix of ['.ogg', '.mp3', '.ogg.part', '.mp3.part', '.source.mp3.part']) add(`outputs/${row.id}${suffix}`);
      }
      for (const row of [...messages.rows, ...previews.rows]) {
        add(row.audio_path);
        if (row.audio_path) add(row.audio_path + '.source.mp3');
      }
      // Interrupted clones can leave converted samples without a sample record.
      const entries = await readdir(dataPath(this.config, 'samples')).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
      for (const file of entries) if (voices.rows.some(v => file.startsWith(v.id + '-'))) add('samples/' + file);
      const outputs = await readdir(dataPath(this.config, 'outputs')).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
      for (const file of outputs) if (jobs.rows.some(j => file.startsWith(j.id + '-') || file.startsWith(j.id + '.'))) add('outputs/' + file);
      const targets = [...files].map(file => dataPath(this.config, file));
      const zapDirectory = dataPath(this.config, `zap/${owner}`);
      // Remote IDs come exclusively from this owner's cloned-voice records,
      // never from the Zap default voice or the provider's public catalogue.
      const remoteIds = new Set<string>(voices.rows.map(v => v.elevenlabs_id).filter(Boolean));
      const unknown = voices.rows.filter(v => !v.elevenlabs_id && v.status === 'uncertain');
      if (unknown.length) {
        const remote = await this.provider.voices();
        for (const voice of remote) if (unknown.some(v => voice.description === `Gerador Audio · ${v.id}`)) remoteIds.add(voice.voice_id);
      }
      for (const remoteId of remoteIds) await this.provider.delete(remoteId);
      for (const file of targets) await rm(file, { force: true });
      await rm(zapDirectory, { recursive: true, force: true });
      // Retain all references until cleanup succeeds, making retries idempotent.
      await transaction(this.db, async client => {
        await client.query('SELECT pg_advisory_xact_lock(827418)');
        await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [owner]);
        for (const table of ['zap_messages', 'zap_previews', 'zap_contacts', 'zap_preferences', 'zap_auth']) await client.query(`DELETE FROM ${table} WHERE owner_id=$1`, [owner]);
        await client.query('DELETE FROM voice_samples WHERE voice_id IN (SELECT id FROM voices WHERE owner_id=$1)', [owner]);
        await client.query('DELETE FROM jobs WHERE voice_id IN (SELECT id FROM voices WHERE owner_id=$1)', [owner]);
        await client.query('DELETE FROM voices WHERE owner_id=$1', [owner]);
        await client.query('DELETE FROM sessions WHERE user_id=$1', [owner]);
        await client.query('DELETE FROM users WHERE id=$1', [owner]);
      });
    } catch (error) {
      if (error instanceof AppError) throw error;
      console.error(JSON.stringify({ event: 'user_deletion_pending', userId: owner, code: (error as NodeJS.ErrnoException).code || 'CLEANUP_FAILED' }));
      throw new AppError(503, 'Não foi possível concluir a exclusão. O acesso permanece encerrado. Tente Excluir novamente.');
    } finally { this.running.delete(owner); }
  }
}
