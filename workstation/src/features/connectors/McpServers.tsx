import { useEffect, useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { api } from '../../data/client.ts';
import { useWorkspace } from '../../app/workspace.tsx';
import {
  MCP_CATALOG,
  MCP_CATEGORIES,
  type McpCatalogEntry,
  type McpCategory,
} from '../../../shared/mcpCatalog.ts';
import type { McpRegistryHit, McpServerInfo } from '../../../shared/types.ts';

type Added = { added: McpServerInfo } | { signIn: string };

const tools = (s: McpServerInfo) => {
  const n = s.tools.length;
  const reads = s.tools.filter((t) => t.readOnly).length;
  if (!n) return 'no tools';
  return `${n} tool${n === 1 ? '' : 's'}${reads ? `, ${reads === n ? 'all' : reads} only reading` : ''}`;
};
const host = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};
const signs = (e: McpCatalogEntry) =>
  e.auth === 'oauth'
    ? `Sign in on ${e.name}`
    : e.auth === 'key'
      ? `Needs a ${e.key!.label.replace(/^GitHub /, '')}`
      : 'No sign-in';

/**
 * MCP servers: tools from other services that this workspace's agents can use. The ones already
 * added come first with where each stands; below them, a list to browse by kind or search, with the
 * public MCP Registry searched as well, and any address can be added by hand.
 */
