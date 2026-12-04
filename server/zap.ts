import { Router } from 'express';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { transaction, type Db } from './db.js';
import type { Config } from './config.js';
import { ElevenLabs, type RemoteVoice } from './elevenlabs.js';
import { OpenRouterTextAdjustment } from './text-adjustment.js';
import { dataPath, encodeOgg } from './audio.js';
import { AppError } from './errors.js';
import { WhatsAppConnections } from './zap-whatsapp.js';
import { ZapPreviewAudio, sendPreviewAudio } from './zap-preview-audio.js';
import { ZapRecordings } from './zap-recordings.js';
import { ZapMirror } from './zap-mirror.js';
import { ZapAvatars } from './zap-avatars.js';
import { ZapReadState } from './zap-read-state.js';
import { ZapPublicPreviews } from './zap-public-previews.js';
import { ZapChat, MAX_CHAT_AUDIO_BYTES, chatAudioType, resolveChatContact } from './zap-chat.js';

const phoneSchema = z.string().max(40).transform(s => s.replace(/[+\s().-]/g, '')).pipe(z.string().regex(/^[1-9]\d{7,14}$/, 'Informe o número com DDI e DDD.'));
const voiceSchema = z.string().min(1).max(200).regex(/^[\w-]+$/);
export const ZAP_DEMO = 'Olá! Esta é uma demonstração da minha voz. Como você está? Espero que esteja tudo bem com você.';

export class Zap {
  readonly connections: WhatsAppConnections;
  readonly chat: ZapChat;
  readonly recordings: ZapRecordings;
  readonly mirror: ZapMirror;
  readonly avatars: ZapAvatars;
  private readState: ZapReadState;
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private stopped = true;
  private previews = new Map<string, Promise<string>>();
  hasPreviewWork(owner: string) { return [...this.previews.keys()].some(key => key.startsWith(owner + ':')); }
  private previewAudio: ZapPreviewAudio;
  private publicPreviews: ZapPublicPreviews;
  private catalogue?: { until: number; promise: Promise<RemoteVoice[]> };
  private privatePreviewQueue = new Map<string, { owner: string; voice: string }>();
  cancelPreviewPreparation(owner: string) { for (const [key, item] of this.privatePreviewQueue) if (item.owner === owner) this.privatePreviewQueue.delete(key); }
  constructor(private db: Db, private config: Config, private provider: ElevenLabs) {
    this.connections = new WhatsAppConnections(db, undefined, config);
    this.chat = new ZapChat(db, this.connections);
    this.mirror = new ZapMirror(db, this.chat);
    this.avatars = new ZapAvatars(db, (owner, jid, phone) => this.connections.profilePhoto(owner, jid, phone));
    this.readState = new ZapReadState(db, owner => this.connections.readState(owner));
    this.connections.onHistory = (owner, history) => this.mirror.history(owner, history);
    this.connections.onContacts = async (owner, contacts) => { await this.mirror.contacts(owner, contacts); };
    this.connections.onChats = (owner, chats, snapshot) => this.mirror.chats(owner, chats, snapshot);
    this.recordings = new ZapRecordings(db, config, provider, owner => this.voices(owner));
    this.connections.onMessages = async (owner, messages) => {
      for (const message of messages) {
        try { await this.chat.capture(owner, message, false); }
        catch { console.error(JSON.stringify({ event: 'zap_message_receive_failed', owner })); }
      }
    };
    this.connections.onReceipts = (owner, updates) => this.chat.receipts(owner, updates);
    this.previewAudio = new ZapPreviewAudio(db, config); this.publicPreviews = new ZapPublicPreviews(db, config);
  }
  private remoteVoices() {
    if (this.catalogue && this.catalogue.until > Date.now()) return this.catalogue.promise;
    const promise = this.provider.voices('all').catch(error => { this.catalogue = undefined; throw error; });
    this.catalogue = { until: Date.now() + 30000, promise };
    return promise;
  }

