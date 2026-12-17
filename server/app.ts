import express, {
  type Request,
  type Response,
  type NextFunction,
  type ErrorRequestHandler,
} from "express";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import multer from "multer";
import { randomUUID, createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { z, ZodError } from "zod";
import type { Config } from "./config.js";
import { transaction, type Db } from "./db.js";
import {
  cookieName,
  adminCookieName,
  cookieOptions,
  getToken,
  hashToken,
  newSession,
  requireAuth,
  verifyPassword,
} from "./auth.js";
import { dataPath, probe } from "./audio.js";
import { prepareVoiceInput } from './voice-input.js';
import { AppError } from "./errors.js";
import { ElevenLabs } from "./elevenlabs.js";
import { uploadStorage } from "./upload.js";
import { isAllowedOrigin } from "./origin.js";
import { cleanupDeletedAudio } from "./generated-audio.js";
import { recoverLegacySamples } from "./sample-recovery.js";
import { AudioRecovery } from "./audio-recovery.js";
import { adminRoutes, usernameSchema } from "./admin.js";
import { SPEECH_MODELS } from "./speech-models.js";
import { Zap } from "./zap.js";
import { UserDeletion } from "./user-deletion.js";
import { videoRoutes } from './video-routes.js';
import {talkingPhotoRoutes} from './talking-photo-routes.js';
import { environmentRoutes } from './environment-routes.js';

const uuid = z.uuid();
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const id = (req: Request) => uuid.parse(req.params.id);
const requestKey = (req: Request) => uuid.parse(req.get("idempotency-key"));
async function fileDigest(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export function createApp(
  db: Db,
  c: Config,
  api: ElevenLabs,
  isWorkerHealthy = () => true,
  zap = new Zap(db, c, api),
) {
  const app = express();
  const audioRecovery = new AudioRecovery(db, c, api);
  app.disable("x-powered-by");
  app.set("trust proxy", c.TRUST_PROXY_HOPS || false);
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          imgSrc: ["'self'", "data:"],
          mediaSrc: ["'self'", "blob:"],
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
          upgradeInsecureRequests: c.NODE_ENV === "production" ? [] : null,
        },
      },
      strictTransportSecurity: c.NODE_ENV === "production" ? undefined : false,
    }),
  );
  app.use("/api", (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  app.use(express.json({ limit: "100kb" }));
  app.get("/health", async (_req, res) => {
    await db.query("SELECT 1");
    res
      .status(isWorkerHealthy() ? 200 : 503)
      .json({ status: isWorkerHealthy() ? "ok" : "starting" });
  });
  const loginLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: "Muitas tentativas. Aguarde 15 minutos." },
  });
  app.post("/api/admin/login", loginLimit, async (req, res) => {
    if (!isAllowedOrigin(c, req.get("origin")))
      throw new AppError(403, "Origem inválida.");
    const { password } = z
      .object({ password: z.string().min(1).max(256) })
      .parse(req.body);
    if (!(await verifyPassword(password, c.ADMIN_PASSWORD_HASH)))
      throw new AppError(401, "Senha incorreta.");
    const oldToken = getToken(req, 'admin');
    if (oldToken)
      await db.query("DELETE FROM sessions WHERE token_hash=$1", [
        hashToken(oldToken),
      ]);
    const session = await newSession(db, {
      role: "admin",
      adminVersion: c.ADMIN_SESSION_VERSION,
    });
    res.cookie(adminCookieName, session.token, cookieOptions(c));
    res.json({ csrf: session.csrf });
  });
  app.post("/api/login", loginLimit, async (req, res) => {
    if (!isAllowedOrigin(c, req.get("origin")))
      throw new AppError(403, "Origem inválida.");
    const data = z
      .object({
        username: usernameSchema,
        password: z.string().min(1).max(256),
      })
      .parse(req.body);
    const session = await transaction(db, async (client) => {
      const user = (
        await client.query(
          "SELECT id,password_hash,active FROM users WHERE username=$1 FOR UPDATE",
          [data.username],
        )
      ).rows[0];
      const valid = await verifyPassword(
        data.password,
        user?.password_hash || c.ADMIN_PASSWORD_HASH,
      );
      if (!user || !user.active || !valid)
        throw new AppError(401, "Usuário ou senha incorretos.");
      const oldToken = getToken(req);
      if (oldToken)
        await client.query("DELETE FROM sessions WHERE token_hash=$1", [
          hashToken(oldToken),
        ]);
      return newSession(client, { role: "user", userId: user.id });
    });
    res.cookie(cookieName, session.token, cookieOptions(c));
    res.json({ csrf: session.csrf });
  });
  app.use("/api", requireAuth(db, c));
  app.use(
    "/api",
    rateLimit({
      windowMs: 60000,
      limit: 180,
      standardHeaders: "draft-8",
      legacyHeaders: false,
      message: { error: "Muitas requisições. Aguarde um momento." },
    }),
  );
  app.get(["/api/session", '/api/admin/session'], (req, res) => {
    if (req.path === '/api/admin/session' && res.locals.role !== 'admin') throw new AppError(401, 'Entre no painel administrativo.');
    res.json({
      csrf: res.locals.csrf,
      role: res.locals.role,
      user: res.locals.user,
      limits: {
        maxFiles: c.MAX_FILES,
        maxFileMB: c.MAX_FILE_MB,
        maxTotalMB: c.MAX_TOTAL_MB,
        maxSampleSeconds: c.MAX_SAMPLE_SECONDS,
        maxText: 10000,
        maxTextV4: SPEECH_MODELS.v4.maxText,
      },
      model: "eleven_multilingual_v2",
    });
  });
  app.post(["/api/logout", '/api/admin/logout'], async (req, res) => {
    if (req.path === '/api/admin/logout' && res.locals.role !== 'admin') throw new AppError(403, 'Acesso restrito ao administrador.');
    await db.query("DELETE FROM sessions WHERE token_hash=$1", [
      hashToken(res.locals.sessionToken),
    ]);
    res.clearCookie(res.locals.sessionCookie, { ...cookieOptions(c), maxAge: undefined });
    res.sendStatus(204);
  });
  const userDeletion = new UserDeletion(db, c, api, zap);
  app.use("/api/admin", adminRoutes(db, id => userDeletion.remove(id),c,owner=>zap.hasPreviewWork(owner)));
  app.use("/api", (_req, res, next) => {
    if (res.locals.role !== "user")
      throw new AppError(
        403,
        "Entre com um acesso de usuário para abrir o estúdio.",
      );
    next();
  });
  app.use("/api/zap", zap.routes());
  app.use('/api/videos', videoRoutes(db, c, zap));
  app.use('/api/environments', environmentRoutes(db, c));
  app.use('/api/talking-photos',talkingPhotoRoutes(db,c));
  app.get("/api/voices", async (_req, res) => {
    const { rows } = await db.query(
      `SELECT id,name,elevenlabs_id,status,duration_seconds,created_at,adjust_text,sample_path IS NOT NULL AS has_sample,
      COALESCE((SELECT json_agg(json_build_object('id',s.id,'position',s.position,'name',s.file_name,'duration_seconds',s.duration_seconds) ORDER BY s.position) FROM voice_samples s WHERE s.voice_id=voices.id),'[]'::json) AS samples,
      (SELECT payload->'progress' FROM jobs WHERE voice_id=voices.id AND kind='clone' AND status IN ('pending','processing') ORDER BY created_at DESC LIMIT 1) AS clone_progress,
      (SELECT error FROM jobs WHERE voice_id=voices.id AND kind IN ('clone','delete') ORDER BY created_at DESC LIMIT 1) AS error FROM voices WHERE status<>'deleted' AND owner_id=$1 ORDER BY created_at DESC`,
      [res.locals.userId],
    );
    res.json(rows);
  });
  app.get("/api/jobs", async (_req, res) => {
    const { rows } = await db.query(
      `SELECT j.id,j.kind,j.voice_id,j.status,j.error,j.created_at,j.finished_at,j.duration_seconds,j.output_path IS NOT NULL AS has_audio,
      COALESCE(CASE WHEN j.adjust_text THEN NULLIF(j.adjusted_text,'') END,j.payload->>'text') AS text,
      j.adjust_text AND NULLIF(j.adjusted_text,'') IS NOT NULL AS adjusted_preview,
      v.name AS voice_name FROM jobs j JOIN voices v ON v.id=j.voice_id
      WHERE j.deleted_at IS NULL AND v.owner_id=$1
      ORDER BY CASE WHEN j.status IN ('pending','processing') THEN 0 ELSE 1 END,j.created_at DESC LIMIT 50`,
      [res.locals.userId],
    );
    res.json(
      rows.map(({ text, adjusted_preview, ...job }) => ({
        ...job,
        text:
          (adjusted_preview
            ? text
                .replace(
                  /^\[Calm, conversational delivery, relaxed pace\]\r?\n/u,
                  "",
                )
                .replace(/ \[short pause\]/gu, "")
                .replace(/ <break time="0\.(?:15|25|35|5)s" \/>/gu, "")
            : text
          )?.slice(0, 120) ?? null,
      })),
    );
  });
  const upload = multer({
    storage: uploadStorage(c),
    limits: {
      files: c.MAX_FILES,
      fileSize: c.MAX_FILE_MB * 1024 * 1024,
      fields: 3,
      fieldSize: 1024,
      parts: c.MAX_FILES + 3,
    },
  }).array("files", c.MAX_FILES);
  app.post(
    "/api/voices",
    (req, res, next) => {
      const length = Number(req.get("content-length"));
      if (length > c.MAX_TOTAL_MB * 1024 * 1024 + 65536)
        return next(
          new AppError(413, `Envie até ${c.MAX_TOTAL_MB} MB por clonagem.`),
        );
      // Require a valid key before accepting files.
      try {
        requestKey(req);
      } catch (e) {
        return next(e);
      }
      upload(req, res, next);
    },
    async (req, res) => {
      const files = (req.files || []) as Express.Multer.File[];
      let retained = false;
      try {
        const { name } = z
          .object({
            name: z.string().trim().min(1).max(100),
          })
          .parse(req.body);
        if (!files.length)
          throw new AppError(422, "Envie pelo menos um áudio ou vídeo com som.");
        if (
          files.reduce((n, f) => n + f.size, 0) >
          c.MAX_TOTAL_MB * 1024 * 1024
        )
          throw new AppError(413, `Envie até ${c.MAX_TOTAL_MB} MB no total.`);
        const hashes = [];
        for (const file of files) hashes.push(await fileDigest(file.path));
        const fingerprint = digest(
          JSON.stringify({
            kind: "clone",
            name,
            consent: "true",
            hashes,
          }),
        );
        const result = await enqueue(
          db,
          c,
          res.locals.userId,
          requestKey(req),
          fingerprint,
          async (client) => {
            const voiceId = randomUUID(),
              jobId = randomUUID();
            await client.query(
              "INSERT INTO voices(id,name,status,owner_id) VALUES($1,$2,'pending',$3)",
              [voiceId, name, res.locals.userId],
            );
            await client.query(
              "INSERT INTO jobs(id,kind,voice_id,payload,request_key,fingerprint) VALUES($1,'clone',$2,$3,$4,$5)",
              [
                jobId,
                voiceId,
                JSON.stringify({
                  files: files.map((f) => "uploads/" + f.filename),
                  names: files.map((f) => sampleName(f.originalname)),
                }),
                requestKey(req),
                fingerprint,
              ],
            );
            return { id: jobId, voice_id: voiceId };
          },
        );
        retained = !result.existing;
        res.status(202).json(result);
      } finally {
        if (!retained)
          for (const file of files)
            await rm(file.path, { force: true }).catch(() => {});
      }
    },
  );
  const conversionUpload=multer({storage:uploadStorage(c),limits:{files:1,fileSize:20*1024*1024,fields:1,fieldSize:1024,parts:2}}).single('audio');
  app.post('/api/generations/audio',async(req,res)=>{
    const key=requestKey(req);
    let prepared:string|undefined,retained=false;
    try {
      await new Promise<void>((resolve,reject)=>conversionUpload(req,res,error=>error?reject(error instanceof multer.MulterError?new AppError(error.code==='LIMIT_FILE_SIZE'?413:422,error.code==='LIMIT_FILE_SIZE'?'Envie um áudio de até 20 MB.':'Envie somente um áudio e selecione a voz clonada.'):error):resolve()));
      const {voiceId}=z.object({voiceId:uuid}).strict().parse(req.body);
      if(!req.file?.size)throw new AppError(422,'Envie um arquivo de áudio.');
      const fingerprint=digest(JSON.stringify({kind:'generate-audio',voiceId,hash:await fileDigest(req.file.path)}));
      // A repeated accepted upload must return its paid job even if the voice
      // has since been removed. The same check is repeated under the queue lock.
      const old=(await db.query('SELECT j.id,j.voice_id,j.fingerprint,v.owner_id FROM jobs j JOIN voices v ON v.id=j.voice_id WHERE j.request_key=$1',[key])).rows[0];
      if(old){
        if(old.owner_id!==res.locals.userId||old.fingerprint!==fingerprint)throw new AppError(409,'Esta solicitação já foi usada com outros dados.');
        res.status(202).json({id:old.id,voice_id:old.voice_id,existing:true});return;
      }
      const voice=(await db.query("SELECT id FROM voices WHERE id=$1 AND owner_id=$2 AND status='ready' AND elevenlabs_id IS NOT NULL",[voiceId,res.locals.userId])).rows[0];
      if(!voice)throw new AppError(404,'Voz clonada indisponível nesta conta.');
      if(await probe(c,req.file.path,true)>300)throw new AppError(422,'O áudio deve ter até 5 minutos.');
      prepared='uploads/'+req.file.filename+'.flac';
      await prepareVoiceInput(c,req.file.path,dataPath(c,prepared));
      const seconds=await probe(c,dataPath(c,prepared));
      if(seconds<0.3||seconds>300)throw new AppError(422,'O áudio deve ter de 0,3 segundo a 5 minutos.');
      const result=await enqueue(db,c,res.locals.userId,key,fingerprint,async client=>{
        const current=(await client.query("SELECT id FROM voices WHERE id=$1 AND owner_id=$2 AND status='ready' AND elevenlabs_id IS NOT NULL FOR UPDATE",[voiceId,res.locals.userId])).rows[0];
        if(!current)throw new AppError(409,'Selecione uma voz pronta para uso.');
        const jobId=randomUUID();
        await client.query("INSERT INTO jobs(id,kind,voice_id,payload,request_key,fingerprint) VALUES($1,'generate',$2,$3,$4,$5)",[jobId,voiceId,JSON.stringify({input:prepared,files:[prepared],inputSeconds:seconds}),key,fingerprint]);
        return {id:jobId,voice_id:voiceId};
      });
      retained=!result.existing;
      res.status(202).json(result);
    }finally{
      if(req.file?.path)await rm(req.file.path,{force:true}).catch(()=>{});
      if(prepared&&!retained)await rm(dataPath(c,prepared),{force:true}).catch(()=>{});
    }
  });
  app.post("/api/generations", async (req, res) => {
    const { voiceId, text, adjustText, speechVersion } = z
      .object({
        voiceId: uuid,
        text: z.string().trim().min(1).max(10000),
        adjustText: z.boolean().default(false),
        speechVersion: z.enum(["v2", "v4"]).default("v2"),
      })
      .parse(req.body);
    if (text.length > SPEECH_MODELS[speechVersion].maxText)
      throw new AppError(
        422,
        `A opção ${speechVersion.toUpperCase()} aceita até ${SPEECH_MODELS[speechVersion].maxText.toLocaleString("pt-BR")} caracteres por geração.`,
      );
    const key = requestKey(req),
      fingerprint = digest(
        JSON.stringify({
          kind: "generate",
          voiceId,
          text,
          ...(adjustText ? { adjustText: true } : {}),
          ...(speechVersion === "v4" ? { speechVersion } : {}),
        }),
      );
    const result = await enqueue(
      db,
      c,
      res.locals.userId,
      key,
      fingerprint,
      async (client) => {
        const { rows } = await client.query(
          "SELECT * FROM voices WHERE id=$1 AND owner_id=$2 FOR UPDATE",
          [voiceId, res.locals.userId],
        );
        if (!rows[0]) throw new AppError(404, "Voz não encontrada.");
        if (rows[0]?.status !== "ready")
          throw new AppError(409, "Selecione uma voz pronta para uso.");
        if (adjustText && !c.OPENROUTER_API_KEY)
          throw new AppError(
            503,
            "Configure OPENROUTER_API_KEY no servidor para usar o ajuste de texto.",
          );
        const jobId = randomUUID();
        await client.query(
          "INSERT INTO jobs(id,kind,voice_id,payload,request_key,fingerprint,adjust_text,adjustment_status,adjustment_model,speech_version) VALUES($1,'generate',$2,$3,$4,$5,$6,$7,$8,$9)",
          [
            jobId,
            voiceId,
            JSON.stringify({ text }),
            key,
            fingerprint,
            adjustText,
            adjustText ? "pending" : "disabled",
            adjustText ? c.OPENROUTER_MODEL : null,
            speechVersion,
          ],
        );
        return { id: jobId, voice_id: voiceId };
      },
    );
    res.status(202).json(result);
  });
  app.delete("/api/voices/:id", async (req, res) => {
    const voiceId = id(req),
      key = requestKey(req),
      fingerprint = digest("delete:" + voiceId);
    const result = await enqueue(
      db,
      c,
      res.locals.userId,
      key,
      fingerprint,
      async (client) => {
        const { rows } = await client.query(
          "SELECT * FROM voices WHERE id=$1 AND owner_id=$2 FOR UPDATE",
          [voiceId, res.locals.userId],
        );
        const voice = rows[0];
        if (!voice || voice.status === "deleted")
          throw new AppError(404, "Voz não encontrada.");
        if (["pending", "deleting", "uncertain"].includes(voice.status))
          throw new AppError(
            409,
            "Confira as operações desta voz antes de excluir.",
          );
        const active = await client.query(
          "SELECT 1 FROM jobs WHERE voice_id=$1 AND status IN ('pending','processing')",
          [voiceId],
        );
        if (active.rows.length)
          throw new AppError(409, "Aguarde as operações desta voz terminarem.");
        const jobId = randomUUID();
        await client.query("UPDATE voices SET status='deleting' WHERE id=$1", [
          voiceId,
        ]);
        await client.query(
          "INSERT INTO jobs(id,kind,voice_id,payload,request_key,fingerprint) VALUES($1,'delete',$2,$3,$4,$5)",
          [
            jobId,
            voiceId,
            JSON.stringify({ previousStatus: voice.status }),
            key,
            fingerprint,
          ],
        );
        return { id: jobId, voice_id: voiceId };
      },
    );
    res.status(202).json(result);
  });
  app.post(
    "/api/voices/sync",
    rateLimit({
      windowMs: 60000,
      limit: 4,
      message: { error: "Aguarde um minuto antes de atualizar novamente." },
    }),
    async (_req, res) => {
      const remote = await api.voices();
      const count = await transaction(db, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(827418)");
        const { rows } = await client.query(
          "SELECT * FROM voices WHERE status IN ('ready','verification','missing','uncertain') AND owner_id=$1 FOR UPDATE",
          [res.locals.userId],
        );
        let updated = 0;
        for (const local of rows) {
          const match = local.elevenlabs_id
            ? remote.find((v) => v.voice_id === local.elevenlabs_id)
            : remote.find(
                (v) => v.description === `Gerador Audio · ${local.id}`,
              );
          if (match) {
            const status =
              match.voice_verification?.requires_verification &&
              !match.voice_verification?.is_verified
                ? "verification"
                : "ready";
            // Missing verification metadata cannot clear a known verification requirement.
            const safeStatus =
              ["verification", "uncertain"].includes(local.status) &&
              !match.voice_verification
                ? "verification"
                : status;
            await client.query(
              "UPDATE voices SET elevenlabs_id=$2,status=$3 WHERE id=$1",
              [local.id, match.voice_id, safeStatus],
            );
            updated++;
            await client.query(
              "UPDATE jobs SET status=CASE WHEN kind='clone' THEN 'completed' ELSE 'failed' END,error=CASE WHEN kind='clone' THEN NULL ELSE 'A voz ainda existe. A exclusão pode ser solicitada novamente.' END,finished_at=now() WHERE voice_id=$1 AND status='uncertain' AND kind IN ('clone','delete')",
              [local.id],
            );
          } else if (local.elevenlabs_id) {
            await client.query(
              "UPDATE voices SET status='missing' WHERE id=$1",
              [local.id],
            );
            await client.query(
              "UPDATE jobs SET status='completed',error=NULL,finished_at=now() WHERE voice_id=$1 AND status='uncertain' AND kind='delete'",
              [local.id],
            );
          }
        }
        return updated;
      });
      const recovered = await recoverLegacySamples(
        db,
        c,
        api,
        remote,
        undefined,
        res.locals.userId,
      );
      res.json({
        updated: count,
        restoredSamples: recovered.restored,
        sampleRecoveryFailed: recovered.failed,
      });
    },
  );
  app.get("/api/voices/:id/sample", async (req, res, next) => {
    const { rows } = await db.query(
      "SELECT sample_path FROM voices WHERE id=$1 AND status<>'deleted' AND owner_id=$2",
      [id(req), res.locals.userId],
    );
    if (!rows[0]?.sample_path) throw new AppError(404, "Amostra indisponível.");
    await audioRecovery.sample(id(req), rows[0].sample_path);
    const restored = (
      await db.query(
        "SELECT sample_path FROM voices WHERE id=$1 AND status<>'deleted' AND owner_id=$2",
        [id(req), res.locals.userId],
      )
    ).rows[0];
    if (!restored?.sample_path)
      throw new AppError(404, "Amostra indisponível.");
    serveAudio(c, req, res, next, restored.sample_path);
  });
  app.get("/api/voices/:id/samples/:sampleId/audio", async (req, res, next) => {
    const { rows } = await db.query(
      "SELECT s.file_path,s.position FROM voice_samples s JOIN voices v ON v.id=s.voice_id WHERE s.id=$1 AND v.id=$2 AND v.status<>'deleted' AND v.owner_id=$3",
      [uuid.parse(req.params.sampleId), id(req), res.locals.userId],
    );
    if (!rows[0]) throw new AppError(404, "Áudio indisponível.");
    await audioRecovery.sample(id(req), rows[0].file_path);
    const restored = (
      await db.query(
        "SELECT s.file_path FROM voice_samples s JOIN voices v ON v.id=s.voice_id WHERE v.id=$1 AND s.position=$2 AND v.status<>'deleted' AND v.owner_id=$3",
        [id(req), rows[0].position, res.locals.userId],
      )
    ).rows[0];
    if (!restored) throw new AppError(404, "Amostra indisponível.");
    serveAudio(c, req, res, next, restored.file_path);
  });
  app.get("/api/jobs/:id/audio", async (req, res, next) => {
    const { rows } = await db.query(
      "SELECT j.output_path FROM jobs j JOIN voices v ON v.id=j.voice_id WHERE j.id=$1 AND j.status='completed' AND j.kind='generate' AND j.deleted_at IS NULL AND v.owner_id=$2",
      [id(req), res.locals.userId],
    );
    if (!rows[0]?.output_path) throw new AppError(404, "Áudio indisponível.");
    await audioRecovery.playableOutput(id(req), rows[0].output_path);
    const current = (
      await db.query(
        "SELECT j.output_path FROM jobs j JOIN voices v ON v.id=j.voice_id WHERE j.id=$1 AND j.deleted_at IS NULL AND v.owner_id=$2",
        [id(req), res.locals.userId],
      )
    ).rows[0];
    if (!current) throw new AppError(404, "Áudio excluído.");
    serveAudio(
      c,
      req,
      res,
      next,
      current.output_path,
      req.query.download === "1"
        ? `audio-${id(req).slice(0, 8)}${path.extname(current.output_path)}`
        : undefined,
    );
  });
  app.delete("/api/jobs/:id/audio", async (req, res) => {
    const jobId = id(req);
    await transaction(db, async (client) => {
      const { rows } = await client.query(
        "SELECT j.kind,j.status,j.output_path,j.deleted_at FROM jobs j JOIN voices v ON v.id=j.voice_id WHERE j.id=$1 AND v.owner_id=$2 FOR UPDATE OF j",
        [jobId, res.locals.userId],
      );
      const job = rows[0];
      if (!job || job.kind !== "generate")
        throw new AppError(404, "Áudio não encontrado.");
      if (["pending", "processing"].includes(job.status))
        throw new AppError(409, "Aguarde a geração terminar antes de excluir.");
      if (!job.output_path && !job.deleted_at)
        throw new AppError(404, "Áudio indisponível.");
      await client.query(
        "UPDATE jobs SET deleted_at=COALESCE(deleted_at,now()) WHERE id=$1",
        [jobId],
      );
    });
    await cleanupDeletedAudio(db, c, jobId);
    res.sendStatus(204);
  });
  app.use("/api", (_req, _res, next) =>
    next(new AppError(404, "Recurso não encontrado.")),
  );
  const frontend = path.resolve("dist");
  app.use('/assets', express.static(path.join(frontend, 'assets'), { immutable: true, maxAge: '1y', index: false }), (_req, res) => { res.status(404).end(); });
  app.use(express.static(frontend, { index: false, setHeaders: (res, file) => { if (path.basename(file) === 'index.html') res.setHeader('Cache-Control', 'no-store'); } }));
  app.get("/{*path}", (_req, res) =>
    res.set('Cache-Control', 'no-store').sendFile(path.join(frontend, "index.html")),
  );
  const errors: ErrorRequestHandler = (error, req, res, _next) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    let status = 500,
      message = "Erro interno. Tente novamente mais tarde.";
    if (error instanceof AppError) {
      status = error.status;
      message = error.message;
    } else if (error instanceof ZodError) {
      status = 422;
      message = "Confira os campos enviados e tente novamente.";
    } else if (error instanceof multer.MulterError) {
      status = 413;
      message = `Envie até ${c.MAX_FILES} arquivos, com até ${c.MAX_FILE_MB} MB por arquivo.`;
    } else if (error.type === "entity.parse.failed") {
      status = 400;
      message = "JSON inválido.";
    } else if (error.status === 413) {
      status = 413;
      message = "Envio excede o limite permitido.";
    }
    if (status === 500)
      console.error(
        JSON.stringify({
          event: "request_failed",
          method: req.method,
          path: req.path,
          requestId: randomUUID(),
        }),
      );
    res.status(status).json({ error: message });
  };
  app.use(errors);
  return app;
}

