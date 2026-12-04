import { randomUUID } from "node:crypto";
import { rm, stat } from "node:fs/promises";
import type { Db } from "./db.js";
import { transaction } from "./db.js";
import type { Config } from "./config.js";
import { ElevenLabs, type RemoteVoice } from "./elevenlabs.js";
import { dataPath, normalize, probe } from "./audio.js";

// Version 1 retained only one local preview, but sent every reference to the
// provider. Recover legacy references with read-only calls; never clone again.
export async function recoverLegacySamples(
  db: Db,
  c: Config,
  api: ElevenLabs,
  remote: RemoteVoice[],
  voiceId?: string,
  ownerId?: string,
) {
  const { rows: voices } = await db.query(
    "SELECT v.id,v.elevenlabs_id FROM voices v WHERE v.status IN ('ready','verification') AND v.elevenlabs_id IS NOT NULL AND ($1::uuid IS NULL OR v.id=$1) AND ($2::uuid IS NULL OR v.owner_id=$2) ORDER BY v.created_at",
    [voiceId || null, ownerId || null],
  );
  let restored = 0,
    failed = 0;
  for (const voice of voices) {
    const local = (
      await db.query(
        "SELECT id,file_path,position,file_name FROM voice_samples WHERE voice_id=$1 ORDER BY position",
        [voice.id],
      )
    ).rows;
    const missing =
      !local.length ||
      (
        await Promise.all(
          local.map(async (sample) => {
            try {
              return (await stat(dataPath(c, sample.file_path))).isFile();
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === "ENOENT")
                return false;
              throw error;
            }
          }),
        )
      ).some((exists) => !exists);
    if (!missing && !local.some((s) => s.id === voice.id)) continue;
    if (restored || failed) {
      if (!voiceId && restored + failed >= 3) break;
    }
    const references = remote.find(
      (v) => v.voice_id === voice.elevenlabs_id,
    )?.samples;
    if (!references?.length) continue;
    if (references.length > c.MAX_FILES || references.length < local.length) {
      failed++;
      continue;
    }
    const pending: {
      id: string;
      position: number;
      name: string;
      path: string;
      duration: number;
    }[] = [];
    const files: string[] = [];
    let saved = false;
    try {
      let duration = 0;
      for (const [position, reference] of references.entries()) {
        const previous = local.find(
          (sample) => sample.position === position && sample.id !== voice.id,
        );
        const sampleId = previous?.id || randomUUID(),
          base = `${voice.id}-restored-${randomUUID()}`,
          input = `uploads/${base}`,
          output = `samples/${base}.mp3`;
        files.push(input, output);
        await api.downloadSample(
          voice.elevenlabs_id,
          reference.sample_id,
          dataPath(c, input),
          c.MAX_FILE_MB * 1024 * 1024,
        );
        const before = await probe(c, dataPath(c, input), true);
        if (duration + before > c.MAX_SAMPLE_SECONDS)
          throw new Error("Limite de duração");
        await normalize(c, dataPath(c, input), dataPath(c, output));
        const seconds = await probe(c, dataPath(c, output));
        duration += seconds;
        if (duration > c.MAX_SAMPLE_SECONDS)
          throw new Error("Limite de duração");
        pending.push({
          id: sampleId,
          position,
          name:
            previous?.file_name ||
            reference.file_name?.slice(0, 255) ||
            `Áudio ${position + 1}`,
          path: output,
          duration: seconds,
        });
      }
      const oldFiles = await transaction(db, async (client) => {
        const { rows } = await client.query(
          "SELECT status FROM voices WHERE id=$1 FOR UPDATE",
          [voice.id],
        );
        if (!rows[0] || !["ready", "verification"].includes(rows[0].status))
          return null;
        const old = await client.query(
          "SELECT id,file_path FROM voice_samples WHERE voice_id=$1",
          [voice.id],
        );
        // Restore missing files as well as old previews. Recheck the snapshot
        // under the voice lock so concurrent repairs cannot overwrite each other.
        if (
          old.rows.length !== local.length ||
          old.rows.some(
            (s) =>
              !local.some(
                (previous) =>
                  previous.id === s.id && previous.file_path === s.file_path,
              ),
          )
        )
          return null;
        await client.query("DELETE FROM voice_samples WHERE voice_id=$1", [
          voice.id,
        ]);
        for (const sample of pending)
          await client.query(
            "INSERT INTO voice_samples(id,voice_id,position,file_name,file_path,duration_seconds) VALUES($1,$2,$3,$4,$5,$6)",
            [
              sample.id,
              voice.id,
              sample.position,
              sample.name,
              sample.path,
              sample.duration,
            ],
          );
        await client.query(
          "UPDATE voices SET sample_path=$2,duration_seconds=$3 WHERE id=$1",
          [voice.id, pending[0].path, duration],
        );
        return old.rows.map((s) => s.file_path as string);
      });
      if (oldFiles) {
        saved = true;
        restored += pending.length;
        for (const file of oldFiles)
          await rm(dataPath(c, file), { force: true }).catch(() => {});
      }
    } catch {
      failed++;
      console.error(
        JSON.stringify({
          event: "legacy_samples_recovery_pending",
          voiceId: voice.id,
        }),
      );
    } finally {
      const retained = new Set(saved ? pending.map((s) => s.path) : []);
      for (const file of files)
        if (!retained.has(file))
          await rm(dataPath(c, file), { force: true }).catch(() => {});
    }
  }
  return { restored, failed };
}
