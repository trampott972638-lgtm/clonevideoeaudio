import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { testDb } from './helpers.js';
import { parseConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { ElevenLabs } from '../server/elevenlabs.js';
import { Zap } from '../server/zap.js';
import { cookieName, newSession } from '../server/auth.js';
import { ZapAvatars } from '../server/zap-avatars.js';
import { AppError } from '../server/errors.js';

const { db, engine } = await testDb();
const root = await mkdtemp(path.join(tmpdir(), 'zap-mirror-browser-'));
const config = parseConfig({ DATABASE_URL: 'test', ADMIN_PASSWORD: 'test', ELEVENLABS_API_KEY: 'test', APP_ORIGIN: 'http://127.0.0.1', DATA_DIR: root });
const owner = randomUUID();
await db.query("INSERT INTO users(id,username,name,password_hash) VALUES($1,'mirror-browser','Mirror','unused')", [owner]);
const provider = new ElevenLabs('test', async url => {
  if (new URL(String(url)).pathname === '/v2/voices') return Response.json({ voices: [], has_more: false });
  return assert.fail('Read-only mirror must not synthesize or clone');
});
const zap = new Zap(db, config, provider);
let connected = false;
zap.connections.status = async () => ({ status: connected ? 'connected' : 'disconnected', code: null });
zap.connections.disconnect = async () => {connected=false;};
const now = Math.floor(Date.now() / 1000), ana = '5511999999999@s.whatsapp.net', bruno = '5511888888888@s.whatsapp.net';
zap.connections.readState = async () => [{ jid: ana, timestamp: new Date((now - 86400) * 1000) }];
await zap.connections.onHistory!(owner, { contacts: [{ id: ana, name: 'Ana da agenda' }, { id: bruno, name: 'Bruno da agenda' }, { id: '5511777777777@s.whatsapp.net', name: 'Contato sem mensagens' }], chats: [], messages: [
  { key: { id: 'latest-b', remoteJid: bruno }, messageTimestamp: now, message: { conversation: 'Mais recente do Bruno' } },
  { key: { id: 'yesterday-a', remoteJid: ana }, messageTimestamp: now - 86400, message: { conversation: 'Mensagem de ontem' } },
] });
await zap.connections.onHistory!(owner, { chats: [], contacts: [], messages: [{ key: { id: 'late-old-a', remoteJid: ana }, messageTimestamp: now - 172800, message: { conversation: 'Lote antigo chegou depois' } }] });
await zap.chat.capture(owner, { key: { id: 'legacy-unread-a1', remoteJid: ana }, messageTimestamp: now - 86402, message: { conversation: 'Já lida no celular' } });
await zap.chat.capture(owner, { key: { id: 'legacy-unread-a2', remoteJid: ana }, messageTimestamp: now - 86401, message: { conversation: 'Também já lida' } });
const brunoId = (await db.query('SELECT id FROM zap_contacts WHERE owner_id=$1 AND phone=$2', [owner, '5511888888888'])).rows[0].id;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a9sAAAAASUVORK5CYII=', 'base64');
const avatarTransport = new ZapAvatars(db, async () => { if (!connected) throw new AppError(409, 'Disconnected'); return 'https://pps.whatsapp.net/photo.png'; }, async () => new Response(new Uint8Array(png)));
const avatarLoads = new Map<string, number>();
zap.avatars.load = async (owner, id) => { avatarLoads.set(id, (avatarLoads.get(id) || 0) + 1); return avatarTransport.load(owner, id); };
await db.query("UPDATE zap_contacts SET avatar_data=$2,avatar_mime='image/png',avatar_checked_at=now() WHERE id=$1", [brunoId, png]);
let historyCalls = 0;
zap.connections.requestHistory = async () => {
  historyCalls++;
  await zap.connections.onHistory!(owner, { contacts: [], chats: [], messages: [
    { key: { id: 'same-second-2', remoteJid: bruno }, messageTimestamp: now - 3600, message: { conversation: 'Segunda mensagem recuperada' } },
    { key: { id: 'same-second-1', remoteJid: bruno }, messageTimestamp: now - 3600, message: { conversation: 'Primeira mensagem recuperada' } },
  ] });
  return 'history-request';
};
const server = createApp(db, config, provider, () => true, zap).listen(0, '127.0.0.1');
await new Promise<void>(resolve => server.once('listening', resolve));
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`; config.APP_ORIGIN = origin;
const executablePath = process.env.CHROME_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
let releaseLateMessages=()=>{};
try {
  await mkdir('test-results', { recursive: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, timezoneId: 'America/Sao_Paulo' });
  const session = await newSession(db, { role: 'user', userId: owner });
  await context.addCookies([{ name: cookieName, value: session.token, url: origin, httpOnly: true }]);
  const page = await context.newPage(), errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);
  await page.getByRole('button', { name: 'Zap', exact: true }).click();
  await page.getByText('Conecte o WhatsApp para ver suas conversas.',{exact:true}).waitFor();
  assert.equal(await page.locator('.zap-contact-row').count(),0,'saved contacts must not look like a live mirror while offline');
  connected=true;
  await page.locator('.zap-contact-row').first().waitFor();
  assert.deepEqual(await page.locator('.zap-contact-details strong').allTextContents(), ['Bruno da agenda', 'Ana da agenda', 'Contato sem mensagens']);
  assert.equal(await page.locator('.zap-contact-avatar').first().textContent(), '');
  const anaRow = page.locator('.zap-contact-row').filter({ hasText: 'Ana da agenda' });
  assert.equal(await anaRow.locator('time').textContent(), 'Ontem');
  await page.waitForFunction(() => !Array.from(document.querySelectorAll('.zap-contact-row')).find(row => row.querySelector('strong')?.textContent === 'Ana da agenda')?.querySelector('.zap-contact-unread'));
  await page.waitForFunction(() => {
    const row = Array.from(document.querySelectorAll('.zap-contact-row')).find(row => row.querySelector('strong')?.textContent === 'Ana da agenda');
    const image = row?.querySelector('img');
    return image?.complete && image.naturalWidth === 1;
  });
  const brunoRow = page.locator('.zap-contact-row').filter({ hasText: 'Bruno da agenda' });
  await brunoRow.locator('.zap-person-avatar img').evaluate(image => (image as HTMLImageElement).decode());
  assert.equal(await brunoRow.locator('img').evaluate(image => (image as HTMLImageElement).naturalWidth), 1);
  await page.screenshot({ path: 'test-results/zap-mirror-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => (document.querySelector('.sidebar')?.getBoundingClientRect().right || 0) <= 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: 'test-results/zap-mirror-mobile.png', fullPage: true });
  await brunoRow.locator('.zap-contact').click();
  await page.getByText('Primeira mensagem recuperada', { exact: true }).waitFor();
  await page.getByText('Segunda mensagem recuperada', { exact: true }).waitFor();
  assert.equal(historyCalls, 1);
  assert.deepEqual(await page.locator('.zap-chat-bubble .zap-chat-text').allTextContents(), ['Primeira mensagem recuperada', 'Segunda mensagem recuperada', 'Mais recente do Bruno']);
  assert.equal(await page.locator('.zap-chat-person h2').textContent(), 'Bruno da agenda');
  assert.equal(await page.locator('.zap-chat-avatar img').evaluate(image => (image as HTMLImageElement).naturalWidth > 0), true);
  assert.equal(avatarLoads.get(brunoId), 1, 'the conversation header reuses the photo cached by the list');
  await page.screenshot({ path: 'test-results/zap-mirror-history-mobile.png' });
  await page.getByRole('button', { name: 'Fechar', exact: true }).click();
  assert.equal(await page.locator('.zap-contact-details strong').first().textContent(), 'Bruno da agenda');
  await page.reload(); await page.getByRole('button', { name: 'Abrir menu', exact: true }).click();
  await page.getByRole('button', { name: 'Zap', exact: true }).click();
  await page.locator('.zap-contact-row').first().waitFor();
  assert.deepEqual(await page.locator('.zap-contact-details strong').allTextContents(), ['Bruno da agenda', 'Ana da agenda', 'Contato sem mensagens']);
  await page.locator('.zap-contact-row').first().locator('img').evaluate(image => (image as HTMLImageElement).decode());
  assert.equal(avatarLoads.get(brunoId), 1, 'reloading with the same session reuses the private browser image cache');
  await zap.connections.onMessages!(owner, [
    { key: { id: 'live-unread-b1', remoteJid: bruno }, messageTimestamp: now + 1, message: { conversation: 'Nova mensagem' } },
    { key: { id: 'live-unread-b2', remoteJid: bruno }, messageTimestamp: now + 2, message: { conversation: 'Mais uma' } },
  ]);
  await page.waitForFunction(() => document.querySelector('.zap-contact-unread')?.textContent === '2');
  await zap.connections.onReceipts!(owner, [{ key: { id: 'live-unread-b2', remoteJid: bruno, fromMe: false }, update: { status: 4 } }]);
  await page.waitForFunction(() => !document.querySelector('.zap-contact-unread'));
  await zap.connections.onMessages!(owner, [{ key: { id: 'live-unread-b3', remoteJid: bruno }, messageTimestamp: now + 3, message: { conversation: 'Mensagem depois da leitura' } }]);
  await page.waitForFunction(() => document.querySelector('.zap-contact-unread')?.textContent === '1');
  // A disconnected phone must hide an open mirror, stop its message polling,
  // and reject a delayed response captured while it was still connected.
  let releaseMessages!:()=>void,startedMessages!:()=>void,holdMessages=true,messageReads=0;
  const messageGate=new Promise<void>(resolve=>{releaseMessages=resolve;releaseLateMessages=resolve;});
  const messageReady=new Promise<void>(resolve=>{startedMessages=resolve;});
  await page.route('**/api/zap/contacts/*/messages',async route=>{
    messageReads++;const response=await route.fetch();
    if(holdMessages) {holdMessages=false;startedMessages();await messageGate;}
    await route.fulfill({response});
  });
  await page.locator('.zap-contact-row').filter({hasText:'Bruno da agenda'}).locator('.zap-contact').click();
  await messageReady;connected=false;
  await page.getByText('Conecte o WhatsApp para ver suas conversas.',{exact:true}).waitFor();
  assert.equal(await page.locator('.zap-contact-row').count(),0);
  assert.equal(await page.locator('.zap-chat-modal').count(),0);
  releaseMessages();await page.waitForTimeout(300);
  const stoppedReads=messageReads;await page.waitForTimeout(5500);
  assert.equal(messageReads,stoppedReads,'conversation polling must stop while offline');
  assert.equal(await page.locator('.zap-contact-row').count(),0);
  assert.equal(await page.locator('.zap-chat-modal').count(),0,'late messages must not restore the mirror');
  const savedContacts=Number((await db.query('SELECT count(*) AS n FROM zap_contacts WHERE owner_id=$1',[owner])).rows[0].n);
  const savedMessages=Number((await db.query('SELECT count(*) AS n FROM zap_messages WHERE owner_id=$1',[owner])).rows[0].n);
  connected=true;await page.locator('.zap-contact-row').first().waitFor();
  await page.getByRole('button',{name:'WhatsApp conectado',exact:true}).click();
  await page.getByRole('button',{name:'Desconectar',exact:true}).click();
  await page.getByText('Conecte o WhatsApp para ver suas conversas.',{exact:true}).waitFor();
  assert.equal(await page.locator('.zap-contact-row').count(),0);
  await page.getByRole('button',{name:'Fechar',exact:true}).click();
  await page.reload();await page.getByRole('button',{name:'Abrir menu',exact:true}).click();await page.getByRole('button',{name:'Zap',exact:true}).click();
  await page.getByText('Conecte o WhatsApp para ver suas conversas.',{exact:true}).waitFor();
  assert.equal(await page.locator('.zap-contact-row').count(),0,'refresh while disconnected must stay offline');
  connected=true;await page.locator('.zap-contact-row').first().waitFor();
  assert.equal(await page.locator('.zap-contact-row').count(),savedContacts);
  assert.equal(Number((await db.query('SELECT count(*) AS n FROM zap_messages WHERE owner_id=$1',[owner])).rows[0].n),savedMessages);
  assert.deepEqual(errors, []);
  console.log('Mirror browser checks passed: actual dates, history ordering, phonebook-only contacts, profile pictures, person fallback, older-message retrieval, same-second sequence, persistence and mobile layout.');
  console.log('PASS: disconnect by phone/button hides mirror, closes chat and stops polling; stale replies and reload cannot restore it; reconnect preserves history.');
} finally { releaseLateMessages();await browser.close(); await new Promise<void>(resolve => server.close(() => resolve())); await zap.stop(); await engine.close(); await rm(root, { recursive: true, force: true }); }
