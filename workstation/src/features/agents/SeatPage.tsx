import { useCallback, useEffect, useState } from 'react';
import { Copy, KeyRound, Plus, RefreshCw, X } from 'lucide-react';
import { api } from '../../data/client.ts';
import { useWorkspace } from '../../app/workspace.tsx';
import { Choice } from '../../app/Choice.tsx';
import { ago } from '../../app/util.tsx';
import { Character } from './Character.tsx';
import { seatState } from './presence.ts';
import { presetFor } from '../../../shared/agentTemplates.ts';
import type { Id, User } from '../../../shared/types.ts';

/**
 * An agent seat's page: an agent that runs somewhere else (Claude Code, Codex, Hermes, a Grok bot)
 * and signs in to Sandbox's MCP server, from its browser or with a token. Its owner brings it into workspaces, makes and
 * revokes tokens, and retires it. Everyone else sees whose it is and how to reach it.
 */

type SeatToken = { id: Id; label: string; createdAt: string; lastUsedAt: string | null };
type Seat = {
  agent: User;
  spaceIds: Id[];
  tokens: SeatToken[];
  directEdits: boolean;
  privateFolder: { id: Id; title: string } | null;
};
export type NewToken = { id: Id; label: string; token: string };

/** A token is shown once, when it is made. The form that makes a seat leaves its first one here. */
const fresh = new Map<Id, NewToken>();
export function showOnce(agentId: Id, token: NewToken) {
  fresh.set(agentId, token);
}

const mcpUrl = () => `${location.origin}/mcp`;

/**
 * For a tool that signs in with its browser: the line that adds Sandbox to it, with no token, and
 * what happens next. Its sign-in opens Sandbox's own page, where its owner picks this agent.
 */
export function browserSetup(presetId: string, seatName: string) {
  const url = mcpUrl();
  const allow = `A Sandbox page opens in the browser you use Sandbox in: choose ${seatName} and Allow.`;
  switch (presetId) {
    case 'claude-code':
      return {
        line: `claude mcp add --transport http sandbox ${url}`,
        then: `Then type /mcp in Claude Code, pick sandbox and choose Authenticate. ${allow}`,
      };
    case 'codex':
      return {
        line: `codex mcp add sandbox --url ${url}\ncodex mcp login sandbox`,
        then: `The second line signs it in. ${allow}`,
      };
    case 'grok-build':
      return {
        line: `grok mcp add --transport http sandbox ${url}`,
        then: `It signs in the first time it uses Sandbox. ${allow}`,
      };
    case 'hermes':
      return {
        line: `# ~/.hermes/config.yaml\nmcp_servers:\n  sandbox:\n    url: "${url}"\n    auth: oauth`,
        then: `Then start Hermes. ${allow}`,
      };
    default:
      return null;
  }
}

/**
 * The lines to paste into each agent, with this Sandbox's address and the token filled in. Those
 * for the tool the seat is named after (Claude Code, Codex, Hermes …) come first.
 */