function serveAudio(
  c: Config,
  req: Request,
  res: Response,
  next: NextFunction,
  relative: string,
  downloadName?: string,
) {
  const file = dataPath(c, relative);
  const complete = (error?: Error) => {
    if (!error) return;
    const cause = error as NodeJS.ErrnoException & { status?: number };
    // Browsers cancel range requests when the listener switches recordings.
    if (
      res.destroyed ||
      cause.code === "ECONNABORTED" ||
      cause.code === "ECONNRESET"
    )
      return;
    // Log only storage diagnostics, never request bodies, credentials or provider responses.
    console.error(
      JSON.stringify({
        event: "audio_delivery_failed",
        method: req.method,
        path: req.path,
        code: cause.code || "UNKNOWN",
        status: cause.status || 500,
        storage: c.DATA_DIR,
        file: relative,
        requestId: randomUUID(),
      }),
    );
    if (res.headersSent || res.destroyed) {
      if (!res.destroyed) res.end();
      return;
    }
    if (cause.code === "ENOENT" || cause.status === 404)
      return next(
        new AppError(404, "Arquivo de áudio não encontrado no armazenamento."),
      );
    if (cause.code === "EACCES" || cause.code === "EPERM")
      return next(
        new AppError(
          503,
          "Não foi possível acessar o arquivo de áudio. Consulte o administrador.",
        ),
      );
    if (cause.status === 416)
      return next(new AppError(416, "Trecho de áudio solicitado inválido."));
    next(
      new AppError(
        500,
        "Não foi possível carregar o arquivo de áudio. Consulte o administrador.",
      ),
    );
  };
  res.type(path.extname(relative) === ".ogg" ? "audio/ogg" : "audio/mpeg");
  if (downloadName) res.download(file, downloadName, complete);
  else res.sendFile(file, complete);
}

