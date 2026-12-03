import { useState } from 'react';
import { Copy } from 'lucide-react';
import { api } from '../../data/client.ts';
import { useWorkspace } from '../../app/workspace.tsx';
import { addGitHub, connect, githubAppForm } from './connect.ts';
import { McpServers } from './McpServers.tsx';

const sheets = (n: number) => `${n} linked sheet${n === 1 ? '' : 's'}`;

/** What each connection is for, said once on its row. */
export const CONNECTION_SAYS = {
  google: 'Link a Google Sheet as a live sheet here. Edits go both ways.',
  microsoft: 'Link an Excel workbook in OneDrive or SharePoint. Edits go both ways.',
  github: 'Bring in issues and pull requests as pages that follow GitHub.',
  agents: 'Claude Code, Codex, Hermes or a Grok bot join as teammates and work here.',
} as const;

/**
 * Connections: every outside thing this workspace can be joined to, what each one does, where it
 * stands for you, and the one thing to do next. A connection this site has not turned on says how
 * to turn it on, with this site's own addresses filled in, so whoever runs it can copy them.
 */
export function Connections() {
  const { s } = useWorkspace();
  return (
    <div className="connections">
      {s.connectors?.map((c) => (
        <Connection key={c.id} c={c} />
      ))}
      {s.github && <GitHubConnection />}
      <OutsideAgents />
      <McpServers />
    </div>
  );
}

/** A row: the name and what it does on the left, where it stands and its button on the right. */
function Row({
  name,
  says,
  children,
  setup,
}: {
  name: string;
  says: string;
  children: React.ReactNode;
  setup?: React.ReactNode;
}) {
  return (
    <div className="connection">
      <div className="connection-head">
        <span className="connection-text">
          <span className="connection-name">{name}</span>
          <small className="muted">{says}</small>
        </span>
        <span className="connection-state">{children}</span>
      </div>
      {setup}
    </div>
  );
}

/** An address to paste somewhere else, with a button that copies it. */
function CopyLine({ text }: { text: string }) {
  const { notify } = useWorkspace();
  return (
    <span className="connection-copy">
      <code>{text}</code>
      <button
        type="button"
        className="plain"
        aria-label="Copy"
        onClick={() =>
          void navigator.clipboard?.writeText(text).then(
            () => notify('Copied.'),
            () => notify('Copy did not work here. Select the text and copy it.'),
          )
        }
      >
        <Copy size={12} />
      </button>
    </span>
  );
}

/** Where the settings go, for whoever runs this site. */
const Keys = ({ keys }: { keys: string[] }) => (
  <li>
    Add{' '}
    {keys.map((k, i) => (
      <span key={k}>
        {i ? (i === keys.length - 1 ? ' and ' : ', ') : ''}
        <code>{k}</code>
      </span>
    ))}{' '}
    to this site&rsquo;s settings (on Railway: the service&rsquo;s Variables), then let it restart.
  </li>
);

/** How to turn a connection on, folded away until someone opens it. */
function Setup({ id, keys }: { id: 'google' | 'microsoft' | 'github'; keys: string[] }) {
  const origin = location.origin;
  return (
    <details className="connection-setup">
      <summary>How to turn it on</summary>
      <ol>
        {id === 'google' ? (
          <>
            <li>
              In Google Cloud, open the OAuth client this site signs in with (APIs &amp; Services →
              Credentials), or make a web one.
            </li>
            <li>
              Turn on the Google Sheets API, and add the spreadsheets scope on the consent screen.
            </li>
            <li>
              Add this as an authorised redirect address:
              <CopyLine text={`${origin}/api/connect/google/callback`} />
            </li>
            <Keys keys={keys} />
          </>
        ) : id === 'microsoft' ? (
          <>
            <li>
              In Microsoft Entra, register an app (App registrations → New registration) for
              accounts in any organisation and personal Microsoft accounts.
            </li>
            <li>
              Add a Web redirect address:
              <CopyLine text={`${origin}/api/connect/microsoft/callback`} />
            </li>
            <li>
              Under API permissions, add Microsoft Graph delegated <code>Files.ReadWrite</code>,{' '}
              <code>User.Read</code> and <code>offline_access</code>. Under Certificates &amp;
              secrets, make a client secret.
            </li>
            <Keys keys={keys} />
          </>
        ) : (
          <>
            <li>
              <a href={githubAppForm(origin)} target="_blank" rel="noreferrer">
                Start a GitHub App
              </a>{' '}
              with this site&rsquo;s callback, read-only permissions and no webhook already filled
              in. Give it a name and create it. Make it public if other people will add their own
              repositories.
            </li>
            <li>On the app&rsquo;s page, generate a private key (.pem) and a client secret.</li>
            <li>
              Add <code>GITHUB_APP_ID</code> (App ID), <code>GITHUB_APP_SLUG</code> (the name in its{' '}
              <code>github.com/apps/…</code> link), <code>GITHUB_APP_PRIVATE_KEY</code> (the whole
              .pem), <code>GITHUB_CLIENT_ID</code> and <code>GITHUB_CLIENT_SECRET</code> to this
              site&rsquo;s settings (on Railway: the service&rsquo;s Variables), then let it
              restart.
              {keys.length < 5 ? ` Still missing: ${keys.join(', ')}.` : ''}
            </li>
          </>
        )}
      </ol>
    </details>
  );
}

