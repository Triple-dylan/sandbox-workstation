import { useCallback, useEffect, useState } from 'react';
import { api } from '../../data/client.ts';
import { useWorkspace } from '../../app/workspace.tsx';
import {
  AI_PROVIDERS,
  aiProvider,
  SUBSCRIPTIONS,
  type AiKeyInfo,
  type AiProviderId,
} from '../../../shared/aiProviders.ts';

type Settings = {
  canStore: boolean;
  siteAiFor: 'everyone' | 'spaces' | 'nobody';
  mine: AiKeyInfo[];
  spaces: {
    spaceId: string;
    inUse: { provider: AiProviderId; model: string } | null;
    keys: AiKeyInfo[];
  }[];
};
type Line = { tokens: number; dollars: number; calls: number };
type Usage = {
  mine: { today: Line; month: Line; byAgent: ({ agentId: string; spaceId: string } & Line)[] };
  spaces: {
    spaceId: string;
    today: Line;
    month: Line;
    byAsker: ({ askerId: string | null } & Line)[];
  }[];
  site: { today: number; allowance: number | null };
};

const n = (x: number) =>
  x >= 1_000_000
    ? `${(x / 1_000_000).toFixed(1)}M`
    : x >= 1000
      ? `${Math.round(x / 1000)}k`
      : `${x}`;
const spent = (l: Line) => `${n(l.tokens)} tokens${l.dollars ? `, $${l.dollars.toFixed(2)}` : ''}`;
const label = (p: string) => aiProvider(p)?.label ?? p;

/**
 * Your AI: the keys your own agents run on, the AI each of your workspaces runs on (set by its
 * owner), and what each has spent. Whoever owns an agent pays for it (docs/DECISIONS.md,
 * 2026-12-06). Keys are kept on the server; only their last four characters come back.
 */
