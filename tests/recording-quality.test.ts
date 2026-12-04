import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRecordingPcm, recordingWav, RECORDING_PEAK } from '../src/recording-dsp.js';

const rate = 48000;
const tone = (amplitude: number, seconds = 1, frequency = 440) => Float32Array.from({ length: Math.round(rate * seconds) }, (_, i) => amplitude * Math.sin(2 * Math.PI * frequency * i / rate));
const rms = (samples: Float32Array, start = 2400, end = samples.length) => Math.sqrt(samples.subarray(start, end).reduce((sum, value) => sum + value * value, 0) / (end - start));

test('quiet voice gains up to 12 dB while preserving duration, waveform, pauses and relative delivery', () => {
  const input = tone(0.025, 2);
  input.fill(0, rate / 2, rate); // A real silent pause must not disappear.
  for (let i = rate * 1.5; i < input.length; i++) input[i] *= 0.5;
  const before = input.slice(), { samples, stats } = normalizeRecordingPcm([input], rate);
  assert.equal(samples.length, before.length);
  assert.ok(stats.gainDb > 11.9 && stats.gainDb <= 12.001);
  assert.ok(rms(samples, 2400, 20000) > rms(before, 2400, 20000) * 3.9);
  assert.ok(rms(samples, 27000, 45000) < 1e-8, 'do not fill the pause with generated noise');
  const strong = rms(samples, 50000, 68000), soft = rms(samples, 75000, 93000);
  assert.ok(Math.abs(strong / soft - 2) < 0.02, 'constant gain preserves the softer words');
  assert.equal(stats.limited, false);
});

test('adequate recording reaches a comfortable level without exceeding the peak ceiling', () => {
  const { samples, stats } = normalizeRecordingPcm([tone(0.06)], rate);
  assert.ok(Math.abs(rms(samples) - 0.1) < 0.003);
  assert.ok(stats.gainDb > 7 && stats.gainDb < 8);
  assert.ok(stats.peakAfter <= RECORDING_PEAK + 1e-7);
  const good = normalizeRecordingPcm([tone(Math.SQRT2 * 0.1)], rate);
  assert.equal(good.stats.gainDb, 0, 'already adequate voices do not receive unnecessary gain');
});

test('isolated loud transients are limited without flat-topping, shifting the recording or reducing the whole clip to the transient level', () => {
  const source = tone(0.04, 2); source[rate] = 0.99; source[rate + 1] = -0.99;
  const { samples, stats } = normalizeRecordingPcm([source], rate);
  assert.equal(samples.length, rate * 2); assert.equal(stats.limited, true);
  assert.ok(stats.gainDb > 8);
  assert.ok(stats.peakAfter <= RECORDING_PEAK + 1e-7);
  assert.ok(rms(samples, 2400, 42000) > 0.09);
  assert.ok(rms(samples, 80000, 94000) > 0.09, 'the gain recovers after the loud event');
  assert.ok(samples.every(Number.isFinite));
  assert.ok(samples.filter(value => Math.abs(value) >= RECORDING_PEAK - 0.00001).length < 10);
});

test('silence and noise-floor input are not amplified; rumble and DC are removed without thinning the voice', () => {
  const silence = normalizeRecordingPcm([new Float32Array(rate)], rate);
  assert.equal(silence.stats.gainDb, 0); assert.equal(silence.stats.peakAfter, 0);
  const quiet = tone(0.0001); const noise = normalizeRecordingPcm([quiet], rate);
  assert.equal(noise.stats.gainDb, 0);
  const mixed = tone(0.05);
  for (let i = 0; i < mixed.length; i++) mixed[i] += 0.1 + 0.1 * Math.sin(2 * Math.PI * 15 * i / rate);
  const result = normalizeRecordingPcm([mixed], rate);
  const dc = result.samples.subarray(2400).reduce((sum, value) => sum + value, 0) / (rate - 2400);
  assert.ok(Math.abs(dc) < 0.001); assert.ok(rms(result.samples) > 0.09);
});

test('silent, DC-only and inverted microphone channels cannot cancel or halve the selected voice', () => {
  const inverted = tone(0.05); for (let i = 0; i < inverted.length; i++) inverted[i] *= -1;
  assert.ok(rms(normalizeRecordingPcm([tone(0.05), inverted], rate).samples) > 0.09);
  const mono = normalizeRecordingPcm([new Float32Array(rate), tone(0.05)], rate);
  assert.equal(mono.stats.channel, 1); assert.ok(rms(mono.samples) > 0.09);
  const dc = normalizeRecordingPcm([new Float32Array(rate).fill(0.4), tone(0.05)], rate);
  assert.equal(dc.stats.channel, 1);
});

test('PCM WAV is lossless 16-bit mono with exact sample count and correct duration headers', () => {
  const samples = tone(0.3, 0.2), wav = recordingWav(samples, rate), view = new DataView(wav);
  assert.equal(Buffer.from(wav).subarray(0, 4).toString(), 'RIFF');
  assert.equal(Buffer.from(wav).subarray(8, 12).toString(), 'WAVE');
  assert.equal(view.getUint16(22, true), 1); assert.equal(view.getUint32(24, true), rate);
  assert.equal(view.getUint16(34, true), 16); assert.equal(wav.byteLength, 44 + samples.length * 2);
  for (let i = 0; i < samples.length; i++) assert.ok(Math.abs(view.getInt16(44 + i * 2, true) / 32768 - samples[i]) < 0.00005);
});
