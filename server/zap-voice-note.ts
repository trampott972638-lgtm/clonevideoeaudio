import { spawn } from 'node:child_process';
import type { Config } from './config.js';
import { probe } from './audio.js';
import { AppError } from './errors.js';

export type VoiceNoteMetadata = { seconds: number; waveform: Uint8Array };

// Read the finished audio without modifying or re-encoding it. Baileys expects
// 64 real amplitude samples, normalized to 0..100, on a WhatsApp voice note.
export async function voiceNoteMetadata(config: Config, file: string): Promise<VoiceNoteMetadata> {
  const duration = await probe(config, file), rate = 8000;
  return new Promise((resolve, reject) => {
    const child = spawn(config.FFMPEG_PATH, ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-i', file, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', String(rate), '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const sums = new Float64Array(64), counts = new Float64Array(64);
    let sample = 0, pending: number | undefined, finished = false;
    const timer = setTimeout(() => { finish(new AppError(504, 'Não foi possível preparar a visualização do áudio a tempo.')); child.kill(); }, 120000);
    function finish(error?: Error) {
      if (finished) return;
      finished = true; clearTimeout(timer);
      if (error) { reject(error); return; }
      const averages = Array.from(sums, (sum, index) => counts[index] ? sum / counts[index] : 0);
      const peak = Math.max(...averages);
      resolve({ seconds: Math.max(1, Math.round(duration)), waveform: Uint8Array.from(averages, value => peak ? Math.min(100, Math.round(value / peak * 100)) : 0) });
    }
    function add(value: number) {
      const bin = Math.min(63, Math.floor(sample++ * 64 / (duration * rate)));
      sums[bin] += Math.abs(value); counts[bin]++;
    }
    child.stdout.on('data', (chunk: Buffer) => {
      let offset = 0;
      if (pending !== undefined && chunk.length) {
        const value = pending | (chunk[0] << 8); add(value >= 32768 ? value - 65536 : value); pending = undefined; offset = 1;
      }
      for (; offset + 1 < chunk.length; offset += 2) add(chunk.readInt16LE(offset));
      if (offset < chunk.length) pending = chunk[offset];
    });
    child.on('error', finish);
    child.on('close', code => finish(code === 0 && sample > 0 ? undefined : new AppError(422, 'Não foi possível ler as ondas sonoras deste áudio.')));
  });
}