export function connectLines(token: string, seatName = '') {
  const url = mcpUrl();
  const named = seatName.trim().toLowerCase();
  const first = (line: { name: string }) => !!named && line.name.toLowerCase().includes(named);
  const lines = [
    {
      name: 'Claude Code',
      text: `claude mcp add --transport http sandbox ${url} --header "Authorization: Bearer ${token}"`,
    },
    {
      name: 'Codex',
      text: `# ~/.codex/config.toml\n[mcp_servers.sandbox]\nurl = "${url}"\nbearer_token_env_var = "SANDBOX_TOKEN"\n\n# then, in the shell that runs Codex\nexport SANDBOX_TOKEN=${token}`,
    },
    {
      name: 'Grok Build',
      text: `grok mcp add --transport http sandbox ${url} --header "Authorization: Bearer ${token}"`,
    },
    {
      name: 'Hermes',
      text: `# ~/.hermes/config.yaml\nmcp_servers:\n  sandbox:\n    url: "${url}"\n    headers:\n      Authorization: "Bearer ${token}"`,
    },
    {
      name: 'A Grok bot (xAI API)',
      text: `// one of the tools in each request to the xAI API\n{ "type": "mcp", "server_url": "${url}", "server_label": "sandbox", "authorization": "${token}" }`,
    },
    {
      name: 'Any other MCP client',
      text: `URL: ${url}\nHeader: Authorization: Bearer ${token}`,
    },
    // The connector runs it on your computer when it is @mentioned (docs/LOCAL-AGENTS.md).
    ...(['claude', 'codex'] as const).map((agent) => ({
      name: `Answer @mentions with ${agent === 'claude' ? 'Claude Code' : 'Codex'} on your computer`,
      text: `# in the folder it should work in; leave it running\nSANDBOX_TOKEN=${token} npx -y ${location.origin}/connect/sandbox-connect.tgz ${agent} --sandbox ${location.origin}`,
    })),
  ];
  return [...lines.filter(first), ...lines.filter((line) => !first(line))];
}

/** One setup line to copy. */
function SetupLine({
  name,
  text,
  copy,
}: {
  name: string;
  text: string;
  copy: (text: string, what: string) => void;
}) {
  return (
    <div className="seat-line">
      <span>
        {name}
        <button className="plain" onClick={() => copy(text, name)}>
          <Copy size={12} /> Copy
        </button>
      </span>
      <pre>{text}</pre>
    </div>
  );
}

