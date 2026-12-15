import { rename, rm, readdir, stat } from "node:fs/promises";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import { transaction } from "./db.js";
import { ElevenLabs } from "./elevenlabs.js";
import { dataPath, normalize, probe, encodeOgg } from "./audio.js";
import { AppError } from "./errors.js";
import { randomUUID } from "node:crypto";
import { cleanupDeletedAudio } from "./generated-audio.js";
import { SPEECH_MODELS, type SpeechVersion } from "./speech-models.js";
import {
  OpenRouterTextAdjustment,
  type TextAdjustmentService,
} from "./text-adjustment.js";
export type Job = {
  id: string;
  kind: "clone" | "generate" | "delete";
  voice_id: string;
  adjust_text?: boolean;
  adjustment_model?: string | null;
  speech_version?: SpeechVersion;
  payload: {
    files?: string[];
    names?: string[];
    text?: string;
    input?: string;
    inputSeconds?: number;
    name?: string;
    previousStatus?: string;
  };
};

export async function recover(db: Db) {
  // A crash after sending a provider request has an unknown outcome. Never auto-retry it.
  await transaction(db, async (client) => {
    const { rows } = await client.query(
      "UPDATE jobs SET status='uncertain',error='Operação interrompida. Confira na ElevenLabs antes de repetir.',finished_at=now() WHERE status='processing' RETURNING voice_id,kind",
    );
    for (const job of rows)
      if (job.kind !== "generate")
        await client.query("UPDATE voices SET status='uncertain' WHERE id=$1", [
          job.voice_id,
        ]);
  });
}
export async function runJob(
  db: Db,
  c: Config,
  api: ElevenLabs,
  job: Job,
  textAdjustment?: TextAdjustmentService,
) {
  let remoteSucceeded = false;
  const converted: string[] = [];
  const samples: {
    id: string;
    path: string;
    name: string;
    duration: number;
    position: number;
  }[] = [];
  try {
    const { rows } = await db.query("SELECT * FROM voices WHERE id=$1", [
      job.voice_id,
    ]);
    const voice = rows[0];
    if (!voice) throw new AppError(404, "Voz não encontrada.");
    if (job.kind === "clone") {
      let duration = 0;
      for (const [i, file] of (job.payload.files || []).entries()) {
        await db.query(
          "UPDATE jobs SET payload=jsonb_set(payload,'{progress}',$2::jsonb) WHERE id=$1",
          [
            job.id,
            JSON.stringify({
              phase: "preparing",
              current: i + 1,
              total: job.payload.files!.length,
            }),
          ],
        );
        const input = dataPath(c, file);
        const inputDuration = await probe(c, input, true);
        if (duration + inputDuration > c.MAX_SAMPLE_SECONDS)
          throw new AppError(
            422,
            `As amostras excedem ${c.MAX_SAMPLE_SECONDS} segundos no total.`,
          );
        const out = `samples/${job.voice_id}-${i}.mp3`;
        converted.push(out);
        await normalize(c, input, dataPath(c, out));
        const sampleDuration = await probe(c, dataPath(c, out));
        duration += sampleDuration;
        samples.push({
          id: randomUUID(),
          path: out,
          name: job.payload.names?.[i] || `Áudio ${i + 1}`,
          duration: sampleDuration,
          position: i,
        });
        if (duration > c.MAX_SAMPLE_SECONDS)
          throw new AppError(
            422,
            `As amostras excedem ${c.MAX_SAMPLE_SECONDS} segundos no total.`,
          );
      }
      if (!converted.length)
        throw new AppError(422, "Envie pelo menos uma amostra.");
      // Keep every reference recording, including when the provider's response
      // is lost. All files are sent together in the same cloning request.
      await transaction(db, async (client) => {
        for (const sample of samples)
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
          [voice.id, converted[0], duration],
        );
      });
      await db.query(
        "UPDATE jobs SET payload=jsonb_set(payload,'{progress}',$2::jsonb) WHERE id=$1",
        [
          job.id,
          JSON.stringify({
            phase: "cloning",
            current: converted.length,
            total: converted.length,
          }),
        ],
      );
      console.log(
        JSON.stringify({
          event: "clone_samples_submitting",
          jobId: job.id,
          voiceId: voice.id,
          sampleCount: converted.length,
          durationSeconds: duration,
        }),
      );
      const remote = await api.clone(
        voice.name,
        voice.id,
        converted.map((f) => dataPath(c, f)),
      );
      remoteSucceeded = true;
      console.log(
        JSON.stringify({
          event: "clone_samples_accepted",
          jobId: job.id,
          voiceId: voice.id,
          sampleCount: converted.length,
          durationSeconds: duration,
        }),
      );
      await transaction(db, async (client) => {
        await client.query(
          "UPDATE voices SET elevenlabs_id=$2,status=$3,sample_path=$4,duration_seconds=$5 WHERE id=$1",
          [
            voice.id,
            remote.voice_id,
            remote.requires_verification ? "verification" : "ready",
            converted[0],
            duration,
          ],
        );
        await client.query(
          "UPDATE jobs SET status='completed',finished_at=now(),payload=$2::jsonb WHERE id=$1",
          [
            job.id,
            JSON.stringify({
              sample_count: converted.length,
              duration_seconds: duration,
            }),
          ],
        );
      });
    } else if (job.kind === "generate") {
      if (voice.status !== "ready" || !voice.elevenlabs_id)
        throw new AppError(409, "Esta voz ainda não está disponível.");
      const relative = `outputs/${job.id}.ogg`,
        tmp = dataPath(c, relative + ".part");
      let speechText = job.payload.text!;
      const speechVersion = job.speech_version ?? "v2";
      // Explicit opt-in snapshot: disabled jobs never instantiate or call an LLM.
      if (!job.payload.input && job.adjust_text === true) {
        const service =
          textAdjustment ??
          new OpenRouterTextAdjustment({
            ...c,
            OPENROUTER_MODEL: job.adjustment_model || c.OPENROUTER_MODEL,
          });
        const result = await service.adjust(speechText, speechVersion);
        speechText = result.text;
        await db.query(
          "UPDATE jobs SET adjusted_text=$2,adjustment_status=$3,adjustment_model=$4 WHERE id=$1",
          [job.id, speechText, result.status, result.model],
        );
      }
      const source = dataPath(c, `outputs/${job.id}.source.mp3.part`);
      console.log(
        JSON.stringify({
          event: job.payload.input ? 'audio_file_conversion_submitting' : "speech_generation_submitting",
          jobId: job.id,
          version: speechVersion,
          model: job.payload.input ? 'eleven_multilingual_sts_v2' : SPEECH_MODELS[speechVersion].id,
          adjustText: job.adjust_text === true,
        }),
      );
      if(job.payload.input) {
        await api.convertVoice(voice.elevenlabs_id,dataPath(c,job.payload.input),source);
      } else await api.generate(
        voice.elevenlabs_id,
        speechText,
        source,
        job.adjust_text === true,
        speechVersion,
      );
      remoteSucceeded = true;
      console.log(
        JSON.stringify({ event: job.payload.input ? 'audio_file_conversion_received' : "speech_generation_received", jobId: job.id }),
      );
      let outputDuration: number;
      try {
        await encodeOgg(c, source, tmp);
        outputDuration = await probe(c, tmp);
      } catch {
        // Synthesis has already been paid for. Keep its valid original if
        // local conversion fails; playback retries only the local conversion.
        const sourceDuration = await probe(c, source);
        const original = `outputs/${job.id}.mp3`;
        await rename(source, dataPath(c, original));
        await db.query(
          "UPDATE jobs SET status='completed',output_path=$2,duration_seconds=$3,finished_at=now() WHERE id=$1",
          [job.id, original, sourceDuration],
        );
        console.warn(
          JSON.stringify({ event: "ogg_conversion_pending", jobId: job.id }),
        );
        return;
      }
      await rename(tmp, dataPath(c, relative));
      await db.query(
        "UPDATE jobs SET status='completed',output_path=$2,duration_seconds=$3,finished_at=now() WHERE id=$1",
        [job.id, relative, outputDuration],
      );
    } else {
      if (voice.elevenlabs_id) await api.delete(voice.elevenlabs_id);
      remoteSucceeded = true;
      await transaction(db, async (client) => {
        await client.query(
          "UPDATE voices SET status='deleted',sample_path=NULL WHERE id=$1",
          [voice.id],
        );
        await client.query("DELETE FROM voice_samples WHERE voice_id=$1", [
          voice.id,
        ]);
        await client.query(
          "UPDATE jobs SET status='completed',finished_at=now() WHERE id=$1",
          [job.id],
        );
      });
      // Generated audio remains playable after voice deletion.
      const files = await readdir(dataPath(c, "samples"));
      for (const file of files.filter((f) => f.startsWith(voice.id + "-")))
        await rm(dataPath(c, "samples/" + file), { force: true }).catch(
          () => {},
        );
    }
  } catch (e) {
    const uncertain = remoteSucceeded || (e instanceof AppError && e.uncertain);
    const message =
      e instanceof AppError
        ? e.message
        : "Falha interna ao processar. Consulte o administrador.";
    await transaction(db, async (client) => {
      await client.query(
        "UPDATE jobs SET status=$2,error=$3,finished_at=now(),adjustment_status=CASE WHEN adjustment_status='pending' THEN 'failed' ELSE adjustment_status END WHERE id=$1",
        [job.id, uncertain ? "uncertain" : "failed", message],
      );
      if (job.kind !== "generate")
        await client.query("UPDATE voices SET status=$2 WHERE id=$1", [
          job.voice_id,
          uncertain
            ? "uncertain"
            : job.kind === "delete"
              ? job.payload.previousStatus || "ready"
              : "failed",
        ]);
    });
  } finally {
    for (const file of job.payload.files || [])
      await rm(dataPath(c, file), { force: true }).catch(() => {});
    // Every saved reference remains independently playable in the library.
    const { rows } = await db.query(
      "SELECT file_path FROM voice_samples WHERE voice_id=$1",
      [job.voice_id],
    );
    const retained = new Set(rows.map((row) => row.file_path));
    for (const file of converted)
      if (!retained.has(file))
        await rm(dataPath(c, file), { force: true }).catch(() => {});
    await rm(dataPath(c, `outputs/${job.id}.mp3.part`), { force: true }).catch(
      () => {},
    );
    for (const suffix of [".source.mp3.part", ".ogg.part"])
      await rm(dataPath(c, `outputs/${job.id}${suffix}`), {
        force: true,
      }).catch(() => {});
  }
}

