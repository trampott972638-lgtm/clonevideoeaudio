import { chromium } from "playwright";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { testDb } from "./helpers.js";
import { createApp } from "../server/app.js";
import { passwordHash, newSession, cookieName, adminCookieName } from "../server/auth.js";
import { parseConfig } from "../server/config.js";
import { prepareStorage } from "../server/audio.js";
import { ElevenLabs, NATURAL_VOICE_SETTINGS } from "../server/elevenlabs.js";
import { Zap } from "../server/zap.js";
import { runJob } from "../server/worker.js";
import { OpenRouterTextAdjustment } from "../server/text-adjustment.js";

const root = await mkdtemp(path.join(tmpdir(), "vox-browser-"));
const { db, engine } = await testDb();
const c = parseConfig({
  NODE_ENV: "test",
  APP_ORIGIN: "http://127.0.0.1",
  DATABASE_URL: "test",
  DATA_DIR: root,
  ADMIN_PASSWORD_HASH: await passwordHash("senha-admin-browser"),
  ELEVENLABS_API_KEY: "test-key",
  OPENROUTER_API_KEY: "test-openrouter-key",
});
await prepareStorage(c);
const wav = path.join(root, "sample.wav"),
  mp3 = path.join(root, "sample.mp3");
await promisify(execFile)(c.FFMPEG_PATH, [
  "-v",
  "error",
  "-f",
  "lavfi",
  "-i",
  "sine=frequency=440:duration=2",
  "-y",
  wav,
]);
await promisify(execFile)(c.FFMPEG_PATH, ["-v", "error", "-i", wav, "-y", mp3]);
const audio = await readFile(mp3);
const cloneBatches: number[] = [];
let releaseClone!: () => void, releaseUpload!: () => void;
let releaseStalePoll = () => {};
const cloneGate = new Promise<void>((resolve) => {
  releaseClone = resolve;
});
const uploadGate = new Promise<void>((resolve) => {
  releaseUpload = resolve;
});
const spokenTexts: string[] = [];
const speechSettings: unknown[] = [];
const speechVersions: string[] = [];
const referenceCounts = new Map<string, number>();
const providerHistory: {
  history_item_id: string;
  voice_id: string;
  text: string;
  model_id: string;
  date_unix: number;
}[] = [];
let restoredSamples = 0,
  restoredOutputs = 0;
let aiCalls = 0;
const adjustment = new OpenRouterTextAdjustment(c, async (_url, init) => {
  aiCalls++;
  const request = JSON.parse(init!.body as string);
  const v4 = request.messages[0].content.includes("eleven_v4");
  return Response.json({
    choices: [
      {
        finish_reason: "stop",
        message: {
          content: JSON.stringify(
            v4
              ? {
                  text: "oi, como você tá? tudo bem?",
                  delivery: "calm_conversational",
                }
              : {
                  edits: [
                    { after: 1, punctuation: "," },
                    { after: 4, punctuation: "?" },
                    { after: 6, punctuation: "?" },
                  ],
                  ...(v4
                    ? {
                        pauses: [],
                        delivery: "calm_conversational",
                        audioPauses: [],
                      }
                    : {}),
                },
          ),
        },
      },
    ],
  });
});
const api = new ElevenLabs("test-key", async (_url, init) => {
  const url = new URL(String(_url));
  if (url.pathname === '/v2/voices') return Response.json({ voices: [], has_more: false });
  if (init?.method === "GET" && url.pathname.startsWith("/v1/voices/")) {
    const voiceId = url.pathname.split("/")[3];
    if (url.pathname.endsWith("/audio")) {
      restoredSamples++;
      return new Response(new Uint8Array(audio), {
        headers: { "content-type": "audio/mpeg" },
      });
    }
    return Response.json({
      voice_id: voiceId,
      samples: Array.from(
        { length: referenceCounts.get(voiceId) || 0 },
        (_, i) => ({
          sample_id: "reference-" + i,
          file_name: "reference-" + i + ".mp3",
        }),
      ),
    });
  }
  if (init?.method === "GET" && url.pathname === "/v1/history")
    return Response.json({
      history: providerHistory.filter(
        (item) => item.voice_id === url.searchParams.get("voice_id"),
      ),
      has_more: false,
    });
  if (init?.method === "GET" && url.pathname.startsWith("/v1/history/")) {
    restoredOutputs++;
    return new Response(new Uint8Array(audio), {
      headers: { "content-type": "audio/mpeg" },
    });
  }
  if (init?.body instanceof FormData) {
    cloneBatches.push(init.body.getAll("files").length);
    if (cloneBatches.length === 1) await cloneGate;
    const voiceId = "ui-" + randomUUID();
    referenceCounts.set(voiceId, init.body.getAll("files").length);
    return Response.json({
      voice_id: voiceId,
      requires_verification: false,
    });
  }
  if (typeof init?.body === "string") {
    const body = JSON.parse(init.body);
    const v4 = body.model_id === "eleven_v4";
    speechVersions.push(body.model_id);
    speechSettings.push(v4 ? body.settings : body.voice_settings);
    spokenTexts.push(v4 ? body.inputs[0].text : body.text);
    providerHistory.push({
      history_item_id: randomUUID(),
      voice_id: v4 ? body.inputs[0].voice_id : url.pathname.split("/")[3],
      text: spokenTexts.at(-1)!,
      model_id: body.model_id,
      date_unix: Math.floor(Date.now() / 1000),
    });
  }
  return init?.method === "DELETE"
    ? Response.json({ status: "ok" })
    : new Response(new Uint8Array(audio), {
        headers: { "content-type": "audio/mpeg" },
      });
});
const zap = new Zap(db, c, api);
const app = createApp(db, c, api, () => true, zap);
let holdFirstUpload = true;
const server = createServer((req, res) => {
  // Keep the real multipart request untouched. Delay only its response so the
  // browser can exercise real XHR byte progress before the modal closes.
  if (req.method === "POST" && req.url === "/api/voices" && holdFirstUpload) {
    holdFirstUpload = false;
    const end = res.end;
    res.end = ((...args: unknown[]) => {
      void uploadGate.then(() => Reflect.apply(end, res, args));
      return res;
    }) as typeof res.end;
  }
  app(req, res);
}).listen(0, "127.0.0.1");
await new Promise<void>((resolve) => server.once("listening", resolve));
const origin =
  "http://127.0.0.1:" + (server.address() as { port: number }).port;
c.APP_ORIGIN = origin;
const chrome =
  process.env.CHROME_PATH ||
  [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  ].find(existsSync);
