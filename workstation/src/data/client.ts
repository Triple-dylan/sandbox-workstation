import { useCallback, useEffect, useRef, useState } from 'react';
import type { Cursor, Id, Presence, Signal, Snapshot } from '../../shared/types.ts';
import { applyChange, type Change } from '../../shared/live.ts';

const signalListeners = new Set<(signal: Signal) => void>();
export function onSignal(listener: (signal: Signal) => void) {
  signalListeners.add(listener);
  return () => void signalListeners.delete(listener);
}

/** Teammates' pointers on a canvas arrive live and are never stored. */
const cursorListeners = new Set<(cursor: Cursor) => void>();
export function onCursor(listener: (cursor: Cursor) => void) {
  cursorListeners.add(listener);
  return () => void cursorListeners.delete(listener);
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** The only place the browser talks to the server. */
export async function api<T = unknown>(
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers:
      init.body === undefined
        ? { 'x-workstation': '1' }
        : { 'content-type': 'application/json', 'x-workstation': '1' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    credentials: 'same-origin',
  });
  noteAnswer(response.headers.get('x-version'));
  const data = await response.json().catch(() => ({}));
  if (!response.ok)
    throw new ApiError(response.status, (data as { error?: string }).error ?? 'Request failed');
  return data as T;
}

export type Session =
  | { status: 'loading' }
  | { status: 'signed-out' }
  | { status: 'offline' }
  | { status: 'ready'; snapshot: Snapshot };

/** One person's move as the server last sent it, numbered so an older snapshot can't undo it. */
export type PresenceMove = { seq: number; presence: Presence | null };

/**
 * The snapshot with the presence moves that are newer than it: each replaces that person's place,
 * and a move with no presence (they went where you can't follow) takes them out.
 */
export function withPresence(snapshot: Snapshot, moves: ReadonlyMap<Id, PresenceMove>): Snapshot {
  const newer = [...moves].filter(([, m]) => m.seq > (snapshot.presenceSeq ?? 0));
  if (!newer.length) return snapshot;
  const moved = new Set(newer.map(([userId]) => userId));
  return {
    ...snapshot,
    presence: [
      ...snapshot.presence.filter((p) => !moved.has(p.userId)),
      ...newer.flatMap(([, m]) => (m.presence ? [m.presence] : [])),
    ],
  };
}

/** Where the browser is up to with the server's changes: `<epoch>:<version>`. */
type Tag = { epoch: string; v: number };
const readTag = (raw: string | null): Tag | null => {
  const [epoch, v] = (raw ?? '').split(':');
  return epoch && Number.isInteger(Number(v)) ? { epoch, v: Number(v) } : null;
};
/** The newest version any answer from the server followed: what `refresh()` waits to have applied. */
let answered: Tag | null = null;
const noteAnswer = (raw: string | null) => {
  const tag = readTag(raw);
  if (tag && (!answered || tag.epoch !== answered.epoch || tag.v > answered.v)) answered = tag;
};
/** No word from the server for this long (it pings every 25 s): the line is dead, so reconnect. */
const SILENT_MS = 70_000;
/** How long `refresh()` waits for a change to arrive before fetching everything instead. */
const WAIT_MS = 4_000;

/**
 * Live snapshot of everything this person may see. It is fetched once; after that the server sends
 * what changed (`shared/live.ts`), and it is fetched again only when the server says so (`resync`):
 * after a restart, or a gap too long to make up.
 */
