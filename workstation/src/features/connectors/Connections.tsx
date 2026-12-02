import { useState } from 'react';
import { api } from '../../data/client.ts';
import { useWorkspace } from '../../app/workspace.tsx';
import { connect } from './connect.ts';

const sheets = (n: number) => `${n} linked sheet${n === 1 ? '' : 's'}`;

/**
 * Settings → Connections: each place sheets can be linked from, the account you connected, what
 * it is used for and whether that is working. Disconnecting first says which sheets stop.
 */
export function Connections() {
  const { s } = useWorkspace();
  if (!s.connectors?.length) return null;
  return (
    <div className="setting stack">
      <span>Connections</span>
      {s.connectors.map((c) => (
        <Connection key={c.id} c={c} />
      ))}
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
