type OrderedMessage = { id: string; created_at: string; sort_seq?: string };
const compare = compareChatMessages;

// A background tab can miss more than one page. Bridge from the latest page
// back to the last known message before merging, so the visible history has no gap.
export async function fillChatGap<T extends OrderedMessage>(known: T[], latest: T[], loadBefore: (id: string) => Promise<T[]>) {
  if (!known.length || latest.length < 100) return latest;
  const lastKnown = known[known.length - 1], result = [...latest];
  let page = latest;
  while (page.length === 100 && compare(page[0], lastKnown) > 0) {
    const earlier = await loadBefore(page[0].id);
    if (!earlier.length) break;
    if (compare(earlier[0], page[0]) >= 0) throw new Error('Não foi possível atualizar o histórico. Tente novamente.');
    result.push(...earlier); page = earlier;
  }
  return result;
}
export function compareChatMessages(a: { id: string; created_at: string; sort_seq?: string }, b: { id: string; created_at: string; sort_seq?: string }) {
  const time = new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
  if (time) return time;
  if (a.sort_seq && b.sort_seq) return BigInt(a.sort_seq) < BigInt(b.sort_seq) ? -1 : BigInt(a.sort_seq) > BigInt(b.sort_seq) ? 1 : 0;
  return a.id.localeCompare(b.id);
}