export function useSession() {
  const [session, setSession] = useState<Session>({ status: 'loading' });
  const running = useRef<Promise<void> | null>(null);
  const queued = useRef<Promise<void> | null>(null);
  const moves = useRef(new Map<Id, PresenceMove>());
  /** What is applied: the snapshot's version, then each change's. */
  const applied = useRef<Tag | null>(null);
  /** Changes that arrive while a snapshot is being fetched, applied after it. */
  const held = useRef<Change[] | null>(null);
  const live = useRef(false);
  const waiters = useRef(new Set<() => void>());
  const settle = useCallback(() => {
    for (const wake of waiters.current) wake();
  }, []);
  const load = useCallback(async () => {
    held.current ??= [];
    try {
      const snapshot = await api<Snapshot>('/snapshot');
      for (const [userId, m] of moves.current)
        if (m.seq <= (snapshot.presenceSeq ?? 0)) moves.current.delete(userId);
      const later = (held.current ?? []).filter((c) => c.v > snapshot.version);
      held.current = null;
      applied.current = { epoch: snapshot.epoch ?? '', v: snapshot.version };
      setSession({
        status: 'ready',
        snapshot: withPresence(later.reduce(applyChange, snapshot), moves.current),
      });
      for (const c of later) applied.current.v = Math.max(applied.current.v, c.v);
      settle();
    } catch (error) {
      held.current = null;
      setSession(
        error instanceof ApiError && error.status === 401
          ? { status: 'signed-out' }
          : { status: 'offline' },
      );
    }
  }, [settle]);
  /** Fetches the whole snapshot. Calls made meanwhile share one fetch. */
  const reload = useCallback((): Promise<void> => {
    if (!running.current) {
      running.current = load().finally(() => (running.current = null));
      return running.current;
    }
    queued.current ??= running.current.then(() => {
      queued.current = null;
      running.current = load().finally(() => (running.current = null));
      return running.current;
    });
    return queued.current;
  }, [load]);
  /**
   * Resolves once what the server has answered so far is on screen. While the live line is up that
   * means waiting for the change to arrive; otherwise, or if it doesn't come, it fetches everything.
   */
  const refresh = useCallback((): Promise<void> => {
    const caughtUp = () => {
      const now = applied.current;
      return !answered || (!!now && now.epoch === answered.epoch && now.v >= answered.v);
    };
    if (!live.current || !applied.current) return reload();
    if (caughtUp()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        waiters.current.delete(check);
        resolve();
      };
      const check = () => caughtUp() && done();
      const timer = setTimeout(() => {
        waiters.current.delete(check);
        void reload().then(resolve);
      }, WAIT_MS);
      waiters.current.add(check);
    });
  }, [reload]);
  const signedIn = session.status === 'ready';
  useEffect(() => {
    void reload();
  }, [reload]);
  useEffect(() => {
    if (!signedIn) return;
    let events: EventSource | null = null;
    let heard = Date.now();
    let retry: ReturnType<typeof setTimeout> | undefined;
    const heardFrom = (event: MessageEvent) => {
      heard = Date.now();
      const tag = readTag(event.lastEventId);
      const now = applied.current;
      if (tag && now && tag.epoch === now.epoch && tag.v > now.v) now.v = tag.v;
      settle();
    };
    const open = () => {
      const now = applied.current;
      const stream = new EventSource(
        `/api/events${now ? `?since=${encodeURIComponent(`${now.epoch}:${now.v}`)}` : ''}`,
      );
      events = stream;
      heard = Date.now();
      stream.onopen = () => (live.current = true);
      stream.onerror = () => {
        live.current = false;
        // The browser reconnects by itself, sending the last event it had; when it gives up (the
        // server refused), start over from a fresh snapshot.
        if (stream.readyState === EventSource.CLOSED) {
          clearTimeout(retry);
          retry = setTimeout(() => void reload().then(reopen), 3000);
        }
      };
      stream.addEventListener?.('change', (event) => {
        try {
          const change = JSON.parse((event as MessageEvent).data) as Change;
          if (held.current) held.current.push(change);
          else
            setSession((s) =>
              s.status === 'ready' ? { ...s, snapshot: applyChange(s.snapshot, change) } : s,
            );
        } catch {
          // Ignore a malformed message.
        }
        heardFrom(event as MessageEvent);
      });
      stream.addEventListener?.('resync', (event) => {
        heardFrom(event as MessageEvent);
        void reload();
      });
      stream.addEventListener?.('v', (event) => heardFrom(event as MessageEvent));
      stream.addEventListener?.('ping', (event) => heardFrom(event as MessageEvent));
      stream.addEventListener?.('signal', (event) => {
        try {
          const signal = JSON.parse((event as MessageEvent).data) as Signal;
          for (const listener of signalListeners) listener(signal);
        } catch {
          // Ignore a malformed message.
        }
      });
      // Someone moved: only their place changes, so nothing is fetched again.
      stream.addEventListener?.('presence', (event) => {
        try {
          const move = JSON.parse((event as MessageEvent).data) as PresenceMove & { userId: Id };
          const before = moves.current.get(move.userId);
          if (before && before.seq >= move.seq) return;
          moves.current.set(move.userId, { seq: move.seq, presence: move.presence });
          setSession((s) =>
            s.status === 'ready' ? { ...s, snapshot: withPresence(s.snapshot, moves.current) } : s,
          );
        } catch {
          // Ignore a malformed message.
        }
      });
      stream.addEventListener?.('cursor', (event) => {
        try {
          const cursor = JSON.parse((event as MessageEvent).data) as Cursor;
          for (const listener of cursorListeners) listener(cursor);
        } catch {
          // Ignore a malformed pointer.
        }
      });
    };
    const reopen = () => {
      events?.close();
      live.current = false;
      open();
    };
    open();
    // A line a proxy or a sleeping laptop dropped without a word: the server pings every 25 s.
    const watch = setInterval(() => Date.now() - heard > SILENT_MS && reopen(), 15_000);
    const onVisible = () =>
      document.visibilityState === 'visible' && Date.now() - heard > SILENT_MS && reopen();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      events?.close();
      live.current = false;
      clearTimeout(retry);
      clearInterval(watch);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [signedIn, reload, settle]);
  return { session, refresh };
}
