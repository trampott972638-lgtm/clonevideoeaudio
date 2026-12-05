import "dotenv/config";
import path from "node:path";
import { randomBytes, scryptSync, createHash } from "node:crypto";
import { z } from "zod";
import { DEFAULT_TEXT_MODEL } from "./text-model.js";

const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  APP_ORIGIN: z.url().optional(),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).optional(),
  DATABASE_URL: z.string().min(1),
  ADMIN_PASSWORD: z.string().min(1).max(256).optional(),
  ADMIN_PASSWORD_HASH: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z
      .string()
      .regex(/^scrypt:[a-f0-9]{32}:[a-f0-9]{128}$/)
      .optional(),
  ),
  ELEVENLABS_API_KEY: z.string().min(1),
  OPENROUTER_API_KEY: z.preprocess(
    (value) => (typeof value === "string" ? value.trim() || undefined : value),
    z.string().min(1).optional(),
  ),
  OPENROUTER_MODEL: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.\/:\-]*$/)
    .max(200)
    .default(DEFAULT_TEXT_MODEL),
  OPENROUTER_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1000)
    .max(60000)
    .default(15000),
  DATA_DIR: z.string().default("./data"),
  REPLICATE_API_TOKEN: z.preprocess(value => typeof value === 'string' ? value.trim() || undefined : value, z.string().min(1).optional()),
  KLING_REFERENCE_MODEL: z.preprocess(value => typeof value === 'string' ? value.trim() || undefined : value, z.literal('kwaivgi/kling-v4.0').optional()),
  KLING_MODEL: z.enum(['kwaivgi/kling-v3-motion-control', 'kwaivgi/kling-v2.6-motion-control']).default('kwaivgi/kling-v3-motion-control'),
  KLING_MODE: z.enum(['std', 'pro']).default('pro'),
  KLING_ORIENTATION: z.enum(['video', 'image']).default('video'),
  KLING_PROMPT: z.string().max(2000).default('Preserve the character identity, clothing, colors, and environment from the reference image. Follow the actions and facial expressions from the reference video. Natural motion and realistic details.'),
  MAX_VIDEO_JOBS: z.coerce.number().int().min(1).max(50).default(10),
  PG_SSL: z.enum(["true", "false"]).default("false"),
  FFMPEG_PATH: z.string().default("ffmpeg"),
  FFPROBE_PATH: z.string().default("ffprobe"),
  MAX_FILES: z.coerce.number().int().min(1).max(25).default(10),
  MAX_FILE_MB: z.coerce.number().positive().max(100).default(20),
  MAX_TOTAL_MB: z.coerce.number().positive().max(250).default(50),
  MAX_SAMPLE_SECONDS: z.coerce.number().positive().max(3600).default(600),
  MAX_PENDING_JOBS: z.coerce.number().int().min(1).max(100).default(20),
});
export type Config = ReturnType<typeof parseConfig>;
export function parseConfig(env: NodeJS.ProcessEnv) {
  const onRailway = Boolean(
    env.RAILWAY_PROJECT_ID ||
    env.RAILWAY_ENVIRONMENT_ID ||
    env.RAILWAY_PUBLIC_DOMAIN,
  );
  const result = envSchema.safeParse({
    ...env,
    NODE_ENV: onRailway ? "production" : env.NODE_ENV,
    APP_ORIGIN: env.APP_ORIGIN?.trim() || undefined,
  });
  if (!result.success)
    throw new Error(
      "Configuração inválida: " +
        result.error.issues
          .map((i) => i.path.join(".") + ": " + i.message)
          .join("; "),
    );
  const { ADMIN_PASSWORD, ADMIN_PASSWORD_HASH, ...c } = result.data;
  if (ADMIN_PASSWORD === undefined && ADMIN_PASSWORD_HASH === undefined)
    throw new Error("Defina ADMIN_PASSWORD com a senha de acesso ao painel.");
  let adminHash = ADMIN_PASSWORD_HASH;
  if (ADMIN_PASSWORD !== undefined) {
    const salt = randomBytes(16).toString("hex");
    adminHash = `scrypt:${salt}:${scryptSync(ADMIN_PASSWORD, salt, 64).toString("hex")}`;
  }
  // The password verifier keeps its random salt. Session revocation uses a
  // separate, slow fingerprint stable across restarts of this installation.
  const adminSessionVersion = ADMIN_PASSWORD !== undefined
    ? createHash('sha256').update(scryptSync(ADMIN_PASSWORD, `vox-admin-session-v1:${c.DATABASE_URL}`, 64)).digest('hex')
    : createHash('sha256').update(adminHash!).digest('hex');
  const railwayOrigin = env.RAILWAY_PUBLIC_DOMAIN
    ? normalizeOrigin(`https://${env.RAILWAY_PUBLIC_DOMAIN.trim()}`)
    : undefined;
  let appOrigin = c.APP_ORIGIN ? normalizeOrigin(c.APP_ORIGIN) : undefined;
  if (
    railwayOrigin &&
    (!appOrigin ||
      ["localhost", "127.0.0.1", "[::1]"].includes(new URL(appOrigin).hostname))
  )
    appOrigin = railwayOrigin;
  if (!appOrigin)
    throw new Error(
      "Defina APP_ORIGIN com o endereço público do painel (https://seu-dominio).",
    );
  if (c.NODE_ENV === "production" && !appOrigin.startsWith("https://"))
    throw new Error("APP_ORIGIN deve usar HTTPS em produção.");
  return {
    ...c,
    APP_ORIGIN: appOrigin,
    ADDITIONAL_ORIGINS:
      railwayOrigin && railwayOrigin !== appOrigin ? [railwayOrigin] : [],
    TRUST_PROXY_HOPS:
      c.TRUST_PROXY_HOPS ?? (onRailway || c.NODE_ENV === "production" ? 1 : 0),
    ADMIN_PASSWORD_HASH: adminHash!,
    ADMIN_SESSION_VERSION: adminSessionVersion,
    // Railway volumes are absolute mount points. A copied local ./data must
    // never silently send production recordings to the ephemeral /app/data.
    DATA_DIR: path.resolve(
      onRailway && !path.isAbsolute(c.DATA_DIR)
        ? env.RAILWAY_VOLUME_MOUNT_PATH?.trim() || "/data"
        : c.DATA_DIR,
    ),
  };
}

function normalizeOrigin(value: string) {
  const url = new URL(value);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== "/" && url.pathname !== "")
  )
    throw new Error(
      "APP_ORIGIN deve conter somente protocolo e domínio, sem caminho, parâmetros ou credenciais.",
    );
  return url.origin;
}