const browser = await chromium.launch({
  headless: true,
  ...(chrome ? { executablePath: chrome } : {}),
  args: [
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    "--use-file-for-fake-audio-capture=" + wav,
  ],
});
try {
  await mkdir("test-results", { recursive: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1100 },
    permissions: ["microphone"],
  });
  const page = await context.newPage();
  const errors: string[] = [];
  let expectedListErrors = 0;
  let expectedPreviewErrors = false;
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (message) => {
    if (expectedPreviewErrors && message.type() === 'error' && message.text().includes('404 (Not Found)')) return;
    if (
      message.type() === "error" &&
      message.text().includes("503 (Service Unavailable)") &&
      expectedListErrors > 0
    ) {
      expectedListErrors--;
      return;
    }
    if (
      message.type() === "error" &&
      !message.text().includes("401 (Unauthorized)")
    )
      errors.push(message.text());
  });
  const adminDocument = await page.goto(origin + '/admin');
  assert.match(adminDocument!.headers()['cache-control'], /no-store/);
  assert.equal(await page.locator('html[translate="no"]').count(), 1);
  assert.equal((await page.request.get(origin + '/assets/nonexistent-old-deploy.js')).status(), 404);
  await page.getByLabel("Senha de acesso").fill("senha-admin-browser");
  await page.getByRole("button", { name: "Entrar", exact: true }).click();
  await page.getByRole("heading", { name: "Administrar acessos" }).waitFor();
  assert.equal(await page.getByLabel('Nome', { exact: true }).count(), 0);
  for (const [username, password] of [
    ['browser', 'senha-browser-123'],
    ['outro', 'outro-123'],
    ['excluir-teste', 'senha-temporaria'],
  ]) {
    await page.getByLabel("Usuário", { exact: true }).fill(username);
    await page.getByLabel("Senha", { exact: true }).fill(password);
    await page
      .getByRole("button", { name: "Criar acesso", exact: true })
      .click();
    await page.getByText("Acesso criado.", { exact: true }).waitFor();
  }
  assert.equal(await page.getByRole('button', { name: 'Bloquear', exact: true }).count(), 0);
  const temporaryCard = page.locator('.admin-user').filter({ hasText: 'excluir-teste' });
  await temporaryCard.getByRole('button', { name: 'Excluir', exact: true }).click();
  await page.getByRole('region', { name: 'Excluir usuário' }).getByRole('button', { name: 'Cancelar', exact: true }).click();
  assert.equal(await temporaryCard.count(), 1);
  await temporaryCard.getByRole('button', { name: 'Excluir', exact: true }).click();
  await page.getByRole('button', { name: 'Confirmar exclusão', exact: true }).click();
  await page.getByText('Acesso excluído.', { exact: true }).waitFor();
  assert.equal(await temporaryCard.count(), 0);
  const otherCard = page
    .locator(".admin-user")
    .filter({ hasText: "outro" });
  await otherCard.getByRole("button", { name: "Alterar senha" }).click();
  await page.getByLabel("Nova senha", { exact: true }).fill("outro-456");
  await page.getByRole("button", { name: "Salvar senha" }).click();
  await page
    .getByText("Senha alterada. As sessões desse acesso foram encerradas.", {
      exact: true,
    })
    .waitFor();
  await page.screenshot({
    path: "test-results/admin-desktop.png",
    fullPage: true,
  });
  await page.getByRole("button", { name: "Sair", exact: true }).click();
  await page
    .getByRole("heading", { name: "Administração", exact: true })
    .waitFor();
  await page.goto(origin);
  assert.equal(await page.locator('a[href="/admin"]').count(), 0);
  await page.getByLabel("Usuário", { exact: true }).fill("browser");
  await page.getByLabel("Senha de acesso").fill("senha-browser-123");
  await page.screenshot({
    path: "test-results/login-desktop.png",
    fullPage: true,
  });
  await page.getByRole("button", { name: "Entrar" }).click();
  await page.getByRole("heading", { name: "Minhas vozes" }).waitFor();
  assert.equal(await page.locator('a[href="/admin"]').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Visão geral', exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Zap', exact: true }).click();
  await page.getByRole('heading', { name: 'Zap', exact: true }).waitFor();
  await page.getByText('Conecte o WhatsApp para ver suas conversas.').waitFor();
  assert.equal(await page.locator('.zap-actions button').count(), 2);
  await page.getByRole('button', { name: 'Nova conversa', exact: true }).click();
  await page.getByLabel('Nome da pessoa').fill('Contato de teste');
  await page.getByLabel('Número do WhatsApp', { exact: true }).fill('5511999999999');
  await page.getByLabel('Mensagem', { exact: true }).fill('Olá!');
  assert.equal(await page.getByRole('button', { name: 'Enviar', exact: true }).isDisabled(), true);
  await page.getByRole('button', { name: 'Fechar', exact: true }).click();
  await page.getByRole('button', { name: 'Trocar voz', exact: true }).click();
  await page.getByRole('dialog', { name: 'Trocar voz' }).waitFor();
  await page.getByRole('button', { name: 'Fechar', exact: true }).click();
  let demoGenerationRequests = 0;
  await page.route('**/api/zap/voices', route => route.fulfill({ json: [
    { id: 'saved-a', name: 'Demonstração salva A', previewId: randomUUID() },
    { id: 'saved-b', name: 'Demonstração salva B', previewId: randomUUID() },
    { id: 'my-clone', name: 'Minha voz clonada', source: 'mine', previewId: randomUUID() },
  ] }));
  await page.route('**/api/zap/previews/prepare', route => route.fulfill({ json: [
    { id: 'saved-a', name: 'Demonstração salva A', previewId: randomUUID() },
    { id: 'saved-b', name: 'Demonstração salva B', previewId: randomUUID() },
    { id: 'my-clone', name: 'Minha voz clonada', source: 'mine', previewId: randomUUID() },
  ] }));
  await page.route('**/api/zap/preview', route => { demoGenerationRequests++; return route.fulfill({ status: 500, json: { error: 'Amostras salvas não devem gerar novamente.' } }); });
  await page.route('**/api/zap/previews/*/audio', route => route.fulfill({ body: audio, contentType: 'audio/mpeg' }));
  await page.getByRole('button', { name: 'Trocar voz', exact: true }).click();
  await page.getByRole('dialog', { name: 'Trocar voz' }).waitFor();
  assert.equal(await page.locator('.zap-voice audio').count(), 2);
  assert.equal(await page.locator('.zap-voice audio[preload="auto"]').count(), 2);
  assert.equal(await page.locator('.zap-voice audio[autoplay]').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Ouvir amostra', exact: true }).count(), 0);
  await page.locator('.zap-sample-play').first().click();
  assert.equal(await page.locator('.zap-voice audio').first().evaluate(el => (el as HTMLAudioElement).paused), false);
  await page.screenshot({ path: 'test-results/zap-premade-voices.png' });
  await page.locator('.zap-voice audio').last().evaluate(el => (el as HTMLAudioElement).play());
  assert.equal(await page.locator('.zap-voice audio').first().evaluate(el => (el as HTMLAudioElement).paused), true);
  await page.getByRole('button', { name: 'Fechar', exact: true }).click();
  await page.getByRole('button', { name: 'Trocar voz', exact: true }).click();
  await page.getByRole('dialog', { name: 'Trocar voz' }).waitFor();
  assert.equal(await page.locator('.zap-voice audio[autoplay]').count(), 0);
  await page.unroute('**/api/zap/previews/*/audio');
  expectedPreviewErrors = true;
  const missingDemoMessage = 'Esta demonstração está registrada, mas o arquivo não foi encontrado no armazenamento. Nenhum áudio novo foi gerado.';
  await page.route('**/api/zap/previews/*/audio', route => route.fulfill({ status: 404, json: { error: missingDemoMessage } }));
  await page.locator('.zap-voice audio').first().evaluate(el => { const player = el as HTMLAudioElement; player.load(); return player.play().catch(() => {}); });
  await page.getByRole('alert').filter({ hasText: missingDemoMessage }).waitFor();
  expectedPreviewErrors = false;
  assert.equal(demoGenerationRequests, 0);
  await page.getByRole('button', { name: 'Fechar', exact: true }).click();
  await page.unroute('**/api/zap/previews/*/audio');
  await page.route('**/api/zap/previews/*/audio', route => route.fulfill({ body: audio, contentType: 'audio/mpeg' }));
  await page.getByRole('button', { name: 'Trocar voz', exact: true }).click();
  await page.getByRole('tab', { name: /Minhas vozes/ }).click();
  assert.equal(await page.locator('.zap-voice').count(), 1);
  await page.getByLabel('Buscar voz').fill('inexistente');
  assert.equal(await page.locator('.zap-voice').count(), 0);
  await page.getByLabel('Buscar voz').fill('MINHA');
  await page.getByRole('radio', { name: 'Minha voz clonada' }).check();
  assert.equal(await page.locator('.zap-voice.is-selected').count(), 1);
  assert.equal(await page.getByRole('button', { name: 'Salvar voz', exact: true }).isEnabled(), true);
  await page.getByLabel('Buscar voz').fill('');
  await page.locator('.zap-sample-play').click();
  await page.locator('.zap-voice audio').evaluate(el => (el as HTMLAudioElement).pause());
  await page.screenshot({ path: 'test-results/zap-voice-picker-desktop.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: 'test-results/zap-voice-picker-mobile.png' });
  assert.equal(await page.locator('.zap-voice-modal').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  assert.equal(await page.getByRole('button', { name: 'Salvar voz', exact: true }).evaluate(el => { const rect = el.getBoundingClientRect(); return rect.bottom <= innerHeight && rect.top >= 0; }), true);
  await page.setViewportSize({ width: 1440, height: 1000 });
  let savedVoice = '';
  await page.route('**/api/zap/voice', async route => { savedVoice = route.request().postDataJSON().voiceId; await route.fulfill({ json: { ok: true } }); });
  await page.route('**/api/zap/state', async route => { const response = await route.fetch(); const body = await response.json(); await route.fulfill({ response, json: { ...body, voiceId: savedVoice || body.voiceId } }); });
  await page.getByRole('button', { name: 'Salvar voz', exact: true }).click();
  await page.getByRole('dialog', { name: 'Trocar voz' }).waitFor({ state: 'hidden' });
  assert.equal(savedVoice, 'my-clone');
  await page.getByRole('button', { name: 'Trocar voz', exact: true }).click();
  assert.equal(await page.getByRole('tab', { name: /Minhas vozes/ }).getAttribute('aria-selected'), 'true');
  assert.equal(await page.getByRole('radio', { name: 'Minha voz clonada' }).isChecked(), true);
  assert.equal(demoGenerationRequests, 0);
  await page.getByRole('button', { name: 'Fechar', exact: true }).click();
  await page.unroute('**/api/zap/voice');
  await page.unroute('**/api/zap/state');
  await page.unroute('**/api/zap/voices');
  await page.unroute('**/api/zap/previews/prepare');
  await page.unroute('**/api/zap/preview');
  await page.unroute('**/api/zap/previews/*/audio');
  await page.getByRole('button', { name: 'Conectar WhatsApp', exact: true }).click();
  await page.getByLabel('Número do WhatsApp', { exact: true }).waitFor();
  // A poll started before pair generation must not erase the newly returned code.
  let releaseZapPoll!: () => void, zapPollStarted!: () => void;
  const zapPollGate = new Promise<void>(resolve => { releaseZapPoll = resolve; });
  const zapPollReady = new Promise<void>(resolve => { zapPollStarted = resolve; });
  let holdZapPoll = true, pairingExpired = false;
  await page.route('**/api/zap/state', async route => {
    const response = await route.fetch();
    const body = await response.json();
    if (holdZapPoll) {
      holdZapPoll = false; zapPollStarted(); await zapPollGate;
    } else body.connection = pairingExpired
      ? { status: 'disconnected', code: null, error: 'O pareamento expirou. Gere um novo código.' }
      : { status: 'pairing', code: 'TEST1234', error: null };
    await route.fulfill({ response, json: body });
  });
  await page.route('**/api/zap/pair', route => route.fulfill({ json: { status: 'pairing', code: 'TEST1234' } }));
  await zapPollReady;
  await page.getByLabel('Número do WhatsApp', { exact: true }).fill('5511999999999');
  await page.getByRole('button', { name: 'Gerar código', exact: true }).click();
  await page.getByText('TEST1234', { exact: true }).waitFor();
  await page.mouse.click(5, 5);
  assert.equal(await page.getByRole('dialog', { name: 'WhatsApp', exact: true }).isVisible(), true);
  const oldZapResponse = page.waitForResponse(r => r.url().endsWith('/api/zap/state'));
  releaseZapPoll();
  await (await oldZapResponse).finished();
  await page.waitForFunction(() => document.querySelector('.zap-code')?.textContent === 'TEST1234');
  assert.equal(await page.getByRole('dialog', { name: 'WhatsApp', exact: true }).isVisible(), true);
  pairingExpired = true;
  await page.getByText('O pareamento expirou. Gere um novo código.', { exact: true }).waitFor();
  assert.equal(await page.locator('.zap-code').count(), 0);
  assert.equal(await page.getByRole('dialog', { name: 'WhatsApp', exact: true }).isVisible(), true);
  assert.equal(await page.getByLabel('Número do WhatsApp', { exact: true }).inputValue(), '5511999999999');
  await page.unroute('**/api/zap/state');
  await page.unroute('**/api/zap/pair');
  await page.getByRole('button', { name: 'Fechar', exact: true }).click();
  await page.screenshot({ path: 'test-results/zap-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => document.querySelector('.sidebar')!.getBoundingClientRect().right <= 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
  await page.screenshot({ path: 'test-results/zap-mobile.png', fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  const chatOwner = (await db.query("SELECT id FROM users WHERE username='browser'")).rows[0].id;
  zap.connections.status = async () => ({ status: 'connected', code: null });
  zap.connections.requestHistory = async () => 'mock-history-request';
  zap.connections.ready = async () => {};
  zap.connections.downloadAudio = async () => audio;
  const chatSends: string[] = [];
  zap.connections.sendText = async (_owner, _recipient, text, id) => { chatSends.push(text); return id!; };
  const chatJid = '5511977776666@s.whatsapp.net', chatTime = Math.floor(Date.now() / 1000) - 300;
  await zap.connections.onMessages!(chatOwner, [
    // Unread examples must arrive after the phone's replies. Earlier incoming
    // messages are already acknowledged by the existing reply/read-state logic.
    { key: { id: 'chat-initial', remoteJid: chatJid }, pushName: 'Ana Silva', messageTimestamp: chatTime + 60, message: { conversation: 'Bom dia! Gostaria de saber mais sobre o atendimento.' } },
    { key: { id: 'chat-out', remoteJid: chatJid, fromMe: true }, messageTimestamp: chatTime + 20, message: { conversation: 'Bom dia, Ana! Claro, como posso ajudar?' } },
    { key: { id: 'chat-audio', remoteJid: chatJid }, messageTimestamp: chatTime + 65, message: { audioMessage: { mimetype: 'audio/mpeg' } } },
    { key: { id: 'chat-audio-out', remoteJid: chatJid, fromMe: true }, messageTimestamp: chatTime + 50, message: { audioMessage: { mimetype: 'audio/mpeg' } } },
  ]);
  await page.getByLabel('2 mensagens não visualizadas', { exact: true }).waitFor();
  const firstViewed = page.waitForResponse(response => response.url().includes('/read') && response.request().method() === 'POST');
  await page.locator('.zap-contact').filter({ hasText: 'Ana Silva' }).click();
  await page.getByRole('dialog', { name: 'Ana Silva', exact: true }).waitFor();
  assert.equal((await firstViewed).status(), 200);
  await page.getByText('Bom dia! Gostaria de saber mais sobre o atendimento.', { exact: true }).waitFor();
  assert.equal(await page.locator('.zap-chat-bubble.is-incoming').count(), 2);
  assert.equal(await page.locator('.zap-chat-bubble.is-outgoing').count(), 2);
  const leftBubble = await page.locator('.zap-chat-bubble.is-incoming').first().boundingBox();
  const rightBubble = await page.locator('.zap-chat-bubble.is-outgoing').first().boundingBox();
  assert.ok(leftBubble && rightBubble && leftBubble.x < rightBubble.x);
  await page.getByRole('button', { name: 'Reproduzir áudio recebido', exact: true }).click();
  assert.equal(await page.getByLabel('Áudio recebido', { exact: true }).evaluate(el => (el as HTMLAudioElement).paused), false);
  await page.getByRole('button', { name: 'Reproduzir áudio enviado', exact: true }).click();
  // Audio play() resolves asynchronously; wait for its play handler to run.
  await page.getByRole('button', { name: 'Pausar áudio enviado', exact: true }).waitFor();
  assert.equal(await page.getByLabel('Áudio recebido', { exact: true }).evaluate(el => (el as HTMLAudioElement).paused), true);
  await page.getByLabel('Enviar como texto').check();
  await page.getByLabel('Mensagem', { exact: true }).fill('Quero enviar esta resposta em texto.');
  const textQueued = page.waitForResponse(response => response.url().endsWith('/api/zap/messages') && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Enviar', exact: true }).click();
  assert.equal((await textQueued).status(), 202);
  await page.getByText('Quero enviar esta resposta em texto.', { exact: true }).waitFor();
  await zap.processNext();
  assert.deepEqual(chatSends, ['Quero enviar esta resposta em texto.']);
  await zap.connections.onMessages!(chatOwner, [{ key: { id: 'chat-live', remoteJid: chatJid }, messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: 'Perfeito, obrigada pela ajuda!' } }]);
  await page.getByText('Perfeito, obrigada pela ajuda!', { exact: true }).waitFor();
  await page.screenshot({ path: 'test-results/zap-conversation-desktop.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: 'test-results/zap-conversation-mobile.png' });
  assert.equal(await page.locator('.zap-chat-modal').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  assert.equal(await page.locator('.zap-chat-modal').evaluate(el => Math.round(el.getBoundingClientRect().width)), 390);
  await page.setViewportSize({ width: 390, height: 420 });
  await page.getByLabel('Mensagem', { exact: true }).fill('Resposta com teclado aberto');
  assert.equal(await page.getByRole('button', { name: 'Enviar', exact: true }).evaluate(el => { const rect = el.getBoundingClientRect(); return rect.bottom <= innerHeight && rect.top >= 0; }), true);
  await page.screenshot({ path: 'test-results/zap-conversation-keyboard.png' });
  await page.getByRole('button', { name: 'Fechar', exact: true }).click();
  const chatContactId = (await db.query('SELECT id FROM zap_contacts WHERE owner_id=$1 AND phone=$2', [chatOwner, '5511977776666'])).rows[0].id;
  await db.query("INSERT INTO zap_messages(id,owner_id,contact_id,text,status,direction,kind,created_at) SELECT gen_random_uuid(),$1,$2,'Mensagem anterior '||g,'sent','incoming','text',now()-interval '1 day'+g*interval '1 second' FROM generate_series(1,105) g", [chatOwner, chatContactId]);
  await page.locator('.zap-contact').filter({ hasText: 'Ana Silva' }).click();
  await page.getByRole('button', { name: 'Carregar mensagens anteriores', exact: true }).waitFor();
  await page.locator('.zap-chat-messages').evaluate(el => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });
  const previousAnchor = await page.locator('.zap-chat-bubble').first().getAttribute('data-message-id');
  const previousBounds = await page.locator(`[data-message-id="${previousAnchor}"]`).boundingBox();
  await page.getByRole('button', { name: 'Carregar mensagens anteriores', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.zap-chat-bubble').length === 111);
  const preservedBounds = await page.locator(`[data-message-id="${previousAnchor}"]`).boundingBox();
  assert.ok(previousBounds && preservedBounds && Math.abs(previousBounds.y - preservedBounds.y) < 3, 'loading older messages preserves the visible scroll anchor');
  assert.equal(await page.getByLabel('Enviar como texto').isChecked(), false, 'a new conversation opens in the existing default audio mode');
  const unreadyAudio = randomUUID();
  await db.query("INSERT INTO zap_messages(id,owner_id,contact_id,text,status,direction,kind,media_message,error) VALUES($1,$2,$3,'','sent','incoming','audio',$4,$5)", [unreadyAudio, chatOwner, chatContactId, JSON.stringify({ key: { remoteJid: chatJid, id: 'pending-audio' }, message: { audioMessage: {} } }), 'Áudio temporariamente indisponível.']);
  let failedAudioRequests = 0;
  await page.route(`**/api/zap/messages/${unreadyAudio}/audio*`, async route => {
    if (new URL(route.request().url()).searchParams.get('check') === '1') return route.continue();
    failedAudioRequests++; return route.fulfill({ status: 404, json: { error: 'Missing media' } });
  });
  const unavailableBubble = page.locator(`[data-message-id="${unreadyAudio}"]`);
  await unavailableBubble.waitFor();
  assert.equal(await unavailableBubble.locator('audio').getAttribute('preload'), 'none');
  assert.equal(failedAudioRequests, 0, 'opening the chat must not bypass the media preparation queue');
  expectedPreviewErrors = true;
  await unavailableBubble.getByRole('button', { name: 'Reproduzir áudio recebido', exact: true }).click();
  await unavailableBubble.getByRole('alert').waitFor();
  assert.equal(failedAudioRequests, 1, 'an error diagnostic must not retry the media transfer');
  await unavailableBubble.getByRole('button', { name: 'Tentar novamente', exact: true }).click();
  await unavailableBubble.getByRole('alert').waitFor();
  assert.equal(failedAudioRequests, 2, 'an explicit retry performs exactly one new transfer');
  expectedPreviewErrors = false;
  await db.query("INSERT INTO zap_messages(id,owner_id,contact_id,text,status,direction,kind,created_at) SELECT gen_random_uuid(),$1,$2,'Mensagem em lote '||g,'sent','incoming','text',now()+g*interval '0.01 second' FROM generate_series(1,110) g", [chatOwner, chatContactId]);
  await page.waitForFunction(() => document.querySelectorAll('.zap-chat-bubble').length === 222);
  assert.equal(await page.getByText('Mensagem em lote 1', { exact: true }).count(), 1);
  assert.equal(await page.getByText('Mensagem em lote 110', { exact: true }).count(), 1);

  await page.getByRole('button', { name: 'Fechar', exact: true }).click();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: 'test-results/zap-contact-delete-desktop.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: 'test-results/zap-contact-delete-mobile.png' });
  assert.equal(await page.locator('.zap-contact-delete').evaluate(el => el.getBoundingClientRect().width <= 36), true);
  await page.getByRole('button', { name: 'Excluir contato Ana Silva', exact: true }).click();
  const deletionDialog = page.getByRole('dialog', { name: 'Excluir contato', exact: true });
  await deletionDialog.waitFor();
  assert.equal(await page.getByRole('dialog', { name: 'Ana Silva', exact: true }).count(), 0, 'the trash button must not open the conversation');
  await deletionDialog.getByRole('button', { name: 'Cancelar', exact: true }).click();
  assert.equal(await page.locator('.zap-contact').filter({ hasText: 'Ana Silva' }).count(), 1);
  // A stale list response must not put a deleted contact back on the screen.
  let releaseContactPoll!: () => void, markContactPoll!: () => void, holdContactPoll = true;
  const contactPollGate = new Promise<void>(resolve => { releaseContactPoll = resolve; });
  const contactPollReady = new Promise<void>(resolve => { markContactPoll = resolve; });
  await page.route('**/api/zap/state', async route => {
    if (!holdContactPoll) return route.continue();
    holdContactPoll = false; const response = await route.fetch(); markContactPoll(); await contactPollGate; await route.fulfill({ response });
  });
  await contactPollReady;
  try {
    await page.getByRole('button', { name: 'Excluir contato Ana Silva', exact: true }).click();
    const deletedContact = page.waitForResponse(response => response.url().endsWith(`/api/zap/contacts/${chatContactId}`) && response.request().method() === 'DELETE');
    await deletionDialog.getByRole('button', { name: 'Excluir contato', exact: true }).click();
    assert.equal((await deletedContact).status(), 204);
    await deletionDialog.waitFor({ state: 'hidden' });
    const staleContactPoll = page.waitForResponse(response => response.url().endsWith('/api/zap/state'));
    releaseContactPoll(); await (await staleContactPoll).finished();
    assert.equal(await page.locator('.zap-contact').filter({ hasText: 'Ana Silva' }).count(), 0);
    assert.equal((await db.query('SELECT id FROM zap_messages WHERE contact_id=$1', [chatContactId])).rows.length, 0);
  } finally { releaseContactPoll(); await page.unroute('**/api/zap/state'); }
  await page.setViewportSize({ width: 1440, height: 1000 });
  const unreadTime = Math.floor(Date.now() / 1000), liaJid = '5511966665555@s.whatsapp.net', ninaJid = '5511955554444@s.whatsapp.net';
  await zap.connections.onMessages!(chatOwner, [
    { key: { id: 'lia-1', remoteJid: liaJid }, pushName: 'Lia', messageTimestamp: unreadTime, message: { conversation: 'Mensagem da Lia' } },
    { key: { id: 'nina-1', remoteJid: ninaJid }, pushName: 'Nina', messageTimestamp: unreadTime, message: { conversation: 'Mensagem da Nina' } },
  ]);
  await page.waitForFunction(() => document.querySelector('.zap-contact-details strong')?.textContent === 'Nina');
  assert.equal(await page.locator('.zap-contact-row').filter({ hasText: 'Nina' }).getByLabel('1 mensagem não visualizada', { exact: true }).count(), 1);
  await zap.connections.onMessages!(chatOwner, [
    { key: { id: 'lia-1', remoteJid: liaJid }, pushName: 'Lia', messageTimestamp: unreadTime, message: { conversation: 'Mensagem da Lia' } },
    { key: { id: 'lia-2', remoteJid: liaJid }, messageTimestamp: unreadTime, message: { audioMessage: { mimetype: 'audio/mpeg' } } },
    { key: { id: 'lia-3', remoteJid: liaJid }, messageTimestamp: unreadTime, message: { conversation: 'Outra mensagem da Lia' } },
  ]);
  await page.getByLabel('3 mensagens não visualizadas', { exact: true }).waitFor();
  assert.equal(await page.locator('.zap-contact-details strong').first().innerText(), 'Lia');
  await page.screenshot({ path: 'test-results/zap-unread-desktop.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => document.querySelector('.sidebar')!.getBoundingClientRect().right <= 0);
  await page.screenshot({ path: 'test-results/zap-unread-mobile.png' });
  const liaViewed = page.waitForResponse(response => response.url().endsWith('/read') && response.request().method() === 'POST');
  await page.locator('.zap-contact').filter({ hasText: 'Lia' }).click();
  assert.equal((await liaViewed).status(), 200);
  const unreadState = async () => (await (await page.request.get(origin + '/api/zap/state')).json()).contacts as { id: string; name: string; unread_count: number }[];
  let inbox = await unreadState();
  assert.equal(inbox.find(c => c.name === 'Lia')!.unread_count, 0);
  assert.equal(inbox.find(c => c.name === 'Nina')!.unread_count, 1);
  const newVisibleRead = page.waitForResponse(response => response.url().endsWith('/read') && response.request().method() === 'POST');
  await zap.connections.onMessages!(chatOwner, [{ key: { id: 'lia-visible', remoteJid: liaJid }, message: { conversation: 'Chegou com a conversa aberta' } }]);
  await page.getByText('Chegou com a conversa aberta', { exact: true }).waitFor();
  assert.equal((await newVisibleRead).status(), 200);
  assert.equal((await unreadState()).find(c => c.name === 'Lia')!.unread_count, 0);
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); });
  await zap.connections.onMessages!(chatOwner, [{ key: { id: 'lia-hidden', remoteJid: liaJid }, message: { conversation: 'Mensagem com a aba em segundo plano' } }]);
  await page.getByText('Mensagem com a aba em segundo plano', { exact: true }).waitFor();
  assert.equal((await unreadState()).find(c => c.name === 'Lia')!.unread_count, 1, 'a hidden tab must not acknowledge incoming messages');
  const visibleAgain = page.waitForResponse(response => response.url().endsWith('/read') && response.request().method() === 'POST');
  await page.evaluate(() => { Reflect.deleteProperty(document, 'visibilityState'); document.dispatchEvent(new Event('visibilitychange')); });
  assert.equal((await visibleAgain).status(), 200);
  assert.equal((await unreadState()).find(c => c.name === 'Lia')!.unread_count, 0);
  await page.getByRole('button', { name: 'Fechar', exact: true }).click();
  // Use the real browser recorder, upload, queue and cached preview. Only the
  // provider and WhatsApp transports are replaced; no paid/real sends occur.
  const previousVoices = zap.voices.bind(zap), previousConversion = api.convertVoice.bind(api);
  let recordedConversions = 0, recordedSends = 0;
  const ttsBeforeRecording = spokenTexts.length, aiBeforeRecording = aiCalls;
  zap.voices = async () => [{ id: 'ui-recorded-voice', name: 'Minha voz escolhida', source: 'mine' as const, previewStatus: 'ready' }];
  api.convertVoice = async (voice, _input, output) => { assert.equal(voice, 'ui-recorded-voice'); recordedConversions++; await (await import('node:fs/promises')).writeFile(output, audio); };
  zap.connections.send = async (_owner, _recipient, file, id) => { assert.equal((await readFile(file)).subarray(0, 4).toString(), 'OggS'); recordedSends++; return id!; };
  await db.query('INSERT INTO zap_preferences(owner_id,voice_id) VALUES($1,$2) ON CONFLICT(owner_id) DO UPDATE SET voice_id=EXCLUDED.voice_id', [chatOwner, 'ui-recorded-voice']);
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('.zap-contact').filter({ hasText: 'Lia' }).click();
    const mic = page.getByRole('button', { name: 'Gravar áudio', exact: true });
    await mic.waitFor();
    await page.waitForFunction(() => !(document.querySelector('.zap-chat-record-trigger') as HTMLButtonElement)?.disabled);
    await mic.click();
    await page.getByText('Microfone ativo', { exact: true }).waitFor();
    await page.waitForFunction(() => document.querySelector('.zap-record-heading > span')?.textContent?.startsWith('0:01'));
    assert.equal(recordedConversions, 0, 'recording must not convert automatically');
    await page.screenshot({ path: 'test-results/zap-recording-mobile.png' });
    await page.getByRole('button', { name: 'Pronto', exact: true }).click();
    await page.getByLabel('Ouvir gravação original', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Fechar', exact: true }).isEnabled(), true, 'stopping releases the recording lock');
    assert.equal(recordedConversions, 0);
    const recordedUpload = page.waitForResponse(response => response.url().endsWith('/api/zap/recordings') && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Converter voz', exact: true }).click();
    assert.equal((await recordedUpload).status(), 202);
    await page.getByText('Preparando prévia', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Fechar', exact: true }).click();
    await page.locator('.zap-contact').filter({ hasText: 'Lia' }).click();
    await page.getByText('Preparando prévia', { exact: true }).waitFor();
    await zap.processNext();
    const convertedPlayer = page.getByLabel('Ouvir áudio convertido', { exact: true });
    await convertedPlayer.waitFor();
    assert.equal(recordedConversions, 1);
    await convertedPlayer.evaluate(el => (el as HTMLAudioElement).play());
    assert.equal(await convertedPlayer.evaluate(el => (el as HTMLAudioElement).paused), false);
    assert.equal(await page.locator('.zap-chat-modal').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    assert.equal(await page.getByRole('button', { name: 'Enviar áudio', exact: true }).evaluate(el => el.getBoundingClientRect().bottom <= innerHeight), true);
    await page.screenshot({ path: 'test-results/zap-recording-preview-mobile.png' });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.screenshot({ path: 'test-results/zap-recording-preview-desktop.png' });
    const recordedSend = page.waitForResponse(response => response.url().endsWith('/api/zap/messages') && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Enviar áudio', exact: true }).click();
    const sentRecording = await recordedSend;
    assert.equal(sentRecording.status(), 202);
    assert.ok(sentRecording.request().postDataJSON().recordingId);
    assert.equal(sentRecording.request().postDataJSON().text, '');
    await page.getByLabel('Mensagem', { exact: true }).waitFor();
    await zap.processNext();
    assert.equal(recordedConversions, 1); assert.equal(recordedSends, 1);
    assert.equal(spokenTexts.length, ttsBeforeRecording); assert.equal(aiCalls, aiBeforeRecording);
    await page.getByRole('button', { name: 'Fechar', exact: true }).click();
  } finally {
    zap.voices = previousVoices; api.convertVoice = previousConversion;
    await db.query('UPDATE zap_preferences SET voice_id=NULL WHERE owner_id=$1', [chatOwner]);
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('button', { name: 'Clonar Voz', exact: true }).click();
  await page.screenshot({
    path: "test-results/voices-empty.png",
    fullPage: true,
  });
  await page
    .getByRole("button", { name: "Clonar", exact: true })
    .first()
    .click();
  await page.getByLabel("Nome da voz").fill("Minha voz principal");
  await page.locator("input[type=file]").setInputFiles(wav);
  await page.locator("input[type=file]").setInputFiles({
    name: "segunda-referencia.wav",
    mimeType: "audio/wav",
    buffer: await readFile(wav),
  });
  assert.equal(await page.locator(".sample-item").count(), 2);
  assert.equal(await page.getByLabel("Usar IA para ajustar texto").count(), 0);
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll(".sample-item .player-time")).filter(
        (e) => e.textContent === "0:02",
      ).length === 2,
  );
  await page.screenshot({
    path: "test-results/multiple-uploads.png",
    fullPage: true,
  });
  {
    const response = page.waitForResponse(
      (r) => r.url().endsWith("/api/voices") && r.request().method() === "POST",
    );
    await page
      .getByRole("dialog", { name: "Clonar voz" })
      .getByRole("button", { name: "Clonar voz", exact: true })
      .click();
    const progress = page.getByRole("progressbar", {
      name: "Envio das amostras",
    });
    await progress.waitFor();
    assert.equal(await progress.getAttribute("max"), "100");
    await page.screenshot({
      path: "test-results/clone-upload-progress.png",
      fullPage: true,
    });
    releaseUpload();
    assert.equal((await response).status(), 202);
  }
  await page.getByRole("heading", { name: "Minhas vozes", level: 1 }).waitFor();
  const next = async () => {
    const { rows } = await db.query(
      "UPDATE jobs SET status='processing' WHERE id=(SELECT id FROM jobs WHERE status='pending' ORDER BY created_at LIMIT 1) RETURNING *",
    );
    assert.equal(rows.length, 1);
    await runJob(db, c, api, rows[0], adjustment);
  };
  const cloning = next();
  await page
    .getByText("Clonando com 2 áudios", { exact: true })
    .waitFor({ timeout: 10000 })
    .catch(async (error) => {
      console.log(
        JSON.stringify({
          jobs: (await db.query("SELECT status,error,payload FROM jobs")).rows,
          errors,
        }),
      );
      await page.screenshot({
        path: "test-results/clone-progress-failure.png",
        fullPage: true,
      });
      throw error;
    });
  await page.screenshot({
    path: "test-results/clone-provider-progress.png",
    fullPage: true,
  });
  releaseClone();
  await cloning;
  assert.equal(cloneBatches[0], 2);
  const secondContext = await browser.newContext();
  try {
    const otherPage = await secondContext.newPage();
    await otherPage.goto(origin);
    await otherPage.getByLabel("Usuário", { exact: true }).fill("outro");
    await otherPage.getByLabel("Senha de acesso").fill("outro-456");
    await otherPage
      .getByRole("button", { name: "Entrar", exact: true })
      .click();
    await otherPage
      .getByRole("heading", { name: "Minhas vozes", exact: true })
      .waitFor();
    assert.equal(await otherPage.locator(".voice-card").count(), 0);
    assert.deepEqual(
      await (await otherPage.request.get(origin + "/api/voices")).json(),
      [],
    );
    assert.deepEqual(
      await (await otherPage.request.get(origin + "/api/jobs")).json(),
      [],
    );
    const privateVoice = (
      await db.query("SELECT id FROM voices WHERE name='Minha voz principal'")
    ).rows[0];
    assert.equal(
      (
        await otherPage.request.get(
          origin + `/api/voices/${privateVoice.id}/sample`,
        )
      ).status(),
      404,
    );
    assert.equal(
      (await otherPage.request.get(origin + "/api/admin/users")).status(),
      403,
    );
  } finally {
    await secondContext.close();
  }
  assert.equal(aiCalls, 0);
  await page.getByRole("button", { name: "Usar esta voz" }).waitFor();
  await page.waitForFunction(
    () =>
      !(
        Array.from(document.querySelectorAll("button")).find((b) =>
          b.textContent?.includes("Usar esta voz"),
        ) as HTMLButtonElement
      )?.disabled,
  );
  await page.waitForFunction(
    () => document.querySelectorAll(".saved-sample").length === 2,
  );
  // Reproduce a deployment that lost local sample files. Playback must repair
  // both references without re-cloning or changing the current player URLs.
  const missingReferences = (
    await db.query(
      "SELECT s.file_path FROM voice_samples s JOIN voices v ON v.id=s.voice_id WHERE v.name='Minha voz principal'",
    )
  ).rows;
  for (const reference of missingReferences)
    await rm(path.join(root, reference.file_path));
  await page
    .getByRole("button", { name: "Reproduzir áudio 2", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Pausar áudio 2", exact: true })
    .waitFor();
  await page.waitForFunction(() =>
    Array.from(
      document.querySelectorAll<HTMLAudioElement>(".saved-sample audio"),
    ).some((audio) => audio.currentTime > 0),
  );
  await page
    .getByRole("button", { name: "Reproduzir áudio 1", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Reproduzir áudio 2", exact: true })
    .waitFor();
  assert.equal(restoredSamples, 2);
  assert.equal(cloneBatches.length, 1);
  assert.equal(await page.locator(".voice-card .inline-error").count(), 0);
  await page.screenshot({
    path: "test-results/voices-desktop.png",
    fullPage: true,
  });
  await page.getByRole("button", { name: "Usar esta voz" }).click();
  const option = page.getByLabel("Usar IA para ajustar texto");
  assert.equal(
    await page.getByLabel("Versão da voz", { exact: true }).inputValue(),
    "v2",
  );
  assert.equal(await option.isChecked(), false);
  await option.check();
  await page
    .getByLabel("Texto para gerar áudio")
    .fill("oi como você tá tudo bem");
  let generationSubmissions = 0;
  let failAcceptedRefresh = false;
  await page.route("**/api/generations", async (route) => {
    generationSubmissions++;
    const response = await route.fetch();
    failAcceptedRefresh = true;
    await route.fulfill({ response });
  });
  await page.route("**/api/jobs", async (route) => {
    if (failAcceptedRefresh) {
      failAcceptedRefresh = false;
      expectedListErrors++;
      await route.fulfill({
        status: 503,
        json: { error: "Falha temporária da lista" },
      });
    } else await route.continue();
  });
  await page
    .getByRole("button", { name: "Gerar áudio", exact: true })
    .last()
    .click();
  await page
    .getByText(
      "Áudio enviado. Aguarde a atualização da lista; não é preciso gerar novamente.",
    )
    .waitFor();
  assert.equal(generationSubmissions, 1);
  assert.equal(failAcceptedRefresh, false);
  await page.unroute("**/api/generations");
  await page.unroute("**/api/jobs");
  await next();
  assert.equal(aiCalls, 1);
  assert.equal(spokenTexts.at(-1), "oi, como você tá? tudo bem?");
  assert.deepEqual(speechSettings.at(-1), NATURAL_VOICE_SETTINGS);
  assert.equal(speechVersions.at(-1), "eleven_multilingual_v2");
  await page
    .getByRole("link", { name: "Baixar áudio OGG" })
    .waitFor({ timeout: 12000 });
  const lostOutput = (
    await db.query(
      "SELECT output_path FROM jobs WHERE kind='generate' AND status='completed' ORDER BY created_at DESC LIMIT 1",
    )
  ).rows[0];
  await rm(path.join(root, lostOutput.output_path));
  const download = page.waitForEvent("download");
  await page.getByRole("link", { name: "Baixar áudio OGG" }).click();
  const downloaded = await download;
  assert.ok(downloaded.suggestedFilename().endsWith(".ogg"));
  const downloadedBytes = await readFile((await downloaded.path())!);
  assert.equal(downloadedBytes.subarray(0, 4).toString(), "OggS");
  assert.ok(downloadedBytes.includes(Buffer.from("OpusHead")));
  assert.equal(restoredOutputs, 1);
  assert.equal(spokenTexts.length, 1);
  assert.equal(aiCalls, 1);
  assert.match(await page.locator(".job-row .player-time").innerText(), /0:02/);
  await page.getByRole("button", { name: "Reproduzir áudio" }).last().click();
  await page.getByRole("button", { name: "Pausar áudio" }).waitFor();
  await page.screenshot({
    path: "test-results/generate-desktop.png",
    fullPage: true,
  });
  await page.getByRole("button", { name: "Clonar Voz", exact: true }).click();
  await page.screenshot({
    path: "test-results/voices-after-generation.png",
    fullPage: true,
  });
  await page
    .getByRole("button", { name: "Clonar", exact: true })
    .first()
    .click();
  await page.getByRole("tab", { name: "Gravar agora" }).click();
  await page.getByLabel("Nome da voz").fill("Gravação do navegador");
  assert.equal(await page.getByLabel("Usar IA para ajustar texto").count(), 0);
  await page.getByRole("button", { name: "Iniciar gravação" }).click();
  await page.getByText("Ouvindo a sua voz…").waitFor();
  await page.waitForFunction(
    () => document.querySelector(".record-time")?.textContent === "0:02",
  );
  await page.getByRole("button", { name: "Parar gravação" }).click();
  await page.locator(".sample-item").waitFor();
  assert.match(
    await page.locator(".sample-item .player-time").innerText(),
    /^0:02$/,
  );
  await page.screenshot({
    path: "test-results/recording-desktop.png",
    fullPage: true,
  });
  {
    const response = page.waitForResponse(
      (r) => r.url().endsWith("/api/voices") && r.request().method() === "POST",
    );
    await page
      .getByRole("dialog", { name: "Clonar voz" })
      .getByRole("button", { name: "Clonar voz", exact: true })
      .click();
    assert.equal((await response).status(), 202);
  }
  await page.getByRole("heading", { name: "Minhas vozes", level: 1 }).waitFor();
  await next();
  assert.equal(cloneBatches[1], 1);
  const recorded = (
    await db.query(
      "SELECT status FROM voices WHERE name='Gravação do navegador'",
    )
  ).rows[0];
  assert.equal(recorded.status, "ready");
  await page.waitForFunction(
    () => document.querySelectorAll(".voice-card .badge.ready").length === 2,
  );
  await page.getByRole("button", { name: "Clonar Voz", exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(
    () =>
      document.querySelector(".sidebar")!.getBoundingClientRect().right <= 0,
  );
  await page.screenshot({
    path: "test-results/voices-mobile-initial.png",
    fullPage: true,
  });
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    ),
    false,
  );
  await page.getByRole("button", { name: "Abrir menu" }).click();
  await page.getByRole("button", { name: "Clonar Voz", exact: true }).click();
  await page.getByRole("heading", { name: "Minhas vozes", level: 1 }).waitFor();
  await page.waitForFunction(
    () =>
      document.querySelector(".sidebar")!.getBoundingClientRect().right <= 0,
  );
  await page.screenshot({
    path: "test-results/voices-mobile.png",
    fullPage: true,
  });
  await page.getByRole("button", { name: "Usar esta voz" }).first().click();
  assert.equal(
    await page.getByLabel("Usar IA para ajustar texto").isChecked(),
    false,
  );
  const version = page.getByLabel("Versão da voz", { exact: true });
  assert.equal(
    await version.evaluate((element: HTMLSelectElement) => element.multiple),
    false,
  );
  assert.deepEqual(await version.locator("option").allTextContents(), [
    "V2",
    "V4",
  ]);
  await version.selectOption("v4");
  assert.equal(
    await version.evaluate(
      (element: HTMLSelectElement) => element.selectedOptions.length,
    ),
    1,
  );
  assert.equal(
    await page.getByLabel("Usar IA para ajustar texto").isChecked(),
    false,
  );
  await page.getByLabel("Texto para gerar áudio").fill("a".repeat(2001));
  assert.equal(
    await page
      .getByRole("button", { name: "Gerar áudio", exact: true })
      .last()
      .isDisabled(),
    true,
  );
  await version.selectOption("v2");
  assert.equal(
    await version.evaluate(
      (element: HTMLSelectElement) => element.selectedOptions.length,
    ),
    1,
  );
  assert.equal(
    await page
      .getByRole("button", { name: "Gerar áudio", exact: true })
      .last()
      .isDisabled(),
    false,
  );
  await version.selectOption("v4");
  assert.equal(
    (await page.locator(".generation-form").innerText()).includes("Eleven"),
    false,
  );
  await page
    .getByRole("heading", { name: "Gerar áudio", exact: true })
    .waitFor();
  await page
    .getByLabel("Texto para gerar áudio")
    .fill("oi como você tá tudo bem");
  await page
    .getByRole("button", { name: "Gerar áudio", exact: true })
    .last()
    .click();
  await page.getByText("Preparando seu áudio.").waitFor();
  await next();
  assert.equal(aiCalls, 1);
  assert.equal(spokenTexts.at(-1), "oi como você tá tudo bem");
  assert.equal(speechSettings.at(-1), undefined);
  assert.equal(speechVersions.at(-1), "eleven_v4");
  await page.getByLabel("Usar IA para ajustar texto").check();
  await page
    .getByRole("button", { name: "Gerar áudio", exact: true })
    .last()
    .click();
  await page.getByText("Preparando seu áudio.").waitFor();
  await next();
  assert.equal(aiCalls, 2);
  assert.equal(spokenTexts.length, 3);
  assert.equal(
    spokenTexts.at(-1),
    "[Calm, conversational delivery, relaxed pace]\nOi, como você tá? Tudo bem?",
  );
  assert.equal(speechVersions.at(-1), "eleven_v4");
  await page.waitForFunction(
    () =>
      document.querySelectorAll('.job-row a[aria-label="Baixar áudio OGG"]')
        .length === 3,
  );
  await page
    .locator(".job-row")
    .getByText("Oi, como você tá? Tudo bem?", { exact: true })
    .waitFor();
  await page
    .locator(".job-row")
    .getByText("oi como você tá tudo bem", { exact: true })
    .waitFor();
  assert.equal(
    (await page.locator(".job-row").allTextContents()).some(
      (text) =>
        text.includes("[Calm,") ||
        text.includes("[short pause]") ||
        text.includes("<break"),
    ),
    false,
  );
  await page.screenshot({
    path: "test-results/generate-mobile.png",
    fullPage: true,
  });
  const downloadUrl = await page
    .locator(".job-row")
    .filter({
      has: page.getByRole("button", {
        name: "Excluir áudio de Minha voz principal",
        exact: true,
      }),
    })
    .getByRole("link", { name: "Baixar áudio OGG" })
    .getAttribute("href");
  await page
    .getByRole("button", {
      name: "Excluir áudio de Minha voz principal",
      exact: true,
    })
    .click();
  await page
    .getByRole("dialog", { name: "Excluir áudio", exact: true })
    .getByRole("button", { name: "Excluir áudio", exact: true })
    .click();
  await page.getByText("Áudio excluído.", { exact: true }).waitFor();
  assert.equal(
    await page.getByRole("link", { name: "Baixar áudio OGG" }).count(),
    2,
  );
  assert.equal((await page.request.get(origin + downloadUrl)).status(), 404);
  assert.equal(
    (
      await db.query(
        "SELECT status FROM voices WHERE name='Minha voz principal'",
      )
    ).rows[0].status,
    "ready",
  );
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    ),
    false,
  );
  assert.deepEqual(errors, []);
  // Delay an authenticated poll across logout/login in the same browser.
  // Its old account response must not populate the next account's screen.
  let holdOldPoll = true;
  let markOldPoll!: () => void;
  const oldPollStarted = new Promise<void>((resolve) => {
    markOldPoll = resolve;
  });
  const oldPollGate = new Promise<void>((resolve) => {
    releaseStalePoll = resolve;
  });
  await page.route("**/api/voices", async (route) => {
    if (route.request().method() !== "GET" || !holdOldPoll)
      return route.continue();
    holdOldPoll = false;
    const response = await route.fetch();
    markOldPoll();
    await oldPollGate;
    await route.fulfill({ response });
  });
  await oldPollStarted;
  await page.getByRole("button", { name: "Abrir menu" }).click();
  await page.getByRole("button", { name: "Sair", exact: true }).click();
  await page.getByRole("heading", { name: "Acessar painel" }).waitFor();
  await page.screenshot({
    path: "test-results/login-mobile.png",
    fullPage: true,
  });
  await page.getByLabel("Usuário").fill("outro");
  await page.getByLabel("Senha de acesso").fill("outro-456");
  const nextAccountPoll = page.waitForResponse((response) =>
    response.url().endsWith("/api/voices"),
  );
  await page.getByRole("button", { name: "Entrar", exact: true }).click();
  await nextAccountPoll;
  await page
    .getByRole("heading", { name: "Minhas vozes", exact: true })
    .waitFor();
  const staleResponse = page.waitForResponse((response) =>
    response.url().endsWith("/api/voices"),
  );
  releaseStalePoll();
  await (await staleResponse).finished();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  assert.equal(await page.locator(".voice-card").count(), 0);
  assert.equal(
    (await page.locator("main").innerText()).includes("Minha voz principal"),
    false,
  );
  await page.unroute("**/api/voices");
  await page.getByRole("button", { name: "Abrir menu" }).click();
  await page.getByRole("button", { name: "Sair", exact: true }).click();
  await page.getByRole("heading", { name: "Acessar painel" }).waitFor();
  const legacyId = randomUUID();
  await db.query(
    "INSERT INTO voices(id,name,status) VALUES($1,'Biblioteca anterior','ready')",
    [legacyId],
  );
  await page.goto(origin + "/admin");
  await page.getByLabel("Senha de acesso").fill("senha-admin-browser");
  await page.getByRole("button", { name: "Entrar", exact: true }).click();
  await page.getByRole("heading", { name: "Administrar acessos" }).waitFor();
  await page
    .locator(".admin-user")
    .filter({ hasText: "browser" })
    .getByRole("button", { name: "Receber biblioteca anterior" })
    .click();
  await page.getByRole("button", { name: "Confirmar atribuição" }).click();
  await page.getByText("Biblioteca atribuída.", { exact: true }).waitFor();
  const owner = (
    await db.query("SELECT id FROM users WHERE username='browser'")
  ).rows[0].id;
  assert.equal(
    (await db.query("SELECT owner_id FROM voices WHERE id=$1", [legacyId]))
      .rows[0].owner_id,
    owner,
  );
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    ),
    false,
  );
  await page.screenshot({
    path: "test-results/admin-mobile.png",
    fullPage: true,
  });
  const persistentContext = await browser.newContext();
  try {
    const userId = (await db.query("SELECT id FROM users WHERE username='outro'")).rows[0].id;
    const session = await newSession(db, { role: 'user', userId });
    await persistentContext.addCookies([{ name: cookieName, value: session.token, url: origin, httpOnly: true, sameSite: 'Strict' }]);
    const userTab = await persistentContext.newPage(), adminTab = await persistentContext.newPage();
    await userTab.goto(origin);
    await userTab.getByRole('heading', { name: 'Minhas vozes', exact: true }).waitFor();
    await adminTab.goto(origin + '/admin');
    await adminTab.getByLabel('Senha de acesso').fill('senha-admin-browser');
    await adminTab.getByRole('button', { name: 'Entrar', exact: true }).click();
    await adminTab.getByRole('heading', { name: 'Administrar acessos', exact: true }).waitFor();
    assert.equal(await adminTab.getByLabel('Nome', { exact: true }).count(), 0);
    const cookieNames = (await persistentContext.cookies()).map(cookie => cookie.name);
    assert.ok(cookieNames.includes(cookieName) && cookieNames.includes(adminCookieName));
    await userTab.reload();
    await userTab.getByRole('heading', { name: 'Minhas vozes', exact: true }).waitFor();
    await adminTab.reload();
    await adminTab.getByRole('heading', { name: 'Administrar acessos', exact: true }).waitFor();
    assert.equal((await (await persistentContext.request.get(origin + '/api/session')).json()).role, 'user');
    assert.equal((await (await persistentContext.request.get(origin + '/api/admin/session')).json()).role, 'admin');
    await userTab.getByRole('button', { name: 'Sair', exact: true }).click();
    await userTab.getByRole('heading', { name: 'Acessar painel', exact: true }).waitFor();
    assert.equal((await persistentContext.request.get(origin + '/api/admin/users')).status(), 200);
    await userTab.getByLabel('Usuário', { exact: true }).fill('outro');
    await userTab.getByLabel('Senha de acesso').fill('outro-456');
    await userTab.getByRole('button', { name: 'Entrar', exact: true }).click();
    await userTab.getByRole('heading', { name: 'Minhas vozes', exact: true }).waitFor();
    await adminTab.reload();
    await adminTab.getByRole('heading', { name: 'Administrar acessos', exact: true }).waitFor();
    await adminTab.getByRole('button', { name: 'Sair', exact: true }).click();
    await adminTab.getByRole('heading', { name: 'Administração', exact: true }).waitFor();
    await userTab.reload();
    await userTab.getByRole('heading', { name: 'Minhas vozes', exact: true }).waitFor();
    // A rendering exception must produce a recovery screen, never a blank root.
    await userTab.route('**/api/voices', route => route.fulfill({ json: { invalid: true } }));
    await userTab.getByRole('heading', { name: 'Não foi possível carregar a tela', exact: true }).waitFor();
    assert.ok((await userTab.locator('#root').innerText()).includes('Recarregar'));
    await userTab.unroute('**/api/voices');
    await userTab.getByRole('button', { name: 'Recarregar', exact: true }).click();
    await userTab.getByRole('heading', { name: 'Minhas vozes', exact: true }).waitFor();
  } finally { await persistentContext.close(); }
  // Reproduce a different tab replacing the shared cookie with an admin login.
  // A stale user page must clear private UI and stop polling after the first 403.
  const roleContext = await browser.newContext();
  try {
    const userId = (await db.query("SELECT id FROM users WHERE username='outro'")).rows[0].id;
    const installSession = async (role: 'user' | 'admin') => {
      const session = await newSession(db, role === 'user' ? { role, userId } : { role, adminVersion: c.ADMIN_SESSION_VERSION });
      await roleContext.addCookies([{ name: cookieName, value: session.token, url: origin, httpOnly: true, sameSite: 'Strict' }]);
    };
    await installSession('user');
    const rolePage = await roleContext.newPage();
    const roleErrors: string[] = [];
    rolePage.on('pageerror', error => roleErrors.push(error.message));
    let denied = 0;
    rolePage.on('response', response => { if (response.status() === 403) denied++; });
    await rolePage.goto(origin);
    await rolePage.getByRole('heading', { name: 'Minhas vozes', exact: true }).waitFor();
    await installSession('admin');
    await rolePage.getByRole('heading', { name: 'Acessar painel', exact: true }).waitFor();
    await rolePage.getByRole('alert').filter({ hasText: 'Sua sessão terminou ou mudou em outra aba. Entre novamente.' }).waitFor();
    await rolePage.waitForTimeout(200);
    const stopped = denied;
    assert.ok(stopped > 0);
    await rolePage.waitForTimeout(5500);
    assert.equal(denied, stopped, 'global polling must stop after a role mismatch');
    assert.equal(await rolePage.locator('a[href="/admin"]').count(), 0);
    await installSession('user');
    await rolePage.goto(origin);
    await rolePage.getByRole('heading', { name: 'Minhas vozes', exact: true }).waitFor();
    await installSession('admin');
    await rolePage.getByRole('button', { name: 'Zap', exact: true }).click();
    await rolePage.getByRole('heading', { name: 'Acessar painel', exact: true }).waitFor();
    await rolePage.waitForTimeout(200);
    const zapStopped = denied;
    await rolePage.waitForTimeout(5500);
    assert.equal(denied, zapStopped, 'Zap polling must stop after a role mismatch');
    assert.deepEqual(roleErrors, []);
  } finally { await roleContext.close(); }
  assert.deepEqual(errors, []);
  console.log(
    "Browser checks passed: Zap navigation, two primary actions, voice and connection dialogs, conversation form, admin access creation, confirmed user deletion, no user-facing admin link, password reset, explicit legacy assignment, two isolated user sessions, multiple uploads, playback, generation, optional AI, OGG download, deletion, recovery, desktop and mobile.",
  );
} finally {
  releaseStalePoll();
  releaseUpload();
  releaseClone();
  await browser.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await zap.stop();
  await engine.close();
  await rm(root, { recursive: true, force: true });
}