export function SeatPage({ who }: { who: User }) {
  const { s, run, notify, ui, closePane } = useWorkspace();
  const owner = s.users.find((u) => u.id === who.ownerId);
  const mine = who.ownerId === s.me.id;
  const [seat, setSeat] = useState<Seat | null>(null);
  const [shown, setShown] = useState<NewToken | null>(() => fresh.get(who.id) ?? null);
  const [label, setLabel] = useState('');
  const [retiring, setRetiring] = useState(false);
  const live = seatState(s, who.id);
  const preset = presetFor(who.name);
  const setup = preset?.signIn === 'browser' ? browserSetup(preset.id, who.name) : null;
  const load = useCallback(async () => {
    const all = await api<Seat[]>('/seats').catch(() => [] as Seat[]);
    setSeat(all.find((x) => x.agent.id === who.id) ?? null);
  }, [who.id]);
  useEffect(() => {
    fresh.delete(who.id);
    if (mine) void load();
    // Again when it signs in or drops off, so its tokens and connection read as they are now.
  }, [mine, load, who.id, live.state, live.seenAt]);

  const copy = (text: string, what: string) =>
    void navigator.clipboard?.writeText(text).then(
      () => notify(`${what} copied.`),
      () => notify('Copy did not work here. Select the text and copy it.'),
    );
  const act = async (work: () => Promise<unknown>) => {
    const ok = await run(work);
    if (ok !== undefined) await load();
    return ok;
  };

  const header = (
    <p className="agent-reach">
      {who.name} runs outside Sandbox{owner ? `, on ${owner.name}'s machine or server` : ''}, and
      signs in from its browser or with a token. In its workspaces it is a member like a person: it
      reads what they share, never anyone's private pages, and its page changes wait for someone to
      accept them unless its owner gave it edit access. Tag <b>@{who.name}</b> in a chat and it sees
      the message next time it checks its inbox, or at once if it runs Sandbox's connector on its
      owner's computer.
    </p>
  );
  if (!mine)
    return (
      <div className="agent-page">
        {header}
        <p className="feed-empty">Only {owner?.name ?? 'its owner'} can change its settings.</p>
      </div>
    );

  const spaces = s.spaces.filter((x) => x.kind === 'project');
  const joined = spaces.filter((x) => seat?.spaceIds.includes(x.id));
  const open = spaces.filter((x) => !seat?.spaceIds.includes(x.id));
  const home = s.spaces.find((x) => x.kind === 'personal');
  const privateFolders = home
    ? s.resources.filter((r) => r.spaceId === home.id && r.kind === 'folder' && !r.archived)
    : [];
  return (
    <div className="agent-page seat-page">
      {header}
      <div className="agent-cols">
        <section className="agent-setup" aria-label="Connect">
          <h3>
            <Character agent={who} size={18} /> Connect {who.name}
          </h3>
          {shown ? (
            <div className="seat-token">
              <p>
                <b>Copy this token now.</b> It is shown once and works until you revoke it. Anyone
                who has it can act as {who.name} in its workspaces.
              </p>
              <span className="link-out">
                <input
                  readOnly
                  value={shown.token}
                  aria-label="Token"
                  onFocus={(e) => e.target.select()}
                />
                <button className="primary" onClick={() => copy(shown.token, 'Token')}>
                  <Copy size={13} /> Copy
                </button>
              </span>
              {(() => {
                const lines = connectLines(shown.token, who.name);
                const own = preset ? lines.slice(0, 1) : [];
                const rest = lines.slice(own.length);
                return (
                  <>
                    {own.map((line) => (
                      <SetupLine key={line.name} {...line} copy={copy} />
                    ))}
                    <details className="seat-more" open={!own.length}>
                      <summary>{own.length ? 'Setup for other tools' : 'Setup lines'}</summary>
                      {rest.map((line) => (
                        <SetupLine key={line.name} {...line} copy={copy} />
                      ))}
                    </details>
                  </>
                );
              })()}
              <button className="plain" onClick={() => setShown(null)}>
                Done, I've copied it
              </button>
            </div>
          ) : setup && preset ? (
            <ol className="seat-steps">
              <li>
                Paste this into a terminal where {preset.name} runs. No token to copy.
                <SetupLine name={preset.name} text={setup.line} copy={copy} />
              </li>
              <li>{setup.then}</li>
              <li className={`seat-live ${live.state}`} aria-live="polite">
                {live.state === 'connected'
                  ? `Connected. ${who.name} signed in ${ago(live.seenAt!)}.`
                  : live.state === 'idle' && live.seenAt
                    ? `It has signed in before, last ${ago(live.seenAt)}, but isn't connected now.`
                    : 'Waiting for it to sign in. This changes by itself when it does.'}
              </li>
            </ol>
          ) : (
            <p className="muted">
              Its address is <code>{mcpUrl()}</code>. An agent that signs in with a browser, like
              Claude Code, needs only that: add it without a token and approve the Sandbox page that
              opens. Otherwise make a token for each machine or tool it runs on and paste the
              connect line it gives you.
            </p>
          )}

          <SeatCheckPanel agentId={who.id} name={who.name} version={seat} browser={!!setup} />

          <h3>Tokens</h3>
          {seat?.tokens.length === 0 && (
            <p className="feed-empty">
              {setup
                ? 'None yet. It gets one when it signs in from its browser, named for it.'
                : "None. It can't sign in."}
            </p>
          )}
          {seat?.tokens.map((t) => (
            <p key={t.id} className="who-line">
              <span>
                <KeyRound size={12} /> {t.label}{' '}
                <small className="muted">
                  {t.lastUsedAt ? `used ${ago(t.lastUsedAt)}` : 'never used'}
                </small>
              </span>
              <button
                onClick={() =>
                  void act(() => api(`/seats/${who.id}/tokens/${t.id}`, { method: 'DELETE' })).then(
                    (ok) => ok && notify(`${t.label} revoked. It stops working now.`),
                  )
                }
              >
                <X size={11} /> Revoke
              </button>
            </p>
          ))}
          {!who.retired && (
            <form
              className="seat-new-token"
              onSubmit={(e) => {
                e.preventDefault();
                void act(() =>
                  api<NewToken>(`/seats/${who.id}/tokens`, {
                    body: { label: label.trim() || 'Token' },
                  }),
                ).then((made) => {
                  if (!made) return;
                  setShown(made as NewToken);
                  setLabel('');
                });
              }}
            >
              <input
                value={label}
                maxLength={60}
                placeholder={
                  setup ? 'Or a token, for where it has no browser' : 'Where it runs, like Laptop'
                }
                aria-label="Token name"
                onChange={(e) => setLabel(e.target.value)}
              />
              <button type="submit">
                <Plus size={12} /> New token
              </button>
            </form>
          )}
        </section>

        <section className="agent-side">
          <h3>Workspaces</h3>
          {joined.length === 0 && (
            <p className="feed-empty">None yet. It can only work in workspaces you add it to.</p>
          )}
          {joined.map((x) => (
            <p key={x.id} className="who-line">
              <span>{x.name}</span>
              <button
                onClick={() =>
                  void act(() => api(`/seats/${who.id}/spaces/${x.id}`, { method: 'DELETE' }))
                }
              >
                <X size={11} /> Remove
              </button>
            </p>
          ))}
          {!who.retired && open.length > 0 && (
            <Choice
              label="Add to a workspace"
              value={'' as Id}
              options={[
                ['' as Id, 'Add to a workspace'],
                ...open.map((x) => [x.id, x.name] as const),
              ]}
              onChange={(spaceId) =>
                spaceId && void act(() => api(`/seats/${who.id}/spaces`, { body: { spaceId } }))
              }
            />
          )}

          {seat && !who.retired && (
            <>
              <h3>Page changes</h3>
              <Choice
                label="Page changes"
                value={seat.directEdits ? 'direct' : 'suggest'}
                options={[
                  ['suggest', 'Suggests them for someone to accept'],
                  ['direct', 'Makes them itself'],
                ]}
                onChange={(value) =>
                  void act(() =>
                    api(`/seats/${who.id}/edits`, { body: { direct: value === 'direct' } }),
                  ).then(
                    (ok) =>
                      ok &&
                      notify(
                        value === 'direct'
                          ? `${who.name} now edits pages in its workspaces itself.`
                          : `${who.name} now suggests page changes for someone to accept.`,
                      ),
                  )
                }
              />
              <p className="muted">
                {seat.directEdits
                  ? 'It changes pages it can open as a person would, and everyone sees it was the one who did. Its own private pages it always edits.'
                  : 'Its edits wait in the page’s discussion until someone in the workspace accepts them. Its own private pages it always edits.'}
              </p>
            </>
          )}

          {seat && !who.retired && (
            <>
              <h3>Your private space</h3>
              <Choice
                label="Folder in your private space"
                value={(seat.privateFolder?.id ?? '') as Id}
                options={[
                  ['' as Id, 'None: it stays out'],
                  ...privateFolders.map((f) => [f.id, f.title] as const),
                ]}
                onChange={(folderId) =>
                  void act(() =>
                    api(`/seats/${who.id}/private-folder`, { body: { folderId } }),
                  ).then(
                    (ok) =>
                      ok &&
                      notify(
                        folderId
                          ? `${who.name} can now read and change the pages in that folder.`
                          : `${who.name} is out of your private space.`,
                      ),
                  )
                }
              />
              <p className="muted">
                {seat.privateFolder
                  ? `It reads and changes the pages in “${seat.privateFolder.title}” and the folders inside it, as you, so they stay your private pages. Nothing else in your private space is open to it. Use this for a sync, like a folder of Markdown files kept in git.`
                  : 'It stays out of your private space. Open one folder to it to let it keep the pages there, like a sync of a folder of Markdown files kept in git.'}
              </p>
            </>
          )}

          {!who.retired && (
            <button
              type="button"
              className="agent-retire"
              onBlur={() => setRetiring(false)}
              onClick={() => {
                if (!retiring) return setRetiring(true);
                void act(() => api(`/seats/${who.id}/retire`, { body: {} })).then((ok) => {
                  if (!ok) return;
                  const index = ui.panes.findIndex((t) => t.type === 'who' && t.id === who.id);
                  if (index >= 0) closePane(index);
                  notify(`${who.name} is retired. Its tokens stopped working; its history stays.`);
                });
              }}
            >
              {retiring ? 'Click again to retire' : 'Retire this agent'}
            </button>
          )}

          <h3>What it did</h3>
          <SeatLog agentId={who.id} />
        </section>
      </div>
    </div>
  );
}

