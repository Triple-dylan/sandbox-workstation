import { atWork } from '../app/scope.ts';
import type { Id, Message, Resource, Snapshot, User } from '../../shared/types.ts';

/** Page kinds whose conversation sits beside the page as a live chat, not under it. */
export const PAGE_CHAT_KINDS: readonly Resource['kind'][] = ['browser', 'canvas', 'deck', 'sheet'];

/** Below this width a pane has no room for the chat beside the page; it folds away. */
export const CHAT_BESIDE_MIN = 720;

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem'>;
const key = (userId: Id) => `sw-page-chat-${userId}`;
const store = (): Storage | undefined => {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
};

/** This person's own choice to show or hide the chat on this kind of page, if they made one. */
export function chatChoice(userId: Id, kind: Resource['kind'], storage = store()): boolean | null {
  try {
    const saved = JSON.parse(storage?.getItem(key(userId)) ?? '{}');
    return typeof saved[kind] === 'boolean' ? saved[kind] : null;
  } catch {
    return null;
  }
}

/**
 * Whether the chat shows. The person's own choice wins. Until they make one, a Browser page shows
 * it, since talking about the shared screen is what it is for; other pages show it once something
 * has been said there, so an empty chat does not take room from the page.
 */
export function chatShown(
  userId: Id,
  kind: Resource['kind'],
  said: number,
  storage = store(),
): boolean {
  return chatChoice(userId, kind, storage) ?? (kind === 'browser' || said > 0);
}

export function rememberChatShown(
  userId: Id,
  kind: Resource['kind'],
  shown: boolean,
  storage = store(),
) {
  try {
    const saved = JSON.parse(storage?.getItem(key(userId)) ?? '{}');
    storage?.setItem(key(userId), JSON.stringify({ ...saved, [kind]: shown }));
  } catch {
    // Private browsing: the choice lasts until the page is closed.
  }
}

/** Messages in the page's chat itself, not comments pinned to a quote or replies to those. */
export function inChat(s: Snapshot, feedId: Id) {
  return (m: Message) =>
    m.conversationId === feedId &&
    !m.anchor &&
    !(m.replyTo && s.messages.find((x) => x.id === m.replyTo)?.anchor);
}

/** What others said in the page's chat since you last read it. */
export function unreadCount(s: Snapshot, feedId: Id | undefined) {
  if (!feedId) return 0;
  const since = s.lastRead[feedId] ?? '';
  const mine = inChat(s, feedId);
  return s.messages.filter((m) => mine(m) && m.authorId !== s.me.id && m.createdAt > since).length;
}

/**
 * Agents working on the page for some other reason than answering in its chat: an edit asked
 * for elsewhere, a rule they keep. An answer coming in the chat already shows once, under the
 * message it answers, so it is left out here.
 */
export function workingOnPage(s: Snapshot, pageId: Id, feedId: Id | undefined): User[] {
  const answering = new Set(
    s.activity
      .filter((a) => a.status === 'working' && feedId && a.conversationId === feedId)
      .map((a) => a.agentId),
  );
  return atWork(s, { resourceId: pageId }).filter((a) => !answering.has(a.id));
}

/** "Scout", "Scout and Atlas", "Scout, Atlas and Wren". */
export function names(list: string[]) {
  return list.length < 2 ? (list[0] ?? '') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`;
}
