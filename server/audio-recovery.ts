import { copyFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Db } from "./db.js";
import { transaction } from "./db.js";
import type { Config } from "./config.js";
import { ElevenLabs } from "./elevenlabs.js";
import { dataPath, probe, encodeOgg } from "./audio.js";
import { AppError } from "./errors.js";
import { SPEECH_MODELS, type SpeechVersion } from "./speech-models.js";
import { recoverLegacySamples } from "./sample-recovery.js";

export async function audioExists(c: Config, relative: string) {
  try {
    const info = await stat(dataPath(c, relative));
    return info.isFile() && info.size > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

// Downloads only: never regenerate speech or reclone a voice to repair storage.
export class AudioRecovery {
  private running = new Map<string, Promise<void>>();
  private failures = new Map<string, { until: number; error: unknown }>();
  constructor(
    private db: Db,
    private c: Config,
    private api: ElevenLabs,
  ) {}
  private async once(key: string, action: () => Promise<void>) {
    const current = this.running.get(key);
    if (current) return current;
    const failed = this.failures.get(key);
    if (failed && failed.until > Date.now()) throw failed.error;
    this.failures.delete(key);
    const operation = action()
      .catch((error) => {
        // Short negative cache prevents a broken player from flooding the API.
        if (this.failures.size >= 200)
          this.failures.delete(this.failures.keys().next().value!);
        this.failures.set(key, { until: Date.now() + 30000, error });
        console.error(
          JSON.stringify({
            event: "audio_recovery_failed",
            resource: key,
            status: error instanceof AppError ? error.status : 500,
          }),
        );
        throw error;
      })
      .finally(() => this.running.delete(key));
    this.running.set(key, operation);
    return operation;
  }
  private async localCopy(relative: string) {
    const legacy = { ...this.c, DATA_DIR: path.resolve("data") };
    if (
      legacy.DATA_DIR === this.c.DATA_DIR ||
      !(await audioExists(legacy, relative))
    )
      return false;
    const target = dataPath(this.c, relative),
      temporary = target + "." + randomUUID() + ".part";
    try {
      await copyFile(dataPath(legacy, relative), temporary);
      await probe(this.c, temporary);
      await rename(temporary, target);
      return true;
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
  }
  async playableOutput(jobId: string, relative: string) {
    await this.output(jobId, relative);
    if (path.extname(relative) === ".ogg") return;
    await this.once("ogg:" + jobId, async () => {
      const job = (
        await this.db.query(
          "SELECT output_path,deleted_at FROM jobs WHERE id=$1",
          [jobId],
        )
      ).rows[0];
      if (!job || job.deleted_at) throw new AppError(404, "Áudio excluído.");
      if (path.extname(job.output_path) === ".ogg") return;
      const source = job.output_path,
        output = `outputs/${jobId}.ogg`,
        temporary = output + "." + randomUUID() + ".part";
      try {
        await encodeOgg(
          this.c,
          dataPath(this.c, source),
          dataPath(this.c, temporary),
        );
        const duration = await probe(this.c, dataPath(this.c, temporary));
        await transaction(this.db, async (client) => {
          const current = (
            await client.query(
              "SELECT deleted_at,output_path FROM jobs WHERE id=$1 FOR UPDATE",
              [jobId],
            )
          ).rows[0];
          if (!current || current.deleted_at || current.output_path !== source)
            throw new AppError(404, "Áudio excluído ou alterado.");
          await rename(dataPath(this.c, temporary), dataPath(this.c, output));
          await client.query(
            "UPDATE jobs SET output_path=$2,duration_seconds=$3 WHERE id=$1",
            [jobId, output, duration],
          );
        });
        await rm(dataPath(this.c, source), { force: true }).catch(() => {});
      } finally {
        await rm(dataPath(this.c, temporary), { force: true }).catch(() => {});
      }
    });
  }
  async sample(voiceId: string, relative: string) {
    if (await audioExists(this.c, relative)) return;
    return this.once("voice:" + voiceId, async () => {
      const references = (
        await this.db.query(
          "SELECT file_path FROM voice_samples WHERE voice_id=$1",
          [voiceId],
        )
      ).rows;
      for (const reference of references)
        if (!(await audioExists(this.c, reference.file_path)))
          await this.localCopy(reference.file_path);
      if (
        references.length &&
        (
          await Promise.all(
            references.map((reference) =>
              audioExists(this.c, reference.file_path),
            ),
          )
        ).every(Boolean)
      )
        return;
      const voice = (
        await this.db.query(
          "SELECT elevenlabs_id FROM voices WHERE id=$1 AND status IN ('ready','verification')",
          [voiceId],
        )
      ).rows[0];
      if (!voice?.elevenlabs_id)
        throw new AppError(404, "Amostra não disponível para recuperação.");
      const remote = await this.api.voice(voice.elevenlabs_id);
      const recovered = await recoverLegacySamples(
        this.db,
        this.c,
        this.api,
        [remote],
        voiceId,
      );
      if (!recovered.restored)
        throw new AppError(
          404,
          "A ElevenLabs não disponibilizou a amostra para recuperação. A voz continua disponível para gerar áudio.",
        );
      console.log(
        JSON.stringify({
          event: "voice_samples_restored",
          voiceId,
          count: recovered.restored,
        }),
      );
    });
  }
  async output(jobId: string, relative: string) {
    if (await audioExists(this.c, relative)) return;
    return this.once("job:" + jobId, async () => {
      if (
        (await audioExists(this.c, relative)) ||
        (await this.localCopy(relative))
      )
        return;
      const job = (
        await this.db.query(
          "SELECT j.*,v.elevenlabs_id FROM jobs j JOIN voices v ON v.id=j.voice_id WHERE j.id=$1 AND j.kind='generate' AND j.status='completed' AND j.deleted_at IS NULL",
          [jobId],
        )
      ).rows[0];
      if (!job?.elevenlabs_id)
        throw new AppError(404, "Áudio não disponível para recuperação.");
      // Another playback may have upgraded this old MP3 while we were waiting.
      if (
        job.output_path !== relative &&
        (await audioExists(this.c, job.output_path))
      )
        return;
      const from = Math.floor(new Date(job.created_at).getTime() / 1000) - 60;
      const to =
        Math.ceil(
          new Date(job.finished_at || job.created_at).getTime() / 1000,
        ) + 600;
      const text = job.adjusted_text ?? job.payload.text;
      // Voice conversion has no source text to safely match in TTS history.
      if(job.payload.input)throw new AppError(404,'O áudio convertido não está disponível no armazenamento. Nenhuma nova conversão foi solicitada.');
      const version: SpeechVersion = job.speech_version ?? "v2";
      const history = await this.api.history(
        job.elevenlabs_id,
        from,
        to,
        version,
      );
      const matches = history.filter(
        (item) =>
          typeof item.history_item_id === "string" &&
          (version === "v4" && item.dialogue
            ? item.dialogue.length === 1 &&
              item.dialogue[0].voice_id === job.elevenlabs_id &&
              item.dialogue[0].text === text
            : item.voice_id === job.elevenlabs_id && item.text === text) &&
          item.model_id === SPEECH_MODELS[version].id &&
          item.date_unix >= from &&
          item.date_unix < to,
      );
      const unique = [
        ...new Map(
          matches.map((item) => [item.history_item_id, item]),
        ).values(),
      ];
      if (unique.length !== 1)
        throw new AppError(
          404,
          unique.length
            ? "Existem vários áudios iguais no histórico; a recuperação automática não pôde identificar este arquivo com segurança."
            : "Este áudio não está disponível no histórico da ElevenLabs.",
        );
      const temporary = `outputs/${jobId}-restore-${randomUUID()}.part`;
      const encoded = temporary + ".ogg.part";
      try {
        await this.api.downloadHistory(
          unique[0].history_item_id,
          dataPath(this.c, temporary),
        );
        let restoredFile = temporary;
        if (path.extname(relative) === ".ogg") {
          await encodeOgg(
            this.c,
            dataPath(this.c, temporary),
            dataPath(this.c, encoded),
          );
          restoredFile = encoded;
        }
        const duration = await probe(this.c, dataPath(this.c, restoredFile));
        await transaction(this.db, async (client) => {
          const current = (
            await client.query(
              "SELECT deleted_at,output_path FROM jobs WHERE id=$1 FOR UPDATE",
              [jobId],
            )
          ).rows[0];
          if (
            !current ||
            current.deleted_at ||
            current.output_path !== relative
          )
            throw new AppError(404, "Áudio excluído.");
          await rename(
            dataPath(this.c, restoredFile),
            dataPath(this.c, relative),
          );
          await client.query(
            "UPDATE jobs SET duration_seconds=$2 WHERE id=$1",
            [jobId, duration],
          );
        });
        console.log(
          JSON.stringify({ event: "generated_audio_restored", jobId }),
        );
      } finally {
        await rm(dataPath(this.c, temporary), { force: true }).catch(() => {});
        await rm(dataPath(this.c, encoded), { force: true }).catch(() => {});
      }
    });
  }
}
