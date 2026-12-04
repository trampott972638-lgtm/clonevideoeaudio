import type { RecordingStats } from './recording-dsp.js';

type QualityOptions = { maxBytes: number; durationHint: number; signal?: AbortSignal };
type PreparedRecording = { blob: Blob; duration: number; stats?: RecordingStats; notice?: string };
const cancelled = (signal?: AbortSignal) => { if (signal?.aborted) throw new DOMException('Recording closed', 'AbortError'); };

export async function prepareRecording(original: Blob, { maxBytes, durationHint, signal }: QualityOptions): Promise<PreparedRecording> {
  cancelled(signal);
  const fallback = { blob: original, duration: durationHint, notice: 'Não foi possível ajustar o volume. Sua gravação original foi preservada.' };
  // Do not decode unbounded audio into mobile memory. Long clone references
  // remain usable in their original, already high-bitrate recording format.
  if (!globalThis.OfflineAudioContext || !globalThis.Worker || durationHint > 300) return fallback;
  try {
    let rate = 48000;
    const fits = (sampleRate: number, duration: number) => Math.ceil(duration * sampleRate) * 2 + 44 <= maxBytes;
    if (!fits(rate, durationHint + 0.1)) rate = fits(44100, durationHint + 0.1) ? 44100 : 32000;
    if (!fits(rate, durationHint + 0.1)) return fallback;
    let context = new OfflineAudioContext(1, 1, rate);
    let decoded: AudioBuffer | null = await context.decodeAudioData(await original.arrayBuffer());
    cancelled(signal);
    const duration = decoded.duration;
    if (!Number.isFinite(duration) || duration <= 0 || duration > 300.1 || decoded.numberOfChannels > 2) return fallback;
    if (!fits(rate, duration)) {
      if (rate === 32000 || !fits(32000, duration)) return fallback;
      rate = 32000; context = new OfflineAudioContext(1, 1, rate);
      decoded = await context.decodeAudioData(await original.arrayBuffer());
      cancelled(signal);
    }
    const channels: ArrayBuffer[] = [];
    for (let channel = 0; channel < decoded.numberOfChannels; channel++) {
      const samples = new Float32Array(decoded.length); decoded.copyFromChannel(samples, channel); channels.push(samples.buffer);
    }
    decoded = null; // Release decoded browser PCM while the worker owns copies.
    return await new Promise<PreparedRecording>((resolve, reject) => {
      const worker = new Worker(new URL('./recording-worker.ts', import.meta.url), { type: 'module' });
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); worker.terminate(); };
      const abort = () => { cleanup(); reject(new DOMException('Recording closed', 'AbortError')); };
      const timer = setTimeout(() => { cleanup(); resolve(fallback); }, 20000);
      worker.onmessage = (event: MessageEvent<{ wav?: ArrayBuffer; stats?: RecordingStats }>) => {
        cleanup();
        if (!event.data.wav || event.data.wav.byteLength > maxBytes) { resolve(fallback); return; }
        resolve({ blob: new Blob([event.data.wav], { type: 'audio/wav' }), duration, stats: event.data.stats });
      };
      worker.onerror = event => { event.preventDefault(); cleanup(); resolve(fallback); };
      worker.onmessageerror = () => { cleanup(); resolve(fallback); };
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      try { worker.postMessage({ channels, rate }, channels); } catch { cleanup(); resolve(fallback); }
    });
  } catch (error) {
    cancelled(signal);
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    return fallback;
  }
}