export function startWorker(db: Db, c: Config, api: ElevenLabs) {
  let stopped = false;
  let healthy = false;
  const done = (async () => {
    const lock = await db.connect();
    lock.on("error", () => {
      healthy = false;
      console.error(
        "Conexão do worker interrompida. Encerrando para preservar a fila.",
      );
      process.exit(1);
    });
    try {
      const { rows } = await lock.query(
        "SELECT pg_try_advisory_lock(827417) AS acquired",
      );
      if (!rows[0].acquired)
        throw new Error(
          "Já existe outro worker. Use uma única réplica com volume persistente.",
        );
      await recover(db);
      healthy = true;
      while (!stopped) {
        const { rows: jobs } = await db.query(
          "UPDATE jobs SET status='processing' WHERE id=(SELECT id FROM jobs WHERE status='pending' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *",
        );
        if (jobs.length) await runJob(db, c, api, jobs[0]);
        else {
          await cleanupUploads(db, c);
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
    } finally {
      healthy = false;
      await lock.query("SELECT pg_advisory_unlock(827417)").catch(() => {});
      lock.release();
    }
  })();
  return {
    done,
    isHealthy: () => healthy,
    stop: () => {
      stopped = true;
    },
  };
}
let lastCleanup = 0;
async function cleanupUploads(db: Db, c: Config) {
  if (Date.now() - lastCleanup < 3600000) return;
  lastCleanup = Date.now();
  await cleanupDeletedAudio(db, c);
  const { rows } = await db.query(
    "SELECT payload FROM jobs WHERE status IN ('pending','processing')",
  );
  const retained = new Set(rows.flatMap((r) => r.payload.files || []));
  for (const file of await readdir(dataPath(c, "uploads"))) {
    const relative = "uploads/" + file;
    if (
      !retained.has(relative) &&
      Date.now() - (await stat(dataPath(c, relative))).mtimeMs > 86400000
    )
      await rm(dataPath(c, relative), { force: true });
  }
  // Partial outputs from a killed process are not playable results.
  for (const file of await readdir(dataPath(c, "outputs"))) {
    if (!file.endsWith(".part")) continue;
    const relative = "outputs/" + file;
    if (Date.now() - (await stat(dataPath(c, relative))).mtimeMs > 86400000)
      await rm(dataPath(c, relative), { force: true });
  }
}
