// Focused capture/preview checks only; no real provider requests or sends.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import ts from 'typescript';
import { chromium } from 'playwright';
import { testDb } from './helpers.js';
import { parseConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { ElevenLabs } from '../server/elevenlabs.js';
import { Zap } from '../server/zap.js';
import { newSession, cookieName } from '../server/auth.js';

const root = await mkdtemp(path.join(tmpdir(), 'vox-capture-quality-'));
const { db, engine } = await testDb();
const config = parseConfig({ DATABASE_URL: 'test', APP_ORIGIN: 'http://127.0.0.1', ADMIN_PASSWORD: 'test', ELEVENLABS_API_KEY: 'test', DATA_DIR: root });
const wav = path.join(root, 'quiet.wav'), longWav = path.join(root, 'long.wav');
for (const [file, seconds, rate] of [[wav, 2, 48000], [longWav, 299.8, 32000]] as const) await promisify(execFile)(config.FFMPEG_PATH, ['-v', 'error', '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=${rate}:duration=${seconds}`, '-af', 'volume=0.16', '-y', file], { windowsHide: true });
const owner = randomUUID(), contact = randomUUID();
await db.query("INSERT INTO users(id,username,name,password_hash) VALUES($1,'capture','Capture','unused')", [owner]);
await db.query("INSERT INTO voices(id,owner_id,name,elevenlabs_id,status) VALUES($1,$2,'Minha voz','capture-voice','ready')", [randomUUID(), owner]);
await db.query("INSERT INTO zap_preferences(owner_id,voice_id) VALUES($1,'capture-voice')", [owner]);
await db.query("INSERT INTO zap_contacts(id,owner_id,name,phone) VALUES($1,$2,'Contato de teste','5511999999999')", [contact, owner]);
let paidCalls = 0;
const provider = new ElevenLabs('test', async url => {
  if (new URL(String(url)).pathname === '/v2/voices') return Response.json({ voices: [{ voice_id: 'capture-voice', name: 'Minha voz', category: 'cloned' }], has_more: false });
  paidCalls++; throw new Error('Provider calls are forbidden in capture tests');
});
const zap = new Zap(db, config, provider);
zap.connections.status = async () => ({ status: 'connected', code: null });
const app = createApp(db, config, provider, () => true, zap);
const worker = (await readdir(path.resolve('dist/assets'))).find(file => /^recording-worker-.*\.js$/.test(file));
assert.ok(worker, 'build the frontend before running this test');
const helper = ts.transpileModule((await readFile('src/recording-quality.ts', 'utf8')).replace("new URL('./recording-worker.ts', import.meta.url)", `new URL('/assets/${worker}', import.meta.url)`), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
const server = createServer((req, res) => {
  if (req.url === '/capture-quality.js') { res.setHeader('content-type', 'text/javascript'); res.end(helper); return; }
  if (req.url === '/long.wav') { res.setHeader('content-type', 'audio/wav'); void readFile(longWav).then(bytes => res.end(bytes)); return; }
  app(req, res);
}).listen(0, '127.0.0.1');
await new Promise<void>(resolve => server.once('listening', resolve));
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
config.APP_ORIGIN = origin;
const executablePath = process.env.CHROME_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`] });
try {
  await mkdir('test-results', { recursive: true });
  const context = await browser.newContext({ permissions: ['microphone'], viewport: { width: 390, height: 844 } });
  const session = await newSession(db, { role: 'user', userId: owner });
  await context.addCookies([{ name: cookieName, value: session.token, url: origin, httpOnly: true }]);
  const page = await context.newPage(), errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const blobs = new Map<string, Blob>();
    (window as unknown as { captureBlobs: Map<string, Blob> }).captureBlobs = blobs;
    const createUrl = URL.createObjectURL.bind(URL), revokeUrl = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = value => { const url = createUrl(value); if (value instanceof Blob) blobs.set(url, value); return url; };
    URL.revokeObjectURL = url => { blobs.delete(url); revokeUrl(url); };
    const state = window as unknown as { captureTracks: MediaStreamTrack[]; activeCaptureWorkers: number };
    state.captureTracks = []; state.activeCaptureWorkers = 0;
    const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async constraints => { const stream = await get(constraints); state.captureTracks.push(...stream.getTracks()); return stream; };
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      private ended = false;
      constructor(url: string | URL, options?: WorkerOptions) { super(url, options); state.activeCaptureWorkers++; }
      terminate() { if (!this.ended) { this.ended = true; state.activeCaptureWorkers--; } super.terminate(); }
    };
  });
  await page.goto(origin);
  await page.getByRole('button', { name: 'Abrir menu', exact: true }).click();
  await page.getByRole('button', { name: 'Zap', exact: true }).click();
  await page.locator('.zap-contact').filter({ hasText: 'Contato de teste' }).click();
  await page.getByRole('button', { name: 'Gravar áudio', exact: true }).click();
  await page.getByText('Microfone ativo', { exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('.zap-record-heading > span')?.textContent?.startsWith('0:01'));
  assert.equal(await page.getByRole('button', { name: 'Pronto', exact: true }).evaluate(button => getComputedStyle(button).backgroundColor), 'rgb(21, 128, 61)');
  await page.getByRole('button', { name: 'Pronto', exact: true }).click();
  const player = page.getByLabel('Ouvir gravação original', { exact: true });
  await player.waitFor();
  const metrics = await player.evaluate(async element => {
    const audio = element as HTMLAudioElement, blob = (window as unknown as { captureBlobs: Map<string, Blob> }).captureBlobs.get(audio.src)!;
    const decoded = await new OfflineAudioContext(1, 1, 48000).decodeAudioData(await blob.arrayBuffer());
    const data = decoded.getChannelData(0); let sum = 0, peak = 0, count = 0;
    for (let i = 4800; i < data.length - 2400; i++) { sum += data[i] ** 2; peak = Math.max(peak, Math.abs(data[i])); count++; }
    return { type: blob.type, bytes: blob.size, duration: decoded.duration, channels: decoded.numberOfChannels, rms: Math.sqrt(sum / count), peak };
  });
  assert.equal(metrics.type, 'audio/wav'); assert.equal(metrics.channels, 1);
  assert.ok(metrics.rms > 0.045 && metrics.rms < 0.075, JSON.stringify(metrics));
  assert.ok(metrics.peak < 0.842); assert.ok(metrics.duration >= 1);
  await player.evaluate(element => (element as HTMLAudioElement).play());
  assert.equal(await player.evaluate(element => (element as HTMLAudioElement).paused), false);
  assert.deepEqual(await page.evaluate(() => { const state = window as unknown as { captureTracks: MediaStreamTrack[]; activeCaptureWorkers: number }; return { ended: state.captureTracks.every(track => track.readyState === 'ended'), workers: state.activeCaptureWorkers }; }), { ended: true, workers: 0 });
  await page.screenshot({ path: 'test-results/recording-quality-mobile.png' });
  const upload = page.waitForResponse(response => response.url().endsWith('/api/zap/recordings') && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Converter voz', exact: true }).click();
  const uploaded = await upload; assert.equal(uploaded.status(), 202, await uploaded.text());
  const draft = (await db.query('SELECT source_data,status FROM zap_recordings WHERE owner_id=$1', [owner])).rows[0];
  assert.equal(draft.status, 'pending'); assert.equal(Buffer.from(draft.source_data).subarray(0, 4).toString(), 'OggS');
  assert.equal(paidCalls, 0, 'local normalization, playback and upload make no paid calls');
  await page.getByRole('button', { name: 'Fechar', exact: true }).click();
  await page.getByRole('button', { name: 'Abrir menu', exact: true }).click();
  await page.getByRole('button', { name: 'Minhas vozes', exact: true }).click();
  await page.getByRole('button', { name: 'Clonar voz', exact: true }).first().click();
  await page.getByRole('tab', { name: 'Gravar agora', exact: true }).click();
  await page.getByRole('button', { name: 'Iniciar gravação', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.record-time')?.textContent === '0:01');
  await page.getByRole('button', { name: 'Parar gravação', exact: true }).click();
  await page.waitForFunction(() => !!document.querySelector('.sample-file-name')?.textContent?.endsWith('.wav'));
  assert.equal(await page.locator('.sample-item').count(), 1);
  await page.getByRole('button', { name: 'Fechar', exact: true }).click();

  const edgeCases = await page.evaluate(async () => {
    const moduleUrl = '/capture-quality.js';
    const { prepareRecording } = await import(moduleUrl) as { prepareRecording: (blob: Blob, options: { maxBytes: number; durationHint: number; signal?: AbortSignal }) => Promise<{ blob: Blob; duration: number; notice?: string; stats?: { gainDb: number } }> };
    const maxBytes = 20 * 1024 * 1024;
    const source = await (await fetch('/long.wav')).blob(), began = performance.now();
    const prepared = await prepareRecording(source, { maxBytes, durationHint: 299.8 });
    const header = new DataView(await prepared.blob.slice(0, 44).arrayBuffer());
    if (prepared.notice || prepared.blob.type !== 'audio/wav' || prepared.blob.size > maxBytes || header.getUint32(24, true) !== 32000 || Math.abs(prepared.duration - 299.8) > 0.01) throw new Error('Long recording failed');
    const invalid = new Blob(['invalid'], { type: 'audio/webm' });
    const fallback = await prepareRecording(invalid, { maxBytes, durationHint: 1 });
    if (!fallback.notice || await fallback.blob.text() !== 'invalid') throw new Error('Original audio was lost on failure');
    const controller = new AbortController(); controller.abort();
    let aborted = false; try { await prepareRecording(source, { maxBytes, durationHint: 299.8, signal: controller.signal }); } catch (error) { aborted = (error as Error).name === 'AbortError'; }
    if (!aborted) throw new Error('Cancellation failed');
    const elapsedMs = Math.round(performance.now() - began);
    const PreviousWorker = window.Worker;
    const state = window as unknown as { activeCaptureWorkers: number };
    try {
      window.Worker = class extends PreviousWorker { postMessage() { /* hold the job to test cancellation during processing */ } };
      const active = new AbortController();
      const running = prepareRecording(source, { maxBytes, durationHint: 299.8, signal: active.signal }).then(() => false, (error: Error) => error.name === 'AbortError');
      const deadline = performance.now() + 5000;
      while (!state.activeCaptureWorkers && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
      if (!state.activeCaptureWorkers) throw new Error('Worker did not start');
      active.abort();
      if (!await running || state.activeCaptureWorkers !== 0) throw new Error('Active worker was not terminated');
    } finally { window.Worker = PreviousWorker; }
    return { longBytes: prepared.blob.size, longDuration: prepared.duration, gainDb: prepared.stats?.gainDb, elapsedMs, fallbackPreserved: true, cancellation: true, activeWorkerCancellation: true };
  });
  assert.deepEqual(errors, []);
  assert.equal(paidCalls, 0);
  console.log(JSON.stringify({ passed: true, metrics, edgeCases }));
} finally {
  await browser.close(); await new Promise<void>(resolve => server.close(() => resolve())); await zap.stop(); await engine.close(); await rm(root, { recursive: true, force: true });
}
