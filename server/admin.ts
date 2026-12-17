import { Router } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Db } from "./db.js";
import { transaction } from "./db.js";
import { passwordHash } from "./auth.js";
import { AppError } from "./errors.js";
import type {Config} from './config.js';
import {adminVoiceRoutes} from './admin-voices.js';

export const usernameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*$/);
const userId = z.uuid();
const menuAccessSchema=z.object({voice:z.boolean(),zap:z.boolean(),video:z.boolean()}).strict();
export function adminRoutes(db: Db, deleteUser: (id: string) => Promise<void>,c:Config,hasPreviewWork:(owner:string)=>boolean) {
  const router = Router();
  router.use((_req, res, next) => {
    if (res.locals.role !== "admin")
      throw new AppError(403, "Acesso restrito ao administrador.");
    next();
  });
  router.use(adminVoiceRoutes(db,c,hasPreviewWork));
  router.get("/users", async (_req, res) => {
    const { rows } =
      await db.query(`SELECT u.id,u.username,u.name,u.active,u.deleting_at,u.created_at,u.menu_access AS "menuAccess",
      (SELECT count(*)::int FROM voices v WHERE v.owner_id=u.id AND v.status<>'deleted') AS voice_count,
      (SELECT count(*)::int FROM jobs j JOIN voices v ON v.id=j.voice_id WHERE v.owner_id=u.id AND j.kind='generate' AND j.deleted_at IS NULL) AS audio_count
      FROM users u ORDER BY u.created_at DESC,u.id`);
    const legacy = (
      await db.query(`SELECT (SELECT count(*)::int FROM voices WHERE owner_id IS NULL AND status<>'deleted') AS voices,
      (SELECT count(*)::int FROM jobs j JOIN voices v ON v.id=j.voice_id WHERE v.owner_id IS NULL AND j.kind='generate' AND j.deleted_at IS NULL) AS audios`)
    ).rows[0];
    res.json({ users: rows, legacy });
  });
  router.post("/users", async (req, res) => {
    const data = z
      .object({
        username: usernameSchema,
        name: z.string().trim().min(1).max(100).optional(),
        password: z.string().min(1).max(256),
        menuAccess:menuAccessSchema.default({voice:true,zap:true,video:true}),
      })
      .strict()
      .parse(req.body);
    const hash = await passwordHash(data.password),
      id = randomUUID();
    try {
      const { rows } = await db.query(
        'INSERT INTO users(id,username,name,password_hash,menu_access) VALUES($1,$2,$3,$4,$5) RETURNING id,username,name,active,created_at,menu_access AS "menuAccess"',
        [id, data.username, data.name || data.username, hash,JSON.stringify(data.menuAccess)],
      );
      res.status(201).json(rows[0]);
    } catch (error) {
      if ((error as { code?: string }).code === "23505")
        throw new AppError(409, "Esse usuário já existe.");
      throw error;
    }
  });
  router.patch("/users/:id", async (req, res) => {
    const id = userId.parse(req.params.id);
    const data = z
      .object({
        active: z.boolean().optional(),
        password: z.string().min(1).max(256).optional(),
        menuAccess:menuAccessSchema.optional(),
      })
      .strict()
      .refine(
        (data) => data.active !== undefined || data.password !== undefined || data.menuAccess!==undefined,
      )
      .parse(req.body);
    const hash =
      data.password === undefined ? null : await passwordHash(data.password);
    const result = await transaction(db, async (client) => {
      const user = (
        await client.query("SELECT id FROM users WHERE id=$1 AND deleting_at IS NULL FOR UPDATE", [id])
      ).rows[0];
      if (!user) throw new AppError(404, "Acesso não encontrado.");
      const { rows } = await client.query(
        'UPDATE users SET active=COALESCE($2,active),password_hash=COALESCE($3,password_hash),menu_access=COALESCE($4::jsonb,menu_access) WHERE id=$1 RETURNING id,username,name,active,created_at,menu_access AS "menuAccess"',
        [id, data.active ?? null, hash,data.menuAccess===undefined?null:JSON.stringify(data.menuAccess)],
      );
      // Blocked accounts and password changes invalidate every current session.
      if (data.active === false || hash)
        await client.query("DELETE FROM sessions WHERE user_id=$1", [id]);
      return rows[0];
    });
    res.json(result);
  });
  router.delete('/users/:id', async (req, res) => {
    await deleteUser(userId.parse(req.params.id));
    res.sendStatus(204);
  });
  router.post("/users/:id/claim-legacy", async (req, res) => {
    const id = userId.parse(req.params.id);
    const count = await transaction(db, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(827418)");
      const user = (
        await client.query("SELECT active FROM users WHERE id=$1 FOR UPDATE", [
          id,
        ])
      ).rows[0];
      if (!user) throw new AppError(404, "Acesso não encontrado.");
      if (!user.active)
        throw new AppError(
          409,
          "Ative o acesso antes de atribuir a biblioteca anterior.",
        );
      const result = await client.query(
        "UPDATE voices SET owner_id=$1 WHERE owner_id IS NULL RETURNING id",
        [id],
      );
      return result.rows.length;
    });
    res.json({ assignedVoices: count });
  });
  return router;
}
