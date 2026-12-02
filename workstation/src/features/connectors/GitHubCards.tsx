import { useEffect, useState } from 'react';
import { GitPullRequest, CircleDot } from 'lucide-react';
import { api } from '../../data/client.ts';
import { useWorkspace } from '../../app/workspace.tsx';
import type { GitHubPeek, Id } from '../../../shared/types.ts';
import { checksSay } from './GitHubStatus.tsx';
import { addGitHub } from './connect.ts';

const ITEM = /https:\/\/(?:www\.)?github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/\d+/gi;
const STATE = { open: 'Open', closed: 'Closed', merged: 'Merged', draft: 'Draft' } as const;

/** Issue and pull request links in a message, at most three. */
export function githubLinks(text: string) {
  return [...new Set((text.match(ITEM) ?? []).map((u) => u.replace(/\/$/, '')))].slice(0, 3);
}

// What each link was, shared by every message showing it, kept for a minute.
const seen = new Map<string, { at: number; peek: Promise<GitHubPeek | null> }>();
function peek(spaceId: Id, url: string) {
  const key = `${spaceId} ${url}`;
  const kept = seen.get(key);
  if (kept && Date.now() - kept.at < 60_000) return kept.peek;
  const made = api<GitHubPeek>(
    `/github/peek?spaceId=${encodeURIComponent(spaceId)}&url=${encodeURIComponent(url)}`,
  ).catch(() => null);
  seen.set(key, { at: Date.now(), peek: made });
  return made;
}

/**
 * Cards under a chat message for the GitHub issues and pull requests it links: title, where it
 * stands, and either the page that follows it here or a way to bring it in. Where GitHub isn't
 * added to the workspace, its owner alone sees one quiet line offering to add it.
 */
export function GitHubCards({ text, spaceId }: { text: string; spaceId: Id | null }) {
  const { s } = useWorkspace();
  const links = githubLinks(text);
  if (!links.length || !spaceId || !s.github?.ready) return null;
  if (!s.github.spaces[spaceId]) {
    const space = s.spaces.find((x) => x.id === spaceId);
    if (!space || space.ownerId !== s.me.id) return null;
    return (
      <p className="gh-card-note">
        <button
          type="button"
          className="link-button"
          onClick={() => addGitHub(spaceId, { then: 'link', spaceId, url: links[0], mine: false })}
        >
          Add GitHub to {space.name}
        </button>{' '}
        to see this link as a live page.
      </p>
    );
  }
  return (
    <div className="gh-cards">
      {links.map((url) => (
        <GitHubCard key={url} url={url} spaceId={spaceId} />
      ))}
    </div>
  );
}

function GitHubCard({ url, spaceId }: { url: string; spaceId: Id }) {
  const { s, run, open } = useWorkspace();
  const [item, setItem] = useState<GitHubPeek | null>(null);
  useEffect(() => {
    let live = true;
    void peek(spaceId, url).then((p) => live && setItem(p));
    return () => {
      live = false;
    };
  }, [spaceId, url]);
  if (!item) return null;
  // A page already here shows where it stands now, from the live snapshot.
  const live = item.pageId ? s.githubLive?.[item.pageId] : undefined;
  const state = live?.state ?? item.state;
  const checks = live?.checks ?? item.checks;
  const Icon = item.kind === 'pull' ? GitPullRequest : CircleDot;
  const bringIn = () =>
    void run(() => api<{ id: string }>('/github/items', { body: { spaceId, url: item.url } })).then(
      (made) => {
        if (!made) return;
        seen.delete(`${spaceId} ${url}`);
        setItem({ ...item, pageId: made.id });
        open({ type: 'page', id: made.id });
      },
    );
  return (
    <div className={`gh-card gh-${state}`}>
      <Icon size={14} aria-hidden />
      <span className="gh-card-text">
        <a href={item.url} target="_blank" rel="noreferrer" className="truncate">
          {item.title} <span className="muted">#{item.number}</span>
        </a>
        <small className="muted">
          {[
            `${STATE[state]} ${item.kind === 'pull' ? 'pull request' : 'issue'}`,
            item.repo,
            checks ? checksSay(checks) : '',
          ]
            .filter(Boolean)
            .join(' · ')}
        </small>
      </span>
      {item.pageId ? (
        <button className="plain" onClick={() => open({ type: 'page', id: item.pageId! })}>
          Open page
        </button>
      ) : (
        <button className="plain" onClick={bringIn} title="A page here that follows it on GitHub">
          Bring in
        </button>
      )}
    </div>
  );
}
