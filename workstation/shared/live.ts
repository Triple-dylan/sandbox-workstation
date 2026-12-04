import type { Conversation, Id, Message, Resource, Snapshot } from './types.ts';

/** How many messages of each conversation the snapshot carries (`Store.messages`). */
export const MESSAGES_KEPT = 300;

/**
 * What changed, as one reader may see it: records to put in place of the ones they hold (or add),
 * and ids that are gone or no longer theirs to see. `v` is the server's version after it.
 */
export type Change = {
  v: number;
  resources?: Resource[];
  messages?: Message[];
  conversations?: Conversation[];
  gone?: { resources?: Id[]; messages?: Id[]; conversations?: Id[] };
};

/** `items` with each of `fresh` put in place of the one with its id, the new ones added at the end. */
function upsert<T extends { id: Id }>(items: T[], fresh: T[] | undefined, gone?: Id[]) {
  if (!fresh?.length && !gone?.length) return items;
  const byId = new Map((fresh ?? []).map((item) => [item.id, item]));
  const out: T[] = [];
  const drop = new Set(gone ?? []);
  for (const item of items) {
    if (drop.has(item.id)) continue;
    const next = byId.get(item.id);
    out.push(next ?? item);
    byId.delete(item.id);
  }
  out.push(...byId.values());
  return out;
}

/** The snapshot with one change applied. Applying a change twice gives the same snapshot. */
export function applyChange(snapshot: Snapshot, change: Change): Snapshot {
  const goneConversations = new Set(change.gone?.conversations ?? []);
  let messages = upsert(snapshot.messages, change.messages, change.gone?.messages);
  if (goneConversations.size)
    messages = messages.filter((m) => !goneConversations.has(m.conversationId));
  // Keep only the latest of a conversation's messages, as the snapshot does.
  if (change.messages?.length) {
    const count = new Map<Id, number>();
    for (const m of messages) count.set(m.conversationId, (count.get(m.conversationId) ?? 0) + 1);
    const over = new Map([...count].filter(([, n]) => n > MESSAGES_KEPT));
    if (over.size)
      messages = messages.filter((m) => {
        const extra = over.get(m.conversationId);
        if (!extra || extra <= MESSAGES_KEPT) return true;
        over.set(m.conversationId, extra - 1);
        return false;
      });
  }
  return {
    ...snapshot,
    version: Math.max(snapshot.version, change.v),
    resources: upsert(snapshot.resources, change.resources, change.gone?.resources),
    conversations: upsert(snapshot.conversations, change.conversations, [...goneConversations]),
    messages,
  };
}
