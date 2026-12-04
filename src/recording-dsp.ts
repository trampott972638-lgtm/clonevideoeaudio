// Local microphone recordings only. No speech synthesis or uploaded files.
// Constant gain preserves the relative levels of words and pauses; a short
// look-ahead limiter only reduces peaks that would otherwise overload PCM.
const TARGET_RMS = 10 ** (-20 / 20);
const MAX_GAIN = 10 ** (12 / 20);
export const RECORDING_PEAK = 10 ** (-1.5 / 20);
export type RecordingStats = { gainDb: number; activeRms: number; peakBefore: number; peakAfter: number; limited: boolean; channel: number };

function level(samples: Float32Array, rate: number) {
  const size = Math.max(1, Math.round(rate * 0.02)), frames: number[] = [];
  let peak = 0;
  for (let start = 0; start < samples.length; start += size) {
    const end = Math.min(samples.length, start + size); let energy = 0;
    for (let i = start; i < end; i++) { const value = Number.isFinite(samples[i]) ? samples[i] : 0; energy += value * value; peak = Math.max(peak, Math.abs(value)); }
    frames.push(Math.sqrt(energy / (end - start)));
  }
  const ranked = frames.filter(rms => rms > 0.0001).sort((a, b) => a - b);
  const reference = ranked[Math.floor(ranked.length * 0.95)] || 0;
  const gate = Math.max(0.001, reference * 0.2);
  const active = frames.filter(rms => rms >= gate);
  return { peak, rms: active.length ? Math.sqrt(active.reduce((sum, rms) => sum + rms * rms, 0) / active.length) : 0 };
}

function removeRumble(samples: Float32Array, rate: number) {
  // Gentle 60 Hz Butterworth high-pass removes DC and handling rumble without
  // the 300 Hz output cut of telephone audio. No denoising or noise gate.
  const w = 2 * Math.PI * 60 / rate, cosine = Math.cos(w), alpha = Math.sin(w) / Math.SQRT2;
  const a0 = 1 + alpha, b0 = (1 + cosine) / (2 * a0), b1 = -(1 + cosine) / a0, b2 = b0, a1 = -2 * cosine / a0, a2 = (1 - alpha) / a0;
  const initial = Number.isFinite(samples[0]) ? samples[0] : 0;
  let x1 = initial, x2 = initial, y1 = 0, y2 = 0;
  for (let i = 0; i < samples.length; i++) {
    const x = Number.isFinite(samples[i]) ? samples[i] : 0;
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    samples[i] = y; x2 = x1; x1 = x; y2 = y1; y1 = y;
  }
}

export function normalizeRecordingPcm(channels: Float32Array[], rate: number): { samples: Float32Array; stats: RecordingStats } {
  if (!channels.length || !channels[0].length || !Number.isFinite(rate) || rate < 8000 || rate > 192000 || channels.some(channel => channel.length !== channels[0].length)) throw new Error('Invalid microphone PCM');
  // Some phones expose a silent second channel or inverted stereo. Selecting
  // the stronger channel avoids halving the voice or cancelling it in mono.
  let channel = 0, score = -1;
  channels.forEach((samples, index) => { removeRumble(samples, rate); const rms = level(samples, rate).rms; if (rms > score) { score = rms; channel = index; } });
  const samples = channels[channel];
  const measured = level(samples, rate);
  let gain = measured.rms > 0 && measured.peak >= 0.005 ? Math.min(MAX_GAIN, TARGET_RMS / measured.rms) : 1;
  if (gain > 0.89 && gain < 1.12) gain = 1;
  const limited = measured.peak * gain > RECORDING_PEAK;
  let envelopes: Float32Array | undefined;
  const block = Math.max(1, Math.round(rate * 0.001));
  if (limited) {
    envelopes = new Float32Array(Math.ceil(samples.length / block));
    const release = 1 - Math.exp(-block / (rate * 0.08)), attackStep = block / (rate * 0.005);
    let previous = 1;
    for (let frame = 0; frame < envelopes.length; frame++) {
      let peak = 0;
      for (let i = frame * block; i < Math.min(samples.length, (frame + 1) * block); i++) peak = Math.max(peak, Math.abs(samples[i]) * gain);
      previous = Math.min(peak > RECORDING_PEAK ? RECORDING_PEAK / peak : 1, previous + (1 - previous) * release);
      envelopes[frame] = previous;
    }
    for (let frame = envelopes.length - 2; frame >= 0; frame--) envelopes[frame] = Math.min(envelopes[frame], envelopes[frame + 1] + attackStep);
  }
  let peakAfter = 0;
  for (let frame = 0; frame * block < samples.length; frame++) {
    const start = frame * block, end = Math.min(samples.length, start + block);
    const current = envelopes?.[frame] ?? 1;
    const left = Math.min(current, envelopes?.[Math.max(0, frame - 1)] ?? 1);
    const right = Math.min(current, envelopes?.[Math.min((envelopes?.length ?? 1) - 1, frame + 1)] ?? 1);
    for (let i = start; i < end; i++) {
      const envelope = left + (right - left) * (i - start) / block;
      samples[i] = Math.max(-RECORDING_PEAK, Math.min(RECORDING_PEAK, samples[i] * gain * envelope));
      peakAfter = Math.max(peakAfter, Math.abs(samples[i]));
    }
  }
  return { samples, stats: { gainDb: 20 * Math.log10(gain), activeRms: measured.rms, peakBefore: measured.peak, peakAfter, limited, channel } };
}

export function recordingWav(samples: Float32Array, rate: number): ArrayBuffer {
  const result = new ArrayBuffer(44 + samples.length * 2), view = new DataView(result);
  const text = (offset: number, value: string) => { for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i)); };
  text(0, 'RIFF'); view.setUint32(4, result.byteLength - 8, true); text(8, 'WAVE'); text(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) { const value = Math.max(-1, Math.min(1, Number.isFinite(samples[i]) ? samples[i] : 0)); view.setInt16(44 + i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true); }
  return result;
}