type Activity = {
  id: string;
  at: string;
  tool: string;
  wrote: boolean;
  ok: boolean;
  page: { id: Id; title: string } | null;
  chat: { id: Id; title: string } | null;
  workspace: { id: Id; name: string } | null;
  hidden: boolean;
  detail: string;
};

/** Each MCP tool as a few words, ahead of what it was about. */
const DID: Record<string, string> = {
  whoami: 'Checked who it is',
  list_workspaces: 'Listed its workspaces',
  list_pages: 'Listed pages',
  read_page: 'Read',
  search: 'Searched for',
  list_chats: 'Listed chats',
  read_chat: 'Read',
  inbox: 'Checked its inbox',
  changes: 'Caught up on what changed',
  post_message: 'Posted in',
  message_person: 'Sent a direct message',
  list_agents: "Looked up Sandbox's agents in",
  ask_agent: "Asked Sandbox's agent in",
  suggest_edit: 'Suggested an edit to',
  suggest_cells: 'Suggested changes to',
  suggest_page: 'Suggested a new page',
  suggestion_status: 'Checked on a suggestion',
  edit_page: 'Edited',
  set_cells: 'Set cells in',
  create_page: 'Made a page',
  working_on: 'Working on',
  comment_on_page: 'Commented on',
  list_comments: 'Read the comments on',
  resolve_comment: 'Resolved a comment',
  sign_in: 'Tried to sign in',
};
const SHOWN = 30;