/** Agents that run on someone's own machine and sign in here, made from the agents list. */
function OutsideAgents() {
  const { s, space, setUi } = useWorkspace();
  const here = s.users.filter((u) => u.role === 'outside' && !u.retired && u.spaceId === space.id);
  const on = here.filter((u) => s.seatPresence?.[u.id]?.state === 'connected').length;
  return (
    <Row name="Agents that run elsewhere" says={CONNECTION_SAYS.agents}>
      {space.kind !== 'project' ? (
        <small className="muted">In shared workspaces</small>
      ) : (
        <>
          {here.length ? (
            <small className="muted">
              {here.length} added{on ? `, ${on} connected now` : ''}
            </small>
          ) : null}
          <button className="plain" onClick={() => setUi({ dialog: null, making: 'seat' })}>
            Add one
          </button>
        </>
      )}
    </Row>
  );
}

/**
 * GitHub belongs to a workspace, not a person: its owner adds it on the repositories they choose,
 * and then everyone there brings in issues and pull requests through it.
 */
function GitHubConnection() {
  const { s, space, run, setUi } = useWorkspace();
  const [asking, setAsking] = useState(false);
  const gh = s.github!;
  const here = gh.spaces[space.id];
  const owner = space.ownerId === s.me.id;
  const items = here?.items ?? 0;
  const use = items
    ? `${items === 1 ? '1 page follows it' : `${items} pages follow it`}${here?.failing ? `, ${here.failing} not syncing` : ''}`
    : null;
  return (
    <Row
      name="GitHub"
      says={CONNECTION_SAYS.github}
      setup={!gh.ready ? <Setup id="github" keys={gh.missing ?? []} /> : null}
    >
      {!gh.ready ? (
        <small className="muted">Not turned on for this site yet</small>
      ) : asking ? (
        <>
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
        </>
      ) : here ? (
        <>
          <small className="muted truncate" title={`Added to ${space.name} as ${here.account}`}>
            {here.account} · {use ?? `added to ${space.name}`}
          </small>
          <button className="plain" onClick={() => setUi({ dialog: null, creating: 'link' })}>
            Bring one in
          </button>
          {owner ? (
            <button className="plain" onClick={() => setAsking(true)}>
              Remove
            </button>
          ) : null}
        </>
      ) : owner ? (
        <button className="plain" onClick={() => addGitHub(space.id)}>
          Add to {space.name}
        </button>
      ) : (
        <small className="muted">The owner of {space.name} can add it</small>
      )}
    </Row>
  );
}

function Connection({
  c,
}: {
  c: NonNullable<ReturnType<typeof useWorkspace>['s']['connectors']>[number];
}) {
  const { run, setUi } = useWorkspace();
  const [asking, setAsking] = useState(false);
  const linked = c.linked ?? 0;
  const failing = c.failing ?? 0;
  const use = linked
    ? failing
      ? `${sheets(linked)}, ${failing === linked ? (linked === 1 ? 'not syncing' : 'none syncing') : `${failing} not syncing`}`
      : sheets(linked)
    : null;
  return (
    <Row
      name={c.name}
      says={CONNECTION_SAYS[c.id]}
      setup={!c.ready ? <Setup id={c.id} keys={c.keys ?? []} /> : null}
    >
      {!c.ready ? (
        <small className="muted">Not turned on for this site yet</small>
      ) : asking ? (
        <>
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
        </>
      ) : c.account ? (
        <>
          <small className="muted truncate" title={c.account}>
            {c.account}
            {use ? ` · ${use}` : ''}
          </small>
          <button className="plain" onClick={() => setUi({ dialog: null, creating: 'link' })}>
            Link a sheet
          </button>
          <button className="plain" onClick={() => setAsking(true)}>
            Disconnect
          </button>
        </>
      ) : (
        <>
          {linked ? <small className="connection-warn">{sheets(linked)} not syncing</small> : null}
          <button className="plain" onClick={() => connect(c.id)}>
            {linked ? 'Connect again' : 'Connect'}
          </button>
        </>
      )}
    </Row>
  );
}