  async voices(owner: string) {
    const [remote, local, others, previews, shared] = await Promise.all([
      this.remoteVoices(),
      this.db.query("SELECT name,elevenlabs_id FROM voices WHERE owner_id=$1 AND status='ready'", [owner]),
      this.db.query('SELECT elevenlabs_id FROM voices WHERE owner_id IS NULL OR owner_id<>$1', [owner]),
      this.db.query('SELECT voice_id,id,status FROM zap_previews WHERE owner_id=$1', [owner]),
      this.db.query('SELECT id,voice_id,status,error FROM zap_public_previews'),
    ]);
    const own = new Map(local.rows.map(r => [r.elevenlabs_id, r.name as string]));
    const denied = new Set(others.rows.map(r => r.elevenlabs_id));
    const saved = new Map(previews.rows.map(r => [r.voice_id, r]));
    const publicSaved = new Map(shared.rows.map(r => [r.voice_id, r]));
    return remote.filter(v => !denied.has(v.voice_id) && (own.has(v.voice_id) || v.category === 'premade')).map(v => {
      const shared = v.category === 'premade' && !own.has(v.voice_id) ? publicSaved.get(v.voice_id) : undefined;
      const personal = saved.get(v.voice_id), selected = shared || personal;
      return { id: v.voice_id, name: own.get(v.voice_id) || v.name, source: own.has(v.voice_id) ? 'mine' as const : 'premade' as const, previewStatus: selected?.status || 'pending', ...(selected?.status === 'ready' ? { previewId: selected.id as string, previewUrl: shared ? `/api/zap/public-previews/${shared.id}/audio` : `/api/zap/previews/${personal!.id}/audio` } : {}), ...(shared?.error ? { previewError: shared.error as string } : {}) };
    });
  }
  async preparePreviews(owner: string) {
    await this.publicPreviews.prepare(await this.remoteVoices());
    const available = await this.voices(owner);
    const privateIds = new Set((await this.db.query("SELECT elevenlabs_id FROM voices WHERE owner_id=$1 AND status='ready'", [owner])).rows.map(v => v.elevenlabs_id));
    for (const voice of available) if (privateIds.has(voice.id) && voice.previewStatus === 'pending') this.privatePreviewQueue.set(owner + ':' + voice.id, { owner, voice: voice.id });
    return available;
  }
  async processPreviewPreparation() {
    const next = this.privatePreviewQueue.entries().next().value;
    if (next) {
      const [key, item] = next;
      this.privatePreviewQueue.delete(key);
      if ((await this.db.query('SELECT id FROM users WHERE id=$1 AND active=true', [item.owner])).rows.length) await this.preview(item.owner, item.voice).catch(() => {});
      return;
    }
    await this.publicPreviews.process((voice, relative) => this.synthesize(voice, ZAP_DEMO, relative));
  }
  async allowed(owner: string, voice: string) {
    if (!(await this.voices(owner)).some(v => v.id === voice)) throw new AppError(404, 'Voz indisponível.');
  }
  async synthesize(voice: string, text: string, relative: string) {
    if (!this.config.OPENROUTER_API_KEY) throw new AppError(409, 'Configure a chave da IA para usar o Zap.');
    await mkdir(path.dirname(dataPath(this.config, relative)), { recursive: true });
    const source = dataPath(this.config, relative + '.source.mp3');
    try {
      const adjusted = await new OpenRouterTextAdjustment(this.config).adjust(text, 'v4');
      await this.provider.generate(voice, adjusted.text, source, true, 'v4');
      await encodeOgg(this.config, source, dataPath(this.config, relative));
    } finally { await rm(source, { force: true }); }
  }
  async preview(owner: string, voice: string) {
    const key = `${owner}:${voice}`;
    const existing = this.previews.get(key);
    if (existing) return existing;
    const work = (async () => {
      const { rows } = await this.db.query('SELECT id,audio_path,status FROM zap_previews WHERE owner_id=$1 AND voice_id=$2', [owner, voice]);
      if (rows.length) {
        if (rows[0].status !== 'ready') throw new AppError(409, 'A demonstração está em preparação ou teve uma tentativa interrompida. Nenhum novo áudio será gerado automaticamente.');
        await this.previewAudio.load(owner, rows[0].id);
        return rows[0].id as string;
      }
      await this.allowed(owner, voice);
      if (!this.config.OPENROUTER_API_KEY) throw new AppError(409, 'Configure a chave da IA para gerar a demonstração.');
      const id = randomUUID(), relative = `zap/${owner}/preview-${id}.ogg`;
      const reserved = await transaction(this.db, async client => {
        if (!(await client.query('SELECT id FROM users WHERE id=$1 AND active=true FOR UPDATE', [owner])).rows.length) throw new AppError(403, 'Este acesso foi encerrado.');
        return client.query("INSERT INTO zap_previews(id,owner_id,voice_id,audio_path,status) VALUES($1,$2,$3,$4,'processing') ON CONFLICT(owner_id,voice_id) DO NOTHING RETURNING id", [id, owner, voice, relative]);
      });
      if (!reserved.rows.length) throw new AppError(409, 'Esta demonstração já foi solicitada. Aguarde a conclusão.');
      try {
        await this.synthesize(voice, ZAP_DEMO, relative);
        await this.previewAudio.save(owner, id, relative);
      } catch {
        await this.db.query("UPDATE zap_previews SET status='uncertain' WHERE id=$1 AND owner_id=$2", [id, owner]);
        throw new AppError(409, 'A demonstração não foi concluída. Confira o consumo no provedor antes de tentar gerar novamente.');
      }
      return id;
    })().finally(() => this.previews.delete(key));
    this.previews.set(key, work);
    return work;
  }
  routes() {
    const router = Router();
    router.use('/recordings', this.recordings.routes());
    router.get('/contacts/:id/avatar', async (req, res) => {
      const photo = await this.avatars.load(res.locals.userId, z.uuid().parse(req.params.id));
      res.vary('Cookie');
      res.set({ 'Content-Type': photo.mime, 'Cache-Control': photo.mime === 'image/svg+xml' ? 'private, max-age=10' : 'private, max-age=21600', 'X-Content-Type-Options': 'nosniff' }).send(photo.bytes);
    });
    router.post('/contacts/:id/history', async (req, res) => {
      const owner = res.locals.userId, id = await resolveChatContact(this.db, owner, z.uuid().parse(req.params.id));
      if (!id) throw new AppError(404, 'Contato não encontrado.');
      const message = (await this.db.query("SELECT m.provider_id,m.direction,m.created_at,c.whatsapp_jid,c.phone FROM zap_messages m JOIN zap_contacts c ON c.id=m.contact_id AND c.owner_id=m.owner_id WHERE m.owner_id=$1 AND m.contact_id=$2 AND m.provider_id IS NOT NULL AND m.status='sent' ORDER BY m.created_at,m.inbox_seq LIMIT 1", [owner, id])).rows[0];
      if (!message) { res.status(202).json({ requested: false }); return; }
      if ((await this.connections.status(owner)).status !== 'connected') throw new AppError(409, 'Conecte seu WhatsApp para sincronizar o histórico.');
      const reserved = await this.db.query("UPDATE zap_contacts SET history_requested_at=now() WHERE owner_id=$1 AND id=$2 AND (history_requested_at IS NULL OR history_requested_at<now()-interval '30 seconds') RETURNING id", [owner, id]);
      if (!reserved.rows.length) { res.status(202).json({ requested: false }); return; }
      await this.connections.requestHistory(owner, { remoteJid: message.whatsapp_jid || `${message.phone}@s.whatsapp.net`, id: message.provider_id, fromMe: message.direction === 'outgoing' }, new Date(message.created_at).getTime());
      res.status(202).json({ requested: true });
    });
    router.delete('/contacts/:id', async (req, res) => {
      const owner = res.locals.userId, requested = z.uuid().parse(req.params.id);
      const files = await transaction(this.db, async client => {
        if (!(await client.query('SELECT id FROM users WHERE id=$1 AND active=true FOR UPDATE', [owner])).rows.length) throw new AppError(403, 'Este acesso foi encerrado.');
        const contact = await resolveChatContact(client, owner, requested);
        if (!contact) throw new AppError(404, 'Contato não encontrado.');
        // Lock queued sends before deleting them: the worker skips these rows.
        const messages = (await client.query('SELECT id,status,audio_path FROM zap_messages WHERE owner_id=$1 AND contact_id=$2 FOR UPDATE', [owner, contact])).rows;
        if (messages.some(message => message.status === 'processing')) throw new AppError(409, 'Aguarde o envio em andamento terminar para excluir este contato.');
        const recordings = (await client.query('SELECT id,status FROM zap_recordings WHERE owner_id=$1 AND contact_id=$2 FOR UPDATE', [owner, contact])).rows;
        if (recordings.some(recording => recording.status === 'processing')) throw new AppError(409, 'Aguarde a conversão da gravação terminar para excluir este contato.');
        const directory = dataPath(this.config, `zap/${owner}`) + path.sep;
        const targets = new Set<string>();
        for (const recording of recordings) for (const file of this.recordings.paths(owner, recording.id)) targets.add(file);
        for (const message of messages) {
          const paths = [message.audio_path, `zap/${owner}/${message.id}.ogg`, `zap/${owner}/${message.id}.ogg.source.mp3`, `zap/${owner}/${message.id}.ogg.source.mp3.part`].filter(Boolean) as string[];
          for (const relative of paths) {
            const file = dataPath(this.config, relative);
            if (!file.startsWith(directory)) throw new AppError(500, 'Não foi possível localizar os arquivos deste contato com segurança.');
            targets.add(file);
          }
        }
        await client.query('DELETE FROM zap_messages WHERE owner_id=$1 AND contact_id=$2', [owner, contact]);
        await client.query('DELETE FROM zap_contacts WHERE owner_id=$1 AND id=$2', [owner, contact]);
        return [...targets];
      });
      for (const file of files) await rm(file, { force: true }).catch(error => console.error(JSON.stringify({ event: 'zap_contact_file_cleanup_failed', owner, code: (error as NodeJS.ErrnoException).code || 'CLEANUP_FAILED' })));
      res.sendStatus(204);
    });
    router.get('/state', async (_req, res) => {
      const owner = res.locals.userId;
      const [contacts, preference, connection] = await Promise.all([
        this.db.query("SELECT c.id,c.name,c.phone,'/api/zap/contacts/'||c.id||'/avatar?v='||c.avatar_version||CASE WHEN c.avatar_data IS NULL THEN '&retry='||floor(extract(epoch from now())/(CASE WHEN c.avatar_mime='unavailable' THEN 600 ELSE 30 END))::text ELSE '' END AS avatar_url,last.text AS last_message,last.kind AS last_kind,GREATEST(last.created_at,c.remote_activity_at) AS last_message_at,last.direction AS last_direction,(SELECT count(*)::int FROM zap_messages unread WHERE unread.owner_id=c.owner_id AND unread.contact_id=c.id AND unread.direction='incoming' AND unread.viewed_at IS NULL) AS unread_count FROM zap_contacts c LEFT JOIN LATERAL (SELECT text,kind,created_at,direction,inbox_seq FROM zap_messages WHERE contact_id=c.id AND owner_id=c.owner_id ORDER BY created_at DESC,inbox_seq DESC LIMIT 1) last ON true WHERE c.owner_id=$1 ORDER BY GREATEST(last.created_at,c.remote_activity_at) DESC NULLS LAST,last.inbox_seq DESC NULLS LAST,lower(c.name),c.id", [owner]),
        this.db.query('SELECT voice_id FROM zap_preferences WHERE owner_id=$1', [owner]),
        this.connections.status(owner),
      ]);
      if (connection.status === 'connected') this.readState.prepare(owner);
      res.json({ contacts: contacts.rows, voiceId: preference.rows[0]?.voice_id || null, connection });
    });
    router.post('/pair', async (req, res) => res.json(await this.connections.pair(res.locals.userId, phoneSchema.parse(req.body.phone))));
    router.delete('/connection', async (_req, res) => { await this.connections.disconnect(res.locals.userId); res.sendStatus(204); });
    router.get('/voices', async (_req, res) => res.json(await this.voices(res.locals.userId)));
    router.post('/previews/prepare', async (_req, res) => res.json(await this.preparePreviews(res.locals.userId)));
    router.get('/public-previews/:id/audio', async (req, res) => sendPreviewAudio(req, res, await this.publicPreviews.load(z.uuid().parse(req.params.id))));
    router.put('/voice', async (req, res) => {
      const voice = voiceSchema.parse(req.body.voiceId);
      await this.allowed(res.locals.userId, voice);
      await this.db.query('INSERT INTO zap_preferences(owner_id,voice_id) VALUES($1,$2) ON CONFLICT(owner_id) DO UPDATE SET voice_id=EXCLUDED.voice_id', [res.locals.userId, voice]);
      res.sendStatus(204);
    });
    router.post('/preview', async (req, res) => res.json({ id: await this.preview(res.locals.userId, voiceSchema.parse(req.body.voiceId)) }));
    router.get('/previews/:id/audio', async (req, res) => {
      const owner = res.locals.userId, id = z.uuid().parse(req.params.id);
      let bytes: Buffer;
      try { bytes = await this.previewAudio.load(owner, id); }
      catch (error) {
        if (!(error instanceof AppError) || error.status !== 404) throw error;
        try { bytes = await this.publicPreviews.loadLegacy(owner, id); }
        catch (fallbackError) {
          if (fallbackError instanceof AppError && fallbackError.status === 404) throw error;
          throw fallbackError;
        }
      }
      sendPreviewAudio(req, res, bytes);
    });
    router.post('/contacts/:id/read', async (req, res) => {
      const owner = res.locals.userId, requested = z.uuid().parse(req.params.id);
      const cursor = z.string().regex(/^[1-9]\d{0,18}$/).refine(value => BigInt(value) <= 9223372036854775807n).parse(req.body.cursor);
      const result = await transaction(this.db, async client => {
        if (!(await client.query('SELECT id FROM users WHERE id=$1 AND active=true FOR UPDATE', [owner])).rows.length) throw new AppError(403, 'Este acesso foi encerrado.');
        const contact = await resolveChatContact(client, owner, requested);
        if (!contact) throw new AppError(404, 'Contato não encontrado.');
        if (!(await client.query('SELECT id FROM zap_messages WHERE owner_id=$1 AND contact_id=$2 AND inbox_seq=$3', [owner, contact, cursor])).rows.length) throw new AppError(404, 'Mensagem não encontrada.');
        await client.query("UPDATE zap_messages SET viewed_at=now() WHERE owner_id=$1 AND contact_id=$2 AND direction='incoming' AND viewed_at IS NULL AND inbox_seq<=$3", [owner, contact, cursor]);
        const count = (await client.query("SELECT count(*)::int AS unread_count FROM zap_messages WHERE owner_id=$1 AND contact_id=$2 AND direction='incoming' AND viewed_at IS NULL", [owner, contact])).rows[0].unread_count;
        return { contactId: contact, unreadCount: count };
      });
      res.json(result);
    });
    router.get('/contacts/:id/messages', async (req, res) => {
      const owner = res.locals.userId, contact = await resolveChatContact(this.db, owner, z.uuid().parse(req.params.id));
      if (!contact) throw new AppError(404, 'Contato não encontrado.');
      const before = req.query.before ? z.uuid().parse(req.query.before) : null;
      if (before && !(await this.db.query('SELECT id FROM zap_messages WHERE id=$1 AND owner_id=$2 AND contact_id=$3', [before, owner, contact])).rows.length) throw new AppError(404, 'Mensagem não encontrada.');
      res.json((await this.db.query('SELECT id,text,status,error,created_at,inbox_seq::text AS sort_seq,direction,kind,delivery_state,(CASE WHEN $3::uuid IS NULL THEN (SELECT max(inbox_seq)::text FROM zap_messages cursor_messages WHERE cursor_messages.owner_id=$2 AND cursor_messages.contact_id=$1) ELSE NULL END) AS read_cursor,(audio_data IS NOT NULL OR audio_path IS NOT NULL) AS audio_ready,(audio_path IS NOT NULL OR audio_data IS NOT NULL OR media_message IS NOT NULL) AS has_audio FROM zap_messages WHERE contact_id=$1 AND owner_id=$2 AND ($3::uuid IS NULL OR (created_at,inbox_seq)<(SELECT created_at,inbox_seq FROM zap_messages WHERE id=$3 AND owner_id=$2 AND contact_id=$1)) ORDER BY created_at DESC,inbox_seq DESC LIMIT 100', [contact, owner, before])).rows.reverse());
    });
    router.get('/messages/:id/audio', async (req, res) => {
      const owner = res.locals.userId, id = z.uuid().parse(req.params.id);
      const row = (await this.db.query('SELECT audio_path,audio_data,audio_mime,media_message,error FROM zap_messages WHERE id=$1 AND owner_id=$2', [id, owner])).rows[0];
      if (!row) throw new AppError(404, 'Áudio não encontrado.');
      if (req.query.check === '1') { res.json({ ready: !!row.audio_data?.length || !!row.audio_path, error: row.error || null }); return; }
      let bytes: Buffer;
      if (row.audio_data?.length) bytes = Buffer.from(row.audio_data);
      else if (row.media_message) bytes = await this.chat.loadAudio(owner, id);
      else if (row.audio_path) {
        try { bytes = await readFile(dataPath(this.config, row.audio_path)); }
        catch { throw new AppError(404, 'O áudio salvo não foi encontrado.'); }
        if (bytes.length > MAX_CHAT_AUDIO_BYTES) throw new AppError(413, 'Este áudio excede o limite de 20 MB.');
        await this.db.query('UPDATE zap_messages SET audio_data=$3 WHERE owner_id=$1 AND id=$2 AND audio_data IS NULL', [owner, id, bytes]);
      } else throw new AppError(404, 'Áudio não encontrado.');
      sendPreviewAudio(req, res, bytes, chatAudioType(row.audio_mime));
    });
    router.post('/messages', async (req, res) => {
      const owner = res.locals.userId;
      const body = z.object({ name: z.string().trim().min(1).max(100).optional(), phone: phoneSchema.optional(), text: z.string().trim().max(2000).default(''), contactId: z.uuid().optional(), kind: z.enum(['audio', 'text']).default('audio'), recordingId: z.uuid().optional() }).refine(body => body.recordingId ? body.kind === 'audio' && !body.text : !!body.text, 'Escreva uma mensagem ou selecione a gravação convertida.').refine(body => body.contactId || (body.name && body.phone), 'Informe nome e número do contato.').parse(req.body);
      const key = z.uuid().parse(req.get('idempotency-key'));
      const fingerprint = createHash('sha256').update(JSON.stringify(body.kind === 'audio' ? { ...body, kind: undefined } : body)).digest('hex');
      const result = await transaction(this.db, async client => {
        if (!(await client.query('SELECT id FROM users WHERE id=$1 AND active=true FOR UPDATE', [owner])).rows.length) throw new AppError(403, 'Este acesso foi encerrado.');
        const old = (await client.query('SELECT id,contact_id,fingerprint FROM zap_messages WHERE owner_id=$1 AND request_key=$2', [owner, key])).rows[0];
        if (old) {
          if (old.fingerprint !== fingerprint) throw new AppError(409, 'Este envio já foi utilizado com outra mensagem.');
          return { id: old.id, contactId: old.contact_id };
        }
        let recording: Record<string, any> | undefined;
        if (body.recordingId) {
          const prior = (await client.query('SELECT id,contact_id FROM zap_messages WHERE owner_id=$1 AND recording_id=$2', [owner, body.recordingId])).rows[0];
          if (prior) {
            const target = body.contactId ? await resolveChatContact(client, owner, body.contactId) : (await client.query('SELECT id FROM zap_contacts WHERE owner_id=$1 AND phone=$2', [owner, body.phone])).rows[0]?.id;
            if (target !== prior.contact_id) throw new AppError(409, 'Esta gravação já foi usada em outra conversa.');
            return { id: prior.id, contactId: prior.contact_id };
          }
          recording = (await client.query('SELECT * FROM zap_recordings WHERE owner_id=$1 AND id=$2 FOR UPDATE', [owner, body.recordingId])).rows[0];
          if (!recording) throw new AppError(404, 'Gravação não encontrada.');
          if (recording.status !== 'ready' || !recording.audio_data?.length || recording.used_at) throw new AppError(409, 'Aguarde a gravação ficar pronta para enviar.');
        }
        let voice: string | null = recording?.voice_id || null;
        if (body.kind === 'audio' && !recording) {
          voice = (await client.query('SELECT voice_id FROM zap_preferences WHERE owner_id=$1', [owner])).rows[0]?.voice_id;
          if (!voice) throw new AppError(409, 'Selecione uma voz em Trocar voz.');
          await this.allowed(owner, voice);
          if (!this.config.OPENROUTER_API_KEY) throw new AppError(409, 'Configure a chave da IA para usar o Zap.');
        }
        if ((await this.connections.status(owner)).status !== 'connected') throw new AppError(409, 'Conecte seu WhatsApp.');
        if (Number((await client.query("SELECT count(*) AS n FROM zap_messages WHERE owner_id=$1 AND status IN ('pending','processing')", [owner])).rows[0].n) >= 10) throw new AppError(429, 'Aguarde os envios em andamento.');
        let contact: string;
        if (body.contactId) {
          const existing = await resolveChatContact(client, owner, body.contactId);
          if (!existing) throw new AppError(404, 'Contato não encontrado.');
          contact = existing;
          await client.query('UPDATE zap_contacts SET updated_at=now() WHERE id=$1 AND owner_id=$2', [contact, owner]);
        } else contact = (await client.query("INSERT INTO zap_contacts(id,owner_id,name,phone,whatsapp_jid) VALUES($1,$2,$3,$4,$5) ON CONFLICT(owner_id,phone) DO UPDATE SET name=EXCLUDED.name,updated_at=now() RETURNING id", [randomUUID(), owner, body.name, body.phone, `${body.phone}@s.whatsapp.net`])).rows[0].id;
        if (recording?.contact_id && recording.contact_id !== contact) throw new AppError(409, 'Esta gravação pertence a outra conversa.');
        const id = randomUUID();
        await client.query('INSERT INTO zap_messages(id,owner_id,contact_id,voice_id,text,request_key,fingerprint,kind,provider_id,recording_id,audio_data) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [id, owner, contact, voice, body.text, key, fingerprint, body.kind, randomUUID().replaceAll('-', '').toUpperCase(), recording?.id || null, recording?.audio_data || null]);
        if (recording) await client.query('UPDATE zap_recordings SET used_at=now(),contact_id=$3,source_data=NULL,audio_data=NULL WHERE owner_id=$1 AND id=$2', [owner, recording.id, contact]);
        return { id, contactId: contact };
      });
      res.status(202).json(result);
    });
    return router;
  }
  async start() {
    this.stopped = false;
    await this.connections.restore();
    await this.db.query("UPDATE zap_recordings SET status='uncertain',error='Conversão interrompida. Confira o consumo antes de solicitar outra.' WHERE status='processing'");
    await this.db.query("UPDATE zap_messages SET status='uncertain',error='Envio interrompido. Confira no WhatsApp antes de repetir.' WHERE status='processing'");
    await this.db.query("UPDATE zap_public_previews SET status='uncertain',error='Preparação interrompida. Nenhuma nova geração automática foi solicitada.' WHERE status='processing'");
    void this.remoteVoices().then(catalogue => this.publicPreviews.prepare(catalogue)).catch(() => console.error('Não foi possível preparar o catálogo de demonstrações.'));
    const tick = () => {
      if (this.stopped) return;
      this.running = this.processNext().catch(() => console.error('Falha na fila Zap.')).finally(() => { if (!this.stopped) this.timer = setTimeout(tick, 1500); });
    };
    tick();
  }
  async processNext() {
    const { rows } = await this.db.query("UPDATE zap_messages SET status='processing' WHERE id=(SELECT m.id FROM zap_messages m JOIN users u ON u.id=m.owner_id WHERE m.status='pending' AND u.active=true ORDER BY m.created_at LIMIT 1 FOR UPDATE OF m SKIP LOCKED) RETURNING *");
    const message = rows[0];
    if (!message) { if (!(await this.recordings.processNext())) await this.processPreviewPreparation(); return; }
    let sending = false;
    try {
      await this.connections.ready(message.owner_id);
      let relative: string | undefined;
      if (message.kind === 'audio') {
        relative = `zap/${message.owner_id}/${message.id}.ogg`;
        if (message.recording_id) {
          if (!message.audio_data?.length) throw new AppError(409, 'A gravação convertida não está disponível.');
          await mkdir(path.dirname(dataPath(this.config, relative)), { recursive: true });
          await writeFile(dataPath(this.config, relative), message.audio_data, { flag: 'wx' });
        } else {
          await this.allowed(message.owner_id, message.voice_id);
          await this.synthesize(message.voice_id, message.text, relative);
        }
        const bytes = await readFile(dataPath(this.config, relative));
        if (bytes.length > MAX_CHAT_AUDIO_BYTES) throw new AppError(413, 'Este áudio excede o limite de 20 MB.');
        await this.db.query('UPDATE zap_messages SET audio_path=$2,audio_data=$3 WHERE id=$1', [message.id, relative, bytes]);
      }
      const contact = (await this.db.query('SELECT c.phone,c.whatsapp_jid FROM zap_messages m JOIN zap_contacts c ON c.id=m.contact_id AND c.owner_id=m.owner_id WHERE m.id=$1 AND m.owner_id=$2', [message.id, message.owner_id])).rows[0];
      if (!contact) throw new AppError(404, 'Contato não encontrado.');
      sending = true;
      const recipient = contact.whatsapp_jid || contact.phone;
      const id = relative ? await this.connections.send(message.owner_id, recipient, dataPath(this.config, relative), message.provider_id) : await this.connections.sendText(message.owner_id, recipient, message.text, message.provider_id);
      await this.db.query("UPDATE zap_messages SET status='sent',provider_id=$2,delivery_state=COALESCE(delivery_state,'sent') WHERE id=$1", [message.id, id]);
    } catch (error) {
      const uncertain = sending && !(error instanceof AppError);
      const text = uncertain ? 'Confirmação interrompida. Confira no WhatsApp antes de repetir.' : error instanceof AppError ? error.message : 'Não foi possível gerar ou enviar o áudio.';
      await this.db.query("UPDATE zap_messages SET status=$2,error=$3 WHERE id=$1 AND status='processing'", [message.id, uncertain ? 'uncertain' : 'failed', text]);
    }
  }
  async stop() { this.stopped = true; clearTimeout(this.timer); await this.running; await this.connections.stop(); await this.readState.stop(); await this.chat.stop(); }
}
