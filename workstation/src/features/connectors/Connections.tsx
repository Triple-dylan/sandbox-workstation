import { useState } from 'react';
import { api } from '../../data/client.ts';
import { useWorkspace } from '../../app/workspace.tsx';
import { addGitHub, connect } from './connect.ts';

const sheets = (n: number) => `${n} linked sheet${n === 1 ? '' : 's'}`;

/**
 * Settings → Connections: each place sheets can be linked from, the account you connected, what
 * it is used for and whether that is working. Disconnecting first says which sheets stop.
 */
export function Connections() {
  const { s } = useWorkspace();
  if (!s.connectors?.length && !s.github) return null;
  return (
    <div className="setting stack">
      <span>Connections</span>
      {s.connectors?.map((c) => (
        <Connection key={c.id} c={c} />
      ))}
      <GitHubConnection />
    </div>
  );
}

/**
 * GitHub belongs to a workspace, not a person: its owner adds it on the repositories they choose,
 * and then everyone there brings in issues and pull requests through it.
 */
function GitHubConnection() {
  const { s, space, run } = useWorkspace();
  const [asking, setAsking] = useState(false);
  const gh = s.github;
  if (!gh) return null;
  const here = gh.spaces[space.id];
  const owner = space.ownerId === s.me.id;
  const items = here?.items ?? 0;
  const use = items
    ? `${items === 1 ? '1 page follows it' : `${items} pages follow it`}${here?.failing ? `, ${here.failing} not syncing` : ''}`
    : null;
  return (
    <div className="connection">
      <span className="connection-name">GitHub</span>
      {!gh.ready ? (
        <small className="muted">
          Not set up on this server yet.
          {gh.missing?.length ? ` Whoever runs it adds ${gh.missing.join(', ')}.` : ''}
        </small>
      ) : asking ? (
        <span className="setting-pair">
          <small className={items ? 'connection-warn' : 'muted'}>
            {items
              ? `${items === 1 ? 'Its page stops' : `Its ${items} pages stop`} following GitHub and keep their last copy.`
              : `Remove GitHub from ${space.name}?`}
          </small>
          <button className="plain" onClick={() => setAsking(false)}>
            Keep
          </button>
          <button
            className="plain danger"
            onClick={() =>
              void run(() => api(`/github/spaces/${space.id}`, { method: 'DELETE' })).finally(() =>
                setAsking(false),
              )
            }
          >
            Remove
          </button>
        </span>
      ) : here ? (
        <span className="setting-pair">
          <small className="muted truncate" title={`Added to ${space.name} as ${here.account}`}>
            {here.account} · {use ?? `added to ${space.name}`}
          </small>
          {owner ? (
            <button className="plain" onClick={() => setAsking(true)}>
              Remove
            </button>
          ) : null}
        </span>
      ) : owner ? (
        <span className="setting-pair">
          <small className="muted">Issues and pull requests as live pages in {space.name}</small>
          <button className="plain" onClick={() => addGitHub(space.id)}>
            Add
          </button>
        </span>
      ) : (
        <small className="muted">The owner of {space.name} can add it.</small>
      )}
    </div>
  );
}

function Connection({
  c,
}: {
  c: NonNullable<ReturnType<typeof useWorkspace>['s']['connectors']>[number];
}) {
  const { run } = useWorkspace();
  const [asking, setAsking] = useState(false);
  const linked = c.linked ?? 0;
  const failing = c.failing ?? 0;
  const use = linked
    ? failing
      ? `${sheets(linked)}, ${failing === linked ? (linked === 1 ? 'not syncing' : 'none syncing') : `${failing} not syncing`}`
      : sheets(linked)
    : null;
  return (
    <div className="connection">
      <span className="connection-name">{c.name}</span>
      {!c.ready ? (
        <small className="muted">
          Not set up on this server yet.
          {c.keys?.length ? ` Whoever runs it adds ${c.keys.join(' and ')}.` : ''}
        </small>
      ) : asking ? (
        <span className="setting-pair">
          <small className={linked ? 'connection-warn' : 'muted'}>
            {linked
              ? `${sheets(linked)} stop syncing and keep their last copy.`
              : `Forget ${c.account}?`}
          </small>
          <button className="plain" onClick={() => setAsking(false)}>
            Keep
          </button>
          <button
            className="plain danger"
            onClick={() =>
              void run(() => api(`/connections/${c.id}`, { method: 'DELETE' })).finally(() =>
                setAsking(false),
              )
            }
          >
            Disconnect
          </button>
        </span>
      ) : c.account ? (
        <span className="setting-pair">
          <small className="muted truncate" title={c.account}>
            {c.account}
            {use ? ` · ${use}` : ''}
          </small>
          <button className="plain" onClick={() => setAsking(true)}>
            Disconnect
          </button>
        </span>
      ) : (
        <span className="setting-pair">
          {linked ? <small className="connection-warn">{sheets(linked)} not syncing</small> : null}
          <button className="plain" onClick={() => connect(c.id)}>
            {linked ? 'Connect again' : 'Connect'}
          </button>
        </span>
      )}
    </div>
  );
}
