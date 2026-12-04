import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import type { Config } from "./config.js";
import { AppError } from "./errors.js";
const exec = promisify(execFile);
const formats =
  "wav,mp3,flac,ogg,aac,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,aiff";
export const dataPath = (c: Config, relative: string) => {
  const p = path.resolve(c.DATA_DIR, relative);
  if (!p.startsWith(c.DATA_DIR + path.sep))
    throw new AppError(500, "Caminho de arquivo inválido.");
  return p;
};
export async function prepareStorage(c: Config) {
  for (const dir of ["uploads", "samples", "outputs"])
    await mkdir(dataPath(c, dir), { recursive: true });
  await exec(c.FFMPEG_PATH, ["-version"], { timeout: 10000 });
  await exec(c.FFPROBE_PATH, ["-version"], { timeout: 10000 });
}
export async function probe(
  c: Config,
  file: string,
  allowUnknownDuration = false,
) {
  try {
    const { stdout } = await exec(
      c.FFPROBE_PATH,
      [
        "-v",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-format_whitelist",
        formats,
        "-show_entries",
        "format=duration:stream=codec_type",
        "-of",
        "json",
        file,
      ],
      { timeout: 20000, maxBuffer: 1024 * 1024 },
    );
    const info = JSON.parse(stdout);
    const duration = Number(info.format?.duration);
    if (
      !info.streams?.some(
        (s: { codec_type: string }) => s.codec_type === "audio",
      )
    )
      throw new AppError(
        422,
        "O arquivo não contém uma faixa de áudio. Escolha um áudio ou um vídeo com som.",
      );
    // MediaRecorder WebM streams often omit duration until remuxed.
    if (allowUnknownDuration && !Number.isFinite(duration)) return 0;
    if (!Number.isFinite(duration) || duration <= 0) throw new Error();
    return duration;
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(
      422,
      "Arquivo inválido ou formato de áudio/vídeo não reconhecido.",
    );
  }
}
export async function normalize(c: Config, input: string, output: string) {
  try {
    await exec(
      c.FFMPEG_PATH,
      [
        "-nostdin",
        "-v",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-format_whitelist",
        formats,
        "-i",
        input,
        "-map",
        "0:a:0",
        "-vn",
        "-ac",
        "1",
        "-ar",
        "44100",
        "-c:a",
        "libmp3lame",
        "-b:a",
        "192k",
        "-t",
        String(c.MAX_SAMPLE_SECONDS + 1),
        "-y",
        output,
      ],
      { timeout: 120000, maxBuffer: 1024 * 1024 },
    );
    if ((await stat(output)).size > c.MAX_FILE_MB * 1024 * 1024)
      throw new AppError(413, "Áudio convertido excede o limite por arquivo.");
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw new AppError(422, "Não foi possível processar este áudio.");
  }
}

// Real OGG container with Opus speech encoding; never just rename an MP3.
// No trimming, tempo, pitch or loudness filters are applied.
export async function encodeOgg(c: Config, input: string, output: string) {
  try {
    await exec(
      c.FFMPEG_PATH,
      [
        "-nostdin",
        "-v",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-format_whitelist",
        formats,
        "-i",
        input,
        "-map",
        "0:a:0",
        "-vn",
        "-ac",
        "1",
        "-ar",
        "48000",
        "-c:a",
        "libopus",
        "-b:a",
        "64k",
        "-vbr",
        "on",
        "-application",
        "voip",
        "-f",
        "ogg",
        "-y",
        output,
      ],
      { timeout: 120000, maxBuffer: 1024 * 1024 },
    );
    const info = await stat(output);
    if (!info.size || info.size > 64 * 1024 * 1024)
      throw new Error("Invalid output size");
  } catch {
    throw new AppError(
      422,
      "Não foi possível converter o áudio para OGG/Opus.",
    );
  }
}
