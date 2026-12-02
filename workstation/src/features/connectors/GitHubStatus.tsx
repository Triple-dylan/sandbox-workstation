import { useEffect, useState } from 'react';
import { ExternalLink, RefreshCw, TriangleAlert } from 'lucide-react';
import { api } from '../../data/client.ts';
import { useWorkspace } from '../../app/workspace.tsx';
import type { GitHubLive, Resource } from '../../../shared/types.ts';
import { ago } from '../../app/util.tsx';
import { addGitHub } from './connect.ts';

const STATE: Record<NonNullable<GitHubLive['state']>, string> = {
  open: 'Open',
  closed: 'Closed',
  merged: 'Merged',
  draft: 'Draft',
};

/** A pull request's checks in a few words: what failed or is running first. */
export function checksSay(c: NonNullable<GitHubLive['checks']>) {
  if (c.failed) return `${c.failed} check${c.failed === 1 ? '' : 's'} failed`;
  if (c.running) return `${c.running} check${c.running === 1 ? '' : 's'} running`;
  if (c.passed) return 'checks passed';
  return 'no checks yet';
}

/**
 * Where an issue or pull request stands on GitHub, in the page's header: its state, a PR's
 * checks, when it was last read, and the way to GitHub. The page follows GitHub, so it is changed
 * there; opening it brings in the latest.
 */
export function GitHubStatus({ page }: { page: Resource }) {
  const { s, run, space } = useWorkspace();
  const live = s.githubLive?.[page.id];
  const [busy, setBusy] = useState(false);
  const sync = () => {
    setBusy(true);
    void run(() => api(`/resources/${page.id}/sync`, { body: {} })).finally(() => setBusy(false));
  };
  useEffect(() => {
    if (live && !live.error && (!live.syncedAt || Date.now() - Date.parse(live.syncedAt) > 30_000))
      sync();
    // Once per opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page.id]);
  if (!live) return null;
  const what = live.kind === 'pull' ? 'pull request' : 'issue';
  // Taken out of the workspace: its owner can add it back from here.
  const readd =
    !!live.error &&
    !s.github?.spaces[page.spaceId] &&
    !!s.github?.ready &&
    space.id === page.spaceId &&
    space.ownerId === s.me.id;
  return (
    <span
      className={`link-status ${live.error ? 'is-error' : ''} ${live.state ? `gh-${live.state}` : ''}`}
    >
      {live.error ? <TriangleAlert size={13} /> : null}
      <span
        className="truncate"
        title={
          live.error ??
          `${live.repo}#${live.number}. This page follows GitHub: change it on GitHub and it updates here.`
        }
      >
        {live.error
          ? live.error
          : [
              `${live.state ? STATE[live.state] : 'GitHub'} ${what}`,
              live.checks ? checksSay(live.checks) : '',
              live.syncedAt ? `read ${ago(live.syncedAt)}` : '',
            ]
              .filter(Boolean)
              .join(' · ')}
      </span>
      {readd ? (
        <button
          className="link-fix"
          onClick={() => addGitHub(page.spaceId, { then: 'open', pageId: page.id })}
        >
          Add GitHub again
        </button>
      ) : null}
      <button onClick={sync} disabled={busy} title="Bring in GitHub's latest" aria-label="Sync now">
        <RefreshCw size={12} className={busy ? 'spin' : ''} />
      </button>
      <a
        href={live.url}
        target="_blank"
        rel="noreferrer"
        title="Open on GitHub"
        aria-label="Open on GitHub"
      >
        <ExternalLink size={12} />
      </a>
    </span>
  );
}
