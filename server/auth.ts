import {
  randomBytes,
  createHash,
  scrypt as scryptCallback,
  timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";
import type { RequestHandler, Request } from "express";
import type { Db } from "./db.js";
import type { Config } from "./config.js";
import { AppError } from "./errors.js";
import { isAllowedOrigin } from "./origin.js";
const scrypt = promisify(scryptCallback);
export const hashToken = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export async function passwordHash(password: string) {
  const salt = randomBytes(16).toString("hex");
  return `scrypt:${salt}:${((await scrypt(password, salt, 64)) as Buffer).toString("hex")}`;
}
export async function verifyPassword(password: string, encoded: string) {
  const [, salt, hash] = encoded.split(":");
  if (!salt || !hash) return false;
  const actual = (await scrypt(password, salt, 64)) as Buffer;
  const expected = Buffer.from(hash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
export function cookieOptions(c: Config) {
  return {
    httpOnly: true,
    secure: c.NODE_ENV === "production",
    sameSite: "strict" as const,
    path: "/",
    maxAge: 12 * 60 * 60 * 1000,
  };
}
// A new cookie namespace prevents a previous single-user deployment from
// accepting a new tenant session during a rolling upgrade.
export const cookieName = "vox_session_v2";
export const adminCookieName = 'vox_admin_session_v1';
export function getToken(req: Request, role: 'user' | 'admin' = 'user') {
  const name = role === 'admin' ? adminCookieName : cookieName;
  const value = req.headers.cookie
      ?.split(";")
      .map((p) => p.trim())
      .find((p) => p.startsWith(name + '='))?.slice(name.length + 1) || '';
  return /^[a-f0-9]{64}$/.test(value) ? value : '';
}
export async function newSession(
  db: Pick<Db, "query">,
  identity:
    { role: "admin"; adminVersion: string } | { role: "user"; userId: string },
) {
  const token = randomBytes(32).toString("hex"),
    csrf = randomBytes(32).toString("hex");
  await db.query("DELETE FROM sessions WHERE expires_at < now()");
  await db.query(
    "INSERT INTO sessions(token_hash,csrf,expires_at,role,user_id,admin_version) VALUES ($1,$2,now() + interval '12 hours',$3,$4,$5)",
    [
      hashToken(token),
      csrf,
      identity.role,
      identity.role === "user" ? identity.userId : null,
      identity.role === "admin" ? identity.adminVersion : null,
    ],
  );
  return { token, csrf };
}
export function requireAuth(db: Db, c: Config): RequestHandler {
  return async (req, res, next) => {
    let adminContext = req.path === '/admin' || req.path.startsWith('/admin/');
    // Compatibility for older admin tabs that used the generic session/logout
    // URLs. A referrer chooses a cookie only; it never grants permissions.
    if (req.path === '/session' || req.path === '/logout') {
      try { adminContext = /^\/admin\/?$/.test(new URL(req.get('referer') || '').pathname); } catch {}
    }
    const preferred = adminContext ? 'admin' : 'user';
    const other = adminContext ? 'user' : 'admin';
    const preferredToken = getToken(req, preferred);
    const token = preferredToken || getToken(req, other);
    const selectedCookie = (preferredToken ? preferred : other) === 'admin' ? adminCookieName : cookieName;
    const { rows } = token
      ? await db.query(
          "SELECT s.csrf,s.role,s.user_id,s.admin_version,u.username,u.name,u.menu_access FROM sessions s LEFT JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now() AND (s.role='admin' OR u.active=true)",
          [hashToken(token)],
        )
      : { rows: [] };
    if (
      !rows.length ||
      (rows[0].role === "admin" &&
        rows[0].admin_version !== c.ADMIN_SESSION_VERSION)
    )
      throw new AppError(401, "Entre para acessar seu estúdio.");
    if (
      !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      (!isAllowedOrigin(c, req.get("origin")) ||
        req.get("x-csrf-token") !== rows[0].csrf)
    )
      throw new AppError(403, "Sessão inválida. Atualize a página.");
    res.locals.csrf = rows[0].csrf;
    res.locals.sessionToken = token;
    res.locals.sessionCookie = selectedCookie;
    res.locals.role = rows[0].role;
    res.locals.userId = rows[0].user_id;
    res.locals.user =
      rows[0].role === "user"
        ? {
            id: rows[0].user_id,
            username: rows[0].username,
            name: rows[0].name,
            menuAccess:rows[0].menu_access,
          }
        : null;
    next();
  };
}
