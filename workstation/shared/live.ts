import type { Approval, Conversation, Id, Job, Message, Resource, Snapshot } from './types.ts';

/** How many messages of each conversation the snapshot carries (`Store.messages`). */
export const MESSAGES_KEPT = 300;
/** How many recent jobs and suggestions the snapshot carries (`Store.snapshot`). */
export const JOBS_KEPT = 500;
export const APPROVALS_KEPT = 200;

/**
 * The snapshot's small lists. A change to one of them sends them all again, as the person's own
 * snapshot has them (`parts`): cheap to send, and always as the snapshot's rules make them.
 */
export const PART_KEYS = [
  'me',
  'users',
  'spaces',
  'members',
  'assignments',
  'routines',
  'agentRequests',
  'watches',
  'goals',
  'initiatives',
  'skills',
  'activity',
  'lastRead',
  'runtime',
  'signIn',
  'mayStartWorkspace',
  'startWorkspaceNote',
  'seatPresence',
  'connectors',
  'github',
  'githubLive',
  'mcpServers',
] as const satisfies readonly (keyof Snapshot)[];
export type Parts = Partial<Pick<Snapshot, (typeof PART_KEYS)[number]>>;

/**
 * What changed, as one reader may see it: records to put in place of the ones they hold (or add),
 * and ids that are gone or no longer theirs to see. `v` is the server's version after it.
 */
export type Change = {
  v: number;
  resources?: Resource[];
  messages?: Message[];
  conversations?: Conversation[];
  jobs?: Job[];
  approvals?: Approval[];
  /** This person's read marks, whole, after they read something. */
  lastRead?: Snapshot['lastRead'];
  /** Agents at work now, whole (it is short). */
  activity?: Snapshot['activity'];
  /** Every small list, whole, when one of them changed. */
  parts?: Parts;
  gone?: {
    resources?: Id[];
    messages?: Id[];
    conversations?: Id[];
    jobs?: Id[];
    approvals?: Id[];
  };
};

/**
 * `items` with each of `fresh` put in place of the one with its id, the new ones added at the end
 * (or at the start, for lists kept newest first).
 */
function upsert<T extends { id: Id }>(
  items: T[],
  fresh: T[] | undefined,
  gone?: Id[],
  newestFirst = false,
) {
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
  if (newestFirst) out.unshift(...[...byId.values()].reverse());
  else out.push(...byId.values());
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
  const next: Snapshot = {
    ...snapshot,
    version: Math.max(snapshot.version, change.v),
    resources: upsert(snapshot.resources, change.resources, change.gone?.resources),
    conversations: upsert(snapshot.conversations, change.conversations, [...goneConversations]),
    messages,
    jobs: upsert(snapshot.jobs, change.jobs, change.gone?.jobs, true).slice(0, JOBS_KEPT),
    approvals: upsert(snapshot.approvals, change.approvals, change.gone?.approvals, true).slice(
      0,
      APPROVALS_KEPT,
    ),
    ...(change.activity ? { activity: change.activity } : {}),
    ...(change.lastRead ? { lastRead: change.lastRead } : {}),
  };
  if (change.parts) {
    const parts = change.parts as Record<string, unknown>;
    const out = next as Record<string, unknown>;
    for (const key of PART_KEYS)
      if (key in parts) out[key] = parts[key];
      else delete out[key];
  }
  return next;
}
