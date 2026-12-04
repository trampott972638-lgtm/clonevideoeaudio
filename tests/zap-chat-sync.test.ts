import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fillChatGap, compareChatMessages } from '../src/zap-chat-sync.js';

const messages = Array.from({ length: 362 }, (_, i) => ({ id: String(i + 1), created_at: new Date(1000 + i).toISOString() }));
test('same-second chat messages follow their exact sequence rather than random UUID order', () => {
  const items = [{ id: 'a', created_at: '2026-01-01T00:00:00Z', sort_seq: '9007199254740993' }, { id: 'z', created_at: '2026-01-01T00:00:00Z', sort_seq: '9007199254740992' }];
  assert.deepEqual(items.sort(compareChatMessages).map(item => item.id), ['z', 'a']);
});
test('chat synchronization recovers every message across several missed pages', async () => {
  const requests: string[] = [];
  const received = await fillChatGap(messages.slice(0, 12), messages.slice(-100), async id => {
    requests.push(id); const index = messages.findIndex(m => m.id === id); return messages.slice(Math.max(0, index - 100), index);
  });
  const merged = [...new Map([...messages.slice(0, 12), ...received].map(m => [m.id, m])).values()].sort((a, b) => a.created_at.localeCompare(b.created_at));
  assert.deepEqual(merged, messages); assert.equal(requests.length, 3);
});
test('short, initial or overlapping chat pages require no extra requests', async () => {
  const noRequest = async () => { assert.fail('No missing page'); return []; };
  await fillChatGap([], messages.slice(-100), noRequest);
  await fillChatGap(messages.slice(0, 10), messages.slice(-99), noRequest);
  await fillChatGap(messages.slice(0, 350), messages.slice(-100), noRequest);
});
test('empty or non-progressing pagination cannot loop indefinitely', async () => {
  const latest = messages.slice(-100);
  assert.deepEqual(await fillChatGap(messages.slice(0, 1), latest, async () => []), latest);
  await assert.rejects(fillChatGap(messages.slice(0, 1), latest, async () => latest), /histórico/);
});