export function YourAi() {
  const { s, run } = useWorkspace();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [usage, setUsage] = useState<Usage | null>(null);
  const load = useCallback(async () => {
    const [a, u] = await Promise.all([api<Settings>('/ai'), api<Usage>('/ai/usage')]);
    setSettings(a);
    setUsage(u);
  }, []);
  useEffect(() => {
    void run(load);
  }, [load, run]);
  if (!settings) return <p className="muted">Loading…</p>;
  const owned = s.spaces.filter((x) => x.kind === 'project' && x.ownerId === s.me.id);
  const joined = s.spaces.filter((x) => x.kind === 'project' && x.ownerId !== s.me.id);
  const site =
    settings.siteAiFor === 'everyone'
      ? "Without a key of yours, your agents use this site's AI."
      : "Without a key of yours, your agents can't answer: this site doesn't lend its AI to personal agents.";
  return (
    <div className="your-ai">
      {!settings.canStore && (
        <p className="ai-warn">
          This server can&rsquo;t store keys yet. Whoever runs it needs to set{' '}
          <code>AI_KEYS_SECRET</code> in its settings.
        </p>
      )}
      <section aria-label="Your agents">
        <div className="mcp-head">
          <span className="connection-name">Your agents</span>
          <small className="muted">
            Your own agents run on your key, in every workspace, including when a teammate&rsquo;s
            agent asks them something. Nobody else sees your key or pays for your agents. {site}
          </small>
        </div>
        <Keys
          keys={settings.mine}
          owner={{ owner: 'person' }}
          canStore={settings.canStore}
          onChange={load}
        />
        {usage && (
          <small className="muted ai-usage">
            Your key paid for {spent(usage.mine.today)} today and {spent(usage.mine.month)} in the
            last 30 days.
            {usage.site.allowance
              ? ` On this site's AI, your asks used ${n(usage.site.today)} of ${n(usage.site.allowance)} tokens today.`
              : ''}
          </small>
        )}
        {usage && usage.mine.byAgent.length > 0 && (
          <table className="ai-table">
            <thead>
              <tr>
                <th>Agent</th>
                <th>Where</th>
                <th>Last 30 days</th>
              </tr>
            </thead>
            <tbody>
              {usage.mine.byAgent.map((r) => (
                <tr key={`${r.agentId}-${r.spaceId}`}>
                  <td>{s.users.find((u) => u.id === r.agentId)?.name ?? 'An agent'}</td>
                  <td>{s.spaces.find((x) => x.id === r.spaceId)?.name ?? 'A workspace'}</td>
                  <td>{spent(r)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {owned.map((space) => {
        const mine = settings.spaces.find((x) => x.spaceId === space.id);
        const used = usage?.spaces.find((x) => x.spaceId === space.id);
        return (
          <section key={space.id} aria-label={`${space.name}'s agents`}>
            <div className="mcp-head">
              <span className="connection-name">{space.name}&rsquo;s agents</span>
              <small className="muted">
                You own {space.name}, so you choose what its agents run on. Whoever asks them, this
                key pays. Members see which provider, never the key.{' '}
                {settings.siteAiFor === 'nobody'
                  ? "Without a key, they can't answer."
                  : "Without a key, they use this site's AI."}
              </small>
            </div>
            <Keys
              keys={mine?.keys ?? []}
              owner={{ owner: 'space', spaceId: space.id }}
              canStore={settings.canStore}
              onChange={load}
            />
            {used && (
              <>
                <small className="muted ai-usage">
                  {space.name}&rsquo;s key paid for {spent(used.today)} today and{' '}
                  {spent(used.month)} in the last 30 days.
                </small>
                <table className="ai-table">
                  <thead>
                    <tr>
                      <th>Asked by</th>
                      <th>Last 30 days</th>
                    </tr>
                  </thead>
                  <tbody>
                    {used.byAsker.map((r) => (
                      <tr key={r.askerId ?? 'upkeep'}>
                        <td>
                          {r.askerId
                            ? (s.users.find((u) => u.id === r.askerId)?.name ?? 'Someone')
                            : 'Upkeep (nobody asked)'}
                        </td>
                        <td>{spent(r)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
          </section>
        );
      })}

      {joined.length > 0 && (
        <section aria-label="Other workspaces">
          <div className="mcp-head">
            <span className="connection-name">Workspaces you&rsquo;re in</span>
            <small className="muted">Their owners choose what their agents run on.</small>
          </div>
          {joined.map((space) => {
            const inUse = settings.spaces.find((x) => x.spaceId === space.id)?.inUse;
            return (
              <div className="connection" key={space.id}>
                <div className="connection-head">
                  <span className="connection-text">
                    <span className="connection-name">{space.name}</span>
                  </span>
                  <span className="connection-state">
                    <small className="muted">
                      {inUse
                        ? `${label(inUse.provider)} · ${inUse.model}, paid by its owner`
                        : settings.siteAiFor === 'nobody'
                          ? 'No AI connected'
                          : "This site's AI"}
                    </small>
                  </span>
                </div>
              </div>
            );
          })}
        </section>
      )}

      <section aria-label="Subscriptions">
        <div className="mcp-head">
          <span className="connection-name">Subscriptions</span>
          <small className="muted">
            What each provider allows other apps to do with a plan you pay for.
          </small>
        </div>
        {SUBSCRIPTIONS.map((x) => (
          <div className="connection" key={x.name}>
            <div className="connection-head">
              <span className="connection-text">
                <span className="connection-name">{x.name}</span>
                <small className="muted">{x.status}</small>
              </span>
            </div>
          </div>
        ))}
      </section>
    </div>
  );
}

/** The keys of one owner (you, or a workspace you own), and the form to add one. */
function Keys({
  keys,
  owner,
  canStore,
  onChange,
}: {
  keys: AiKeyInfo[];
  owner: { owner: 'person' } | { owner: 'space'; spaceId: string };
  canStore: boolean;
  onChange: () => Promise<void>;
}) {
  const { run, notify } = useWorkspace();
  const [adding, setAdding] = useState(false);
  const act = async (work: () => Promise<unknown>, said?: string) => {
    const done = await run(work);
    if (done !== undefined) {
      if (said) notify(said);
      await onChange();
    }
  };
  return (
    <div className="mcp-list">
      {keys.map((k) => (
        <KeyRow key={k.id} k={k} act={act} />
      ))}
      {!keys.length && <small className="muted">No key yet.</small>}
      {adding ? (
        <AddKey
          owner={owner}
          onDone={async () => {
            setAdding(false);
            await onChange();
          }}
          onCancel={() => setAdding(false)}
        />
      ) : (
        <span className="ai-actions">
          <button className="plain" disabled={!canStore} onClick={() => setAdding(true)}>
            Add a key
          </button>
          <button
            className="plain"
            disabled={!canStore}
            onClick={() =>
              void run(() => api<{ url: string }>('/ai/openrouter', { body: owner })).then(
                (r) => r && location.assign(r.url),
              )
            }
          >
            Sign in with OpenRouter
          </button>
        </span>
      )}
    </div>
  );
}

function KeyRow({
  k,
  act,
}: {
  k: AiKeyInfo;
  act: (work: () => Promise<unknown>, said?: string) => Promise<void>;
}) {
  const p = aiProvider(k.provider);
  const [models, setModels] = useState<string[]>(p?.models ?? []);
  const [cap, setCap] = useState(k.dailyTokens ? String(k.dailyTokens) : '');
  const options = [...new Set([k.model, ...models])];
  return (
    <div className="connection ai-key">
      <div className="connection-head">
        <span className="connection-text">
          <span className="connection-name">
            {p?.label ?? k.provider}{' '}
            <small className="muted">
              {k.hint}
              {k.via === 'sign-in' ? ' · made by signing in' : ''}
            </small>
          </span>
          <small className="muted">
            {k.status === 'ok'
              ? 'Works.'
              : k.status === 'failed'
                ? `Didn't work: ${k.error}`
                : `Not checked yet${k.error ? `: ${k.error}` : '.'}`}{' '}
            {k.lastUsedAt
              ? `Last used ${new Date(k.lastUsedAt).toLocaleString()}.`
              : 'Not used yet.'}
          </small>
        </span>
        <span className="connection-state">
          {k.inUse ? (
            <small className="ai-in-use">In use</small>
          ) : (
            <button
              className="plain"
              onClick={() =>
                void act(
                  () => api(`/ai/keys/${k.id}`, { method: 'PATCH', body: { inUse: true } }),
                  `Agents now run on ${p?.label}.`,
                )
              }
            >
              Use this
            </button>
          )}
          <button
            className="plain"
            onClick={() =>
              void act(async () => {
                const r = await api<{ models: string[] }>(`/ai/keys/${k.id}/check`, { body: {} });
                if (r.models.length) setModels(r.models);
                return r;
              })
            }
          >
            Check
          </button>
          <button
            className="plain"
            onClick={() =>
              void act(
                () => api(`/ai/keys/${k.id}`, { method: 'DELETE' }),
                k.via === 'sign-in'
                  ? 'Removed here. Delete it at OpenRouter too, under Keys.'
                  : 'Removed. Delete it at the provider too if you no longer use it.',
              )
            }
          >
            Remove
          </button>
        </span>
      </div>
      <div className="ai-key-settings">
        <label>
          <span>Model</span>
          <select
            value={k.model}
            onChange={(e) =>
              void act(() =>
                api(`/ai/keys/${k.id}`, { method: 'PATCH', body: { model: e.target.value } }),
              )
            }
          >
            {options.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Most tokens a day</span>
          <input
            inputMode="numeric"
            placeholder="No limit"
            value={cap}
            onChange={(e) => setCap(e.target.value.replace(/[^\d]/g, ''))}
            onBlur={() =>
              cap !== (k.dailyTokens ? String(k.dailyTokens) : '') &&
              void act(
                () =>
                  api(`/ai/keys/${k.id}`, {
                    method: 'PATCH',
                    body: { dailyTokens: cap ? Number(cap) : null },
                  }),
                cap ? `Capped at ${n(Number(cap))} tokens a day.` : 'No daily limit.',
              )
            }
          />
        </label>
      </div>
    </div>
  );
}

function AddKey({
  owner,
  onDone,
  onCancel,
}: {
  owner: { owner: 'person' } | { owner: 'space'; spaceId: string };
  onDone: () => Promise<void>;
  onCancel: () => void;
}) {
  const { notify } = useWorkspace();
  const [error, setError] = useState<string | null>(null);
  const [provider, setProvider] = useState<AiProviderId>('openai');
  const [key, setKey] = useState('');
  const [model, setModel] = useState('');
  const [busy, setBusy] = useState(false);
  const p = aiProvider(provider)!;
  return (
    <form
      className="ai-add"
      onSubmit={(e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        // Said here, beside the key, rather than in a passing note: it is what to fix.
        void api<AiKeyInfo>('/ai/keys', { body: { ...owner, provider, key: key.trim(), model } })
          .catch((e: unknown) => {
            setError(e instanceof Error ? e.message : 'That did not work.');
            return null;
          })
          .then(async (added) => {
            if (!added) return;
            notify(
              added.status === 'ok'
                ? `${p.label} works: agents run on ${added.model}.`
                : `${p.label} key saved, but it couldn't be checked yet.`,
            );
            await onDone();
          })
          .finally(() => setBusy(false));
      }}
    >
      <select
        aria-label="Provider"
        value={provider}
        onChange={(e) => {
          setProvider(e.target.value as AiProviderId);
          setModel('');
        }}
      >
        {AI_PROVIDERS.map((x) => (
          <option key={x.id} value={x.id}>
            {x.label}
          </option>
        ))}
      </select>
      <input
        type="password"
        autoComplete="off"
        value={key}
        onChange={(e) => setKey(e.target.value)}
        placeholder={`${p.label} API key${p.keyPrefix ? ` (${p.keyPrefix}…)` : ''}`}
        aria-label={`${p.label} API key`}
        autoFocus
      />
      <input
        list={`models-${provider}`}
        value={model}
        onChange={(e) => setModel(e.target.value)}
        placeholder={
          p.models[0] ? `Model: ${p.models[0]}` : 'Model (listed once the key is checked)'
        }
        aria-label="Model"
      />
      <datalist id={`models-${provider}`}>
        {p.models.map((m) => (
          <option key={m} value={m} />
        ))}
      </datalist>
      <button className="plain" type="submit" disabled={busy || !key.trim()}>
        {busy ? 'Checking…' : 'Add'}
      </button>
      <button className="plain" type="button" onClick={onCancel}>
        Cancel
      </button>
      <a href={p.keyUrl} target="_blank" rel="noreferrer">
        Get a key
      </a>
      {error && <small className="ai-error">{error}</small>}
      <small className="muted">
        Checked with {p.label}, then kept encrypted on the server. Never shown again.
      </small>
    </form>
  );
}