function sampleName(original: string) {
  let name = original;
  try {
    name = new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.from(original, "latin1"),
    );
  } catch {}
  return (
    path
      .basename(name.replaceAll("\\", "/"))
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .slice(0, 255) || "Áudio"
  );
}

async function enqueue(
  db: Db,
  c: Config,
  ownerId: string,
  key: string,
  fingerprint: string,
  insert: (
    client: import("pg").PoolClient,
  ) => Promise<{ id: string; voice_id: string }>,
) {
  return transaction(db, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(827418)");
    if (!(await client.query('SELECT id FROM users WHERE id=$1 AND active=true', [ownerId])).rows.length) throw new AppError(403, 'Este acesso foi encerrado.');
    const { rows } = await client.query(
      "SELECT j.id,j.voice_id,j.fingerprint,v.owner_id FROM jobs j JOIN voices v ON v.id=j.voice_id WHERE j.request_key=$1",
      [key],
    );
    if (rows.length) {
      if (rows[0].owner_id !== ownerId)
        throw new AppError(
          409,
          "Esta solicitação não está disponível. Faça um novo envio.",
        );
      if (rows[0].fingerprint !== fingerprint)
        throw new AppError(
          409,
          "Esta solicitação já foi usada com outros dados.",
        );
      return { id: rows[0].id, voice_id: rows[0].voice_id, existing: true };
    }
    const pending = await client.query(
      "SELECT count(*)::int AS count FROM jobs WHERE status IN ('pending','processing')",
    );
    if (pending.rows[0].count >= c.MAX_PENDING_JOBS)
      throw new AppError(
        429,
        "Fila cheia. Aguarde os áudios em processamento.",
      );
    return { ...(await insert(client)), existing: false };
  });
}
