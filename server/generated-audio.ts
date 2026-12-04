import { rm } from "node:fs/promises";
import type { Db } from "./db.js";
import type { Config } from "./config.js";
import { dataPath } from "./audio.js";

// A tombstone blocks playback immediately. Failed filesystem cleanup can be
// retried safely by the worker, including after a container restart.
export async function cleanupDeletedAudio(db: Db, c: Config, jobId?: string) {
  const { rows } = await db.query(
    "SELECT id,output_path FROM jobs WHERE deleted_at IS NOT NULL AND output_path IS NOT NULL" +
      (jobId ? " AND id=$1" : ""),
    jobId ? [jobId] : [],
  );
  for (const row of rows) {
    try {
      await rm(dataPath(c, row.output_path), { force: true });
      await db.query(
        "UPDATE jobs SET output_path=NULL WHERE id=$1 AND deleted_at IS NOT NULL",
        [row.id],
      );
    } catch {
      console.error(
        JSON.stringify({ event: "audio_cleanup_pending", jobId: row.id }),
      );
    }
  }
}
