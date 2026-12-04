import { PGlite } from "@electric-sql/pglite";
import type { Db } from "../server/db.js";
import { migrate } from "../server/db.js";
export async function testDb(directory?: string) {
  const engine = new PGlite(directory);
  const query = async (sql: string, params?: unknown[]) => {
    // PGlite is PostgreSQL WASM without advisory locks. Tests run one connection,
    // sequentially; production uses native PostgreSQL session/transaction locks.
    if (sql.startsWith("SELECT pg_advisory_")) return { rows: [], rowCount: 0 };
    if (sql.startsWith("SELECT pg_try_advisory_lock"))
      return { rows: [{ acquired: true }], rowCount: 1 };
    if (sql.startsWith("SELECT pg_advisory_unlock"))
      return { rows: [], rowCount: 0 };
    if (
      sql.includes("CREATE TABLE sessions") ||
      sql.includes("CREATE TABLE voice_samples") ||
      sql.includes("ALTER TABLE voices ADD COLUMN adjust_text") ||
      sql.includes("CREATE TABLE users")
    ) {
      await engine.exec(sql);
      return { rows: [], rowCount: 0 };
    }
    const result = await engine.query(sql, params);
    return { ...result, rowCount: result.affectedRows };
  };
  const client = { query, release() {}, on() {} };
  const db = { query, connect: async () => client } as unknown as Db;
  await migrate(db);
  return { db, engine };
}
