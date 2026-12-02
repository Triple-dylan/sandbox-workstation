import type { Id } from '../../../shared/types.ts';

/**
 * What to finish once someone is back from signing in to Google or Microsoft. Kept in this tab
 * only, so connecting from the link form or a sheet's Reconnect lands back where it started.
 */
export type AfterConnect =
  { then: 'link'; spaceId: Id; url: string; mine: boolean } | { then: 'open'; pageId: Id };

const KEY = 'sandbox.afterConnect';

/** Sends this tab to sign in to a provider, remembering what to do on the way back. */
export function connect(provider: string, after?: AfterConnect) {
  try {
    if (after) sessionStorage.setItem(KEY, JSON.stringify({ provider, ...after }));
    else sessionStorage.removeItem(KEY);
  } catch {
    // Without storage the sign-in still works; only the way back is lost.
  }
  location.assign(`/api/connect/${encodeURIComponent(provider)}`);
}

/** What was waiting for this provider's sign-in, taken once. */
export function takeAfterConnect(provider: string): AfterConnect | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    const saved = raw ? JSON.parse(raw) : null;
    if (!saved || saved.provider !== provider) return null;
    if (saved.then === 'link' && typeof saved.url === 'string' && typeof saved.spaceId === 'string')
      return { then: 'link', spaceId: saved.spaceId, url: saved.url, mine: !!saved.mine };
    if (saved.then === 'open' && typeof saved.pageId === 'string')
      return { then: 'open', pageId: saved.pageId };
    return null;
  } catch {
    return null;
  }
}
