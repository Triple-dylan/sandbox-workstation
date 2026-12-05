import { useCallback, useEffect, useRef, useState } from 'react';
import type { Cursor, Id, Presence, Signal, Snapshot } from '../../shared/types.ts';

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

/** Live snapshot of everything this person may see. The server pushes a version; we refetch. */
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

export function useSession() {
  const [session, setSession] = useState<Session>({ status: 'loading' });
  const running = useRef<Promise<void> | null>(null);
  const queued = useRef<Promise<void> | null>(null);
  const moves = useRef(new Map<Id, PresenceMove>());
  const load = useCallback(async () => {
    try {
      const snapshot = await api<Snapshot>('/snapshot');
      for (const [userId, m] of moves.current)
        if (m.seq <= (snapshot.presenceSeq ?? 0)) moves.current.delete(userId);
      setSession({ status: 'ready', snapshot: withPresence(snapshot, moves.current) });
    } catch (error) {
      setSession(
        error instanceof ApiError && error.status === 401
          ? { status: 'signed-out' }
          : { status: 'offline' },
      );
    }
  }, []);
  /** Resolves once a snapshot taken after this call is on screen. Calls made meanwhile share one fetch. */
  const refresh = useCallback((): Promise<void> => {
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
  const signedIn = session.status === 'ready';
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    if (!signedIn) return;
    const events = new EventSource('/api/events');
    events.onmessage = () => void refresh();
    events.onerror = () => void refresh();
    events.addEventListener?.('signal', (event) => {
      try {
        const signal = JSON.parse((event as MessageEvent).data) as Signal;
        for (const listener of signalListeners) listener(signal);
      } catch {
        // Ignore a malformed message.
      }
    });
    // Someone moved: only their place changes, so nothing is fetched again.
    events.addEventListener?.('presence', (event) => {
      try {
        const move = JSON.parse((event as MessageEvent).data) as PresenceMove & { userId: Id };
        const held = moves.current.get(move.userId);
        if (held && held.seq >= move.seq) return;
        moves.current.set(move.userId, { seq: move.seq, presence: move.presence });
        setSession((s) =>
          s.status === 'ready' ? { ...s, snapshot: withPresence(s.snapshot, moves.current) } : s,
        );
      } catch {
        // Ignore a malformed message.
      }
    });
    events.addEventListener?.('cursor', (event) => {
      try {
        const cursor = JSON.parse((event as MessageEvent).data) as Cursor;
        for (const listener of cursorListeners) listener(cursor);
      } catch {
        // Ignore a malformed pointer.
      }
    });
    // Safety net in case a proxy or sleep silently drops the live connection.
    const poll = setInterval(() => void refresh(), 15_000);
    const onVisible = () => document.visibilityState === 'visible' && void refresh();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      events.close();
      clearInterval(poll);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [signedIn, refresh]);
  return { session, refresh };
}
