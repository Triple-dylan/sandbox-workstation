import type { Id } from '../../../shared/types.ts';

/**
 * What to finish once someone is back from signing in to Google or Microsoft, or from adding
 * GitHub. Kept in this tab only, so connecting from the link form or a sheet's Reconnect lands
 * back where it started.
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

/**
 * Sends this tab to GitHub to add it to a workspace (owners only), remembering what to finish
 * once it is back, such as bringing in the issue whose link was pasted.
 */
export function addGitHub(spaceId: Id, after?: AfterConnect) {
  try {
    if (after) sessionStorage.setItem(KEY, JSON.stringify({ provider: 'github', ...after }));
    else sessionStorage.removeItem(KEY);
  } catch {
    // Without storage it is still added; only the way back is lost.
  }
  location.assign(`/api/github/install?spaceId=${encodeURIComponent(spaceId)}`);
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

/** What linking made, in a few words: one sheet, every tab, or the first ten of more. */
export function linkedSays(made: { title: string; tabs?: number }[]) {
  const tabs = made[0]?.tabs ?? made.length;
  if (made.length === 1 && tabs <= 1) return `Linked ${made[0].title}.`;
  if (tabs > made.length)
    return `Linked the first ${made.length} of ${tabs} tabs as sheets; one spreadsheet links at most ${made.length}.`;
  return `Linked ${made.length} tabs as ${made.length} sheets.`;
}

/**
 * GitHub's new-app form, filled in through its URL: this site's callback, sign-in on install, no
 * webhook (pages poll), and read-only issues, pull requests, checks and metadata.
 */
export function githubAppForm(origin: string) {
  const q = new URLSearchParams({
    url: origin,
    description: 'Issues and pull requests as live pages in Sandbox.',
    'callback_urls[]': `${origin}/api/github/callback`,
    request_oauth_on_install: 'true',
    webhook_active: 'false',
    issues: 'read',
    pull_requests: 'read',
    checks: 'read',
    metadata: 'read',
  });
  return `https://github.com/settings/apps/new?${q}`;
}