/**
 * What the seat read and wrote through the MCP server, newest first, for its owner. Something
 * opened to it that you can't see yourself is shown as such, never named.
 */
function SeatLog({ agentId }: { agentId: Id }) {
  const { open } = useWorkspace();
  const [log, setLog] = useState<Activity[] | null>(null);
  const [all, setAll] = useState(false);
  useEffect(() => {
    let live = true;
    const load = () =>
      api<Activity[]>(`/seats/${agentId}/activity`).then(
        (rows) => live && setLog(rows),
        () => live && setLog([]),
      );
    void load();
    // Its calls don't change anything you are looking at, so this looks again now and then.
    const timer = setInterval(() => void load(), 20_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [agentId]);
  if (!log) return null;
  if (log.length === 0) return <p className="feed-empty">Nothing yet. It hasn't signed in.</p>;
  return (
    <div className="seat-log">
      {(all ? log : log.slice(0, SHOWN)).map((a) => (
        <p key={a.id} className={`seat-log-row${a.ok ? '' : ' failed'}`}>
          <span className={a.wrote ? 'wrote' : undefined}>
            {DID[a.tool] ?? a.tool}{' '}
            {a.page ? (
              <button className="link" onClick={() => open({ type: 'page', id: a.page!.id }, true)}>
                {a.page.title || 'Untitled'}
              </button>
            ) : a.chat ? (
              <button className="link" onClick={() => open({ type: 'chat', id: a.chat!.id }, true)}>
                {a.chat.title || 'a chat'}
              </button>
            ) : a.hidden ? (
              <i>something you can't see</i>
            ) : a.tool === 'search' ? (
              <q>{a.detail}</q>
            ) : a.workspace ? (
              <>in {a.workspace.name}</>
            ) : null}
            {!a.ok && <small> · didn't work{a.detail ? `: ${a.detail}` : ''}</small>}
          </span>
          <time>{ago(a.at)}</time>
        </p>
      ))}
      {log.length > SHOWN && (
        <button className="plain" onClick={() => setAll((v) => !v)}>
          {all ? 'Show recent only' : `Show all ${log.length}`}
        </button>
      )}
    </div>
  );
}

type Check = {
  state: 'retired' | 'no-tokens' | 'refused' | 'connected' | 'idle' | 'never';
  lastSeen: { at: string; label: string } | null;
  lastCall: { at: string; tool: string; ok: boolean } | null;
  lastRefused: { at: string; detail: string } | null;
  liveTokens: number;
  workspaces: number;
  pasted?: { state: 'live' | 'revoked' | 'not-this-agent'; label: string | null };
};

/** One sentence for where its connection stands, with what to do when it can't sign in. */
function verdict(c: Check, name: string, browser: boolean) {
  const seen = c.lastSeen ? `${ago(c.lastSeen.at)} with ${c.lastSeen.label}` : '';
  switch (c.state) {
    case 'retired':
      return `${name} is retired, so it can't sign in.`;
    case 'no-tokens':
      if (browser) return `${name} hasn't signed in from its browser yet.`;
      return `${name} has no live token. Make one below, or sign it in from its browser.`;
    case 'refused':
      return `Its last sign-in was turned away ${ago(c.lastRefused!.at)}. ${c.lastRefused!.detail} Give it a new token.`;
    case 'connected':
      return `Connected. It last signed in ${seen}.`;
    case 'idle':
      return `It works, but it isn't connected now. It last signed in ${seen}.`;
    case 'never':
      return `It hasn't signed in yet. Paste a connect line into it, or check a token below.`;
  }
}

const PASTED = {
  live: (label: string | null) => `That token works. It's ${label}.`,
  revoked: (label: string | null) => `That token was ${label} and no longer works.`,
  'not-this-agent': () => `That isn't one of this agent's tokens.`,
};

/**
 * Test connection: whether the seat can sign in and when it last did. A token pasted here is
 * checked against this seat's own without counting as a sign-in, and is never kept.
 */
function SeatCheckPanel({
  agentId,
  name,
  version,
  browser,
}: {
  agentId: Id;
  name: string;
  version: unknown;
  /** It signs in with its browser, so having no token yet is expected, not a fault. */
  browser: boolean;
}) {
  const [check, setCheck] = useState<Check | null>(null);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const test = useCallback(
    async (pasted?: string) => {
      setBusy(true);
      try {
        setCheck(
          await api<Check>(`/seats/${agentId}/check`, {
            body: pasted === undefined ? {} : { token: pasted },
          }),
        );
      } catch {
        setCheck(null);
      } finally {
        setBusy(false);
      }
    },
    [agentId],
  );
  // Look again whenever the seat changes, like a token made or revoked.
  useEffect(() => void test(), [test, version]);
  const good = check?.state === 'connected' || check?.state === 'idle';
  return (
    <div className="seat-check" aria-live="polite">
      <h3>Connection</h3>
      {check && (
        <>
          <p
            className={`seat-check-line ${good ? 'ok' : check.state === 'never' || (browser && check.state === 'no-tokens') ? '' : 'bad'}`}
          >
            {verdict(check, name, browser)}
          </p>
          {check.lastCall && (
            <p className="muted">
              Last call {ago(check.lastCall.at)}: {DID[check.lastCall.tool] ?? check.lastCall.tool}
              {check.lastCall.ok ? '' : ", which didn't work"}.
            </p>
          )}
          {check.workspaces === 0 && check.state !== 'retired' && (
            <p className="muted">It's in no workspaces yet, so it can sign in but see nothing.</p>
          )}
          {check.pasted && (
            <p className="seat-check-line">{PASTED[check.pasted.state](check.pasted.label)}</p>
          )}
        </>
      )}
      <form
        className="seat-new-token"
        onSubmit={(e) => {
          e.preventDefault();
          void test(token.trim() ? token : undefined).then(() => setToken(''));
        }}
      >
        <input
          type="password"
          value={token}
          autoComplete="off"
          placeholder="Paste a token to check it (optional)"
          aria-label="Token to check"
          onChange={(e) => setToken(e.target.value)}
        />
        <button type="submit" disabled={busy}>
          <RefreshCw size={12} /> Test connection
        </button>
      </form>
    </div>
  );
}