export function McpServers() {
  const { s, space, run, notify } = useWorkspace();
  const added = (s.mcpServers ?? []).filter((m) => m.spaceId === space.id);
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<McpCategory | null>(null);
  const [hits, setHits] = useState<McpRegistryHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [asking, setAsking] = useState<string | null>(null);

  const q = query.trim().toLowerCase();
  const shown = useMemo(
    () =>
      MCP_CATALOG.filter(
        (e) =>
          (!kind || e.category === kind) &&
          (!q || `${e.name} ${e.says} ${e.category}`.toLowerCase().includes(q)),
      ),
    [kind, q],
  );
  // The registry is searched once typing stops, for anything the list above does not have.
  useEffect(() => {
    if (q.length < 2) {
      setHits(null);
      return;
    }
    let live = true;
    setSearching(true);
    const t = setTimeout(() => {
      api<McpRegistryHit[]>(`/mcp-servers/registry?q=${encodeURIComponent(q)}`)
        .then((found) => live && setHits(found))
        .catch(() => live && setHits([]))
        .finally(() => live && setSearching(false));
    }, 350);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q]);

  const known = new Set([...MCP_CATALOG.map((e) => e.url), ...added.map((a) => a.url)]);
  const more = (hits ?? []).filter((h) => !known.has(h.url));

  async function add(key: string, body: Record<string, string>) {
    setBusy(key);
    const done = await run(() =>
      api<Added>('/mcp-servers', { body: { spaceId: space.id, ...body } }),
    ).finally(() => setBusy(null));
    if (!done) return;
    if ('signIn' in done) return location.assign(done.signIn);
    setAsking(null);
    notify(`${done.added.name} is added to ${space.name}: ${tools(done.added)}.`);
  }

  return (
    <div className="mcp">
      <div className="mcp-head">
        <span className="connection-name">MCP servers</span>
        <small className="muted">
          Tools from other services for {space.name}&rsquo;s agents. Each signs in as whoever adds
          it, and everyone here can ask the agents to use it.
        </small>
      </div>

      {added.length ? (
        <div className="mcp-list" aria-label="Added">
          {added.map((m) => (
            <AddedRow key={m.id} m={m} />
          ))}
        </div>
      ) : null}

      <label className="mcp-search">
        <Search size={13} />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search MCP servers, or paste an address"
          aria-label="Search MCP servers"
        />
      </label>
      <div className="mcp-kinds" role="group" aria-label="Kinds">
        <button
          className="mcp-kind"
          aria-pressed={!kind}
          onClick={() => setKind(null)}
          type="button"
        >
          All
        </button>
        {MCP_CATEGORIES.map((c) => (
          <button
            key={c}
            className="mcp-kind"
            aria-pressed={kind === c}
            onClick={() => setKind(kind === c ? null : c)}
            type="button"
          >
            {c}
          </button>
        ))}
      </div>

      {/^https?:\/\//i.test(query.trim()) ? (
        <AddressRow
          url={query.trim()}
          busy={busy === 'address'}
          onAdd={(key) =>
            void add('address', { url: query.trim(), ...(key ? { key } : {}) }).then(() =>
              setQuery(''),
            )
          }
        />
      ) : null}

      <div className="mcp-list">
        {shown.map((e) => {
          const here = added.find((a) => a.url === e.url);
          return (
            <div className="connection" key={e.id}>
              <div className="connection-head">
                <span className="connection-text">
                  <span className="connection-name">
                    {e.name} <small className="muted mcp-kind-tag">{e.category}</small>
                  </span>
                  <small className="muted">{e.says}</small>
                  <small className="mcp-access">{e.access}</small>
                </span>
                <span className="connection-state">
                  {here ? (
                    <small className="muted">Added</small>
                  ) : busy === e.id ? (
                    <small className="muted">
                      {e.auth === 'oauth' ? `Opening ${e.name}…` : 'Adding…'}
                    </small>
                  ) : (
                    <>
                      <small className="muted">{signs(e)}</small>
                      <button
                        className="plain"
                        onClick={() =>
                          e.auth === 'key'
                            ? setAsking(asking === e.id ? null : e.id)
                            : void add(e.id, { catalogId: e.id })
                        }
                      >
                        Add
                      </button>
                    </>
                  )}
                </span>
              </div>
              {asking === e.id && e.key ? (
                <KeyField
                  label={e.key.label}
                  where={e.key.where}
                  busy={busy === e.id}
                  onAdd={(key) => void add(e.id, { catalogId: e.id, key })}
                />
              ) : null}
            </div>
          );
        })}
        {q.length >= 2 ? (
          <>
            <small className="muted mcp-more">
              {searching
                ? 'Searching the MCP Registry…'
                : more.length
                  ? 'More from the MCP Registry, a public list. Sandbox has not checked these.'
                  : shown.length
                    ? 'Nothing more in the MCP Registry.'
                    : 'Nothing here or in the MCP Registry. Paste a server’s address to add it.'}
            </small>
            {more.map((h) => (
              <div className="connection" key={h.url}>
                <div className="connection-head">
                  <span className="connection-text">
                    <span className="connection-name">{h.name}</span>
                    {h.says ? <small className="muted">{h.says}</small> : null}
                    <small className="mcp-access">{host(h.url)}</small>
                  </span>
                  <span className="connection-state">
                    {busy === h.url ? (
                      <small className="muted">Adding…</small>
                    ) : (
                      <button
                        className="plain"
                        onClick={() => void add(h.url, { url: h.url, name: h.name })}
                      >
                        Add
                      </button>
                    )}
                  </span>
                </div>
              </div>
            ))}
          </>
        ) : null}
      </div>
    </div>
  );
}

