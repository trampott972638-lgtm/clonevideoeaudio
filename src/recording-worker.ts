import { normalizeRecordingPcm, recordingWav } from './recording-dsp.js';

const scope = self as unknown as { onmessage: (event: MessageEvent<{ channels: ArrayBuffer[]; rate: number }>) => void; postMessage: (message: unknown, transfer?: ArrayBuffer[]) => void };
scope.onmessage = event => {
  try {
    const { rate, channels } = event.data;
    const { samples, stats } = normalizeRecordingPcm(channels.map(buffer => new Float32Array(buffer)), rate);
    const wav = recordingWav(samples, rate);
    scope.postMessage({ wav, stats }, [wav]);
  } catch { scope.postMessage({ error: true }); }
};