/** An added server: whose account it uses, how it is doing, and what to do about it. */
function AddedRow({ m }: { m: McpServerInfo }) {
  const { s, space, run, notify } = useWorkspace();
  const [removing, setRemoving] = useState(false);
  const [working, setWorking] = useState(false);
  const who =
    m.addedBy === s.me.id ? 'you' : (s.users.find((u) => u.id === m.addedBy)?.name ?? 'someone');
  const mayRemove = m.addedBy === s.me.id || space.ownerId === s.me.id;
  const through =
    m.auth === 'none'
      ? `Added by ${who}, no sign-in`
      : `Signed in as ${who === 'you' ? 'you' : `${who}`}`;
  return (
    <div className="connection">
      <div className="connection-head">
        <span className="connection-text">
          <span className="connection-name">
            <span className={`mcp-dot ${m.status}`} aria-hidden />
            {m.name}
          </span>
          <small className={m.status === 'ready' ? 'muted' : 'connection-warn mcp-problem'}>
            {m.status === 'ready' ? `Working · ${tools(m)}` : m.error}
          </small>
          <small className="mcp-access">
            {through} · {host(m.url)}
          </small>
        </span>
        <span className="connection-state">
          {removing ? (
            <>
              <small className="muted">Remove {m.name}?</small>
              <button className="plain" onClick={() => setRemoving(false)}>
                Keep
              </button>
              <button
                className="plain danger"
                onClick={() =>
                  void run(() => api(`/mcp-servers/${m.id}`, { method: 'DELETE' })).finally(() =>
                    setRemoving(false),
                  )
                }
              >
                Remove
              </button>
            </>
          ) : working ? (
            <small className="muted">Checking…</small>
          ) : (
            <>
              {m.status === 'sign-in' && m.auth === 'oauth' ? (
                <button
                  className="plain"
                  onClick={() =>
                    void run(() =>
                      api<Added>(`/mcp-servers/${m.id}/reconnect`, { method: 'POST' }),
                    ).then((r) => r && 'signIn' in r && location.assign(r.signIn))
                  }
                >
                  Sign in again
                </button>
              ) : (
                <button
                  className="plain"
                  onClick={() => {
                    setWorking(true);
                    void run(() =>
                      api<McpServerInfo>(`/mcp-servers/${m.id}/check`, { method: 'POST' }),
                    )
                      .then(
                        (r) =>
                          r &&
                          notify(
                            r.status === 'ready'
                              ? `${r.name} is working.`
                              : `${r.name}: ${r.error}`,
                          ),
                      )
                      .finally(() => setWorking(false));
                  }}
                >
                  Check
                </button>
              )}
              {mayRemove ? (
                <button className="plain" onClick={() => setRemoving(true)}>
                  Remove
                </button>
              ) : null}
            </>
          )}
        </span>
      </div>
    </div>
  );
}

/** One field for a key, with where to get one. */
function KeyField({
  label,
  where,
  busy,
  onAdd,
}: {
  label: string;
  where?: string;
  busy: boolean;
  onAdd: (key: string) => void;
}) {
  const [key, setKey] = useState('');
  return (
    <form
      className="mcp-key"
      onSubmit={(e) => {
        e.preventDefault();
        if (key.trim()) onAdd(key.trim());
      }}
    >
      <input
        type="password"
        autoComplete="off"
        value={key}
        onChange={(e) => setKey(e.target.value)}
        placeholder={label}
        aria-label={label}
        autoFocus
      />
      <button className="plain" type="submit" disabled={busy || !key.trim()}>
        {busy ? 'Adding…' : 'Add'}
      </button>
      {where ? (
        <a href={where} target="_blank" rel="noreferrer">
          Get one
        </a>
      ) : null}
      <small className="muted">Kept on the server, never shown again.</small>
    </form>
  );
}

/** A server by its address: added as it is, or with a key if it asks for one. */
function AddressRow({
  url,
  busy,
  onAdd,
}: {
  url: string;
  busy: boolean;
  onAdd: (key?: string) => void;
}) {
  const [withKey, setWithKey] = useState(false);
  return (
    <div className="connection">
      <div className="connection-head">
        <span className="connection-text">
          <span className="connection-name">{host(url)}</span>
          <small className="muted">
            Sandbox signs in on its page if it asks. If it wants a key instead, add it with one.
          </small>
        </span>
        <span className="connection-state">
          {busy ? (
            <small className="muted">Adding…</small>
          ) : (
            <>
              <button className="plain" onClick={() => setWithKey(!withKey)}>
                With a key
              </button>
              <button className="plain" onClick={() => onAdd()}>
                Add
              </button>
            </>
          )}
        </span>
      </div>
      {withKey ? <KeyField label="Key or token" busy={busy} onAdd={(k) => onAdd(k)} /> : null}
    </div>
  );
}
