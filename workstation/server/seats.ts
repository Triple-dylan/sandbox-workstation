import { each } from './async.ts';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AccessError, InputError, type Store } from './store.ts';
import type { Id, User } from '../shared/types.ts';
import type { Value } from './sql/index.ts';

/**
 * Agent seats: an agent that runs somewhere else (Claude Code, Codex, Hermes, a Grok bot) joins
 * workspaces as itself. It is a member like a person: it reads what the space shares and what is
 * opened to it by name, never anyone's private pages, and nothing in spaces it has not joined.
 * Sandbox's own model never answers for it; it reads and writes through its tokens (see mcp.ts).
 *
 * A seat belongs to the person who made it. Only they add it to their workspaces, make or revoke
 * its tokens, or retire it. A workspace's owner can also take a seat out of their workspace.
 */

/** What a token looks like, so people (and secret scanners) can recognise one. */
export const TOKEN_PREFIX = 'sbx_';
const hash = (token: string) => createHash('sha256').update(token).digest('base64url');
const now = () => new Date().toISOString();

export type SeatToken = {
  id: Id;
  agentId: Id;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
};
/** What a new seat starts with. */
type NewSeat = { name: string; purpose?: string; spaceId?: Id | null };
type NewToken = ReturnType<typeof tokenRow>['token'];

export type Seat = {
  agent: User;
  /** The shared workspaces it has joined. */
  spaceIds: Id[];
  /** Live tokens; the token itself was shown once, when made, and is never stored. */
  tokens: SeatToken[];
  /**
   * Whether it changes pages itself. Off (the default), its edits are suggestions a person
   * accepts; its owner turns this on for it on its page.
   */
  directEdits: boolean;
  /**
   * The one folder of its owner's private space opened to it, if any: it reads and changes the
   * pages in that folder (and folders inside it) as its owner would, and nothing else there.
   */
  privateFolder: { id: Id; title: string } | null;
};
/** Where a seat may work in its owner's private space: one folder and everything inside it. */
export type PrivateFolder = { spaceId: Id; folderId: Id; ownerId: Id };

type Row = Record<string, any>;
const toToken = (r: Row): SeatToken => ({
  id: r.id,
  agentId: r.agent_id,
  label: r.label,
  createdAt: r.created_at,
  lastUsedAt: r.last_used_at ?? null,
});

/** One thing a seat did through the MCP server, as its owner sees it. */
export type SeatActivity = {
  id: Id;
  at: string;
  /** The MCP tool, like read_page or post_message. */
  tool: string;
  /** Whether it changed anything or only read. */
  wrote: boolean;
  ok: boolean;
  /** What it was about, named only when the viewer may see it themselves. */
  page: { id: Id; title: string } | null;
  chat: { id: Id; title: string } | null;
  workspace: { id: Id; name: string } | null;
  /** Something it worked on that the viewer can't see, such as a page opened to the seat alone.
   * Ids that name nothing (a mistyped id) are simply left out. */
  hidden: boolean;
  /** What it searched for, or why the call failed. */
  detail: string;
};

/** How much a seat's log keeps: its most recent calls. */
const KEEP = 1000;
/** The log's name for a sign-in that was turned away, kept beside its tool calls. */
export const SIGN_IN = 'sign_in';
/** How recently it must have called to count as connected now. */
const LIVE_MS = 10 * 60_000;

/** Whether a seat is reachable now, as shown to the people it works with. */
export type SeatPresence = { state: 'connected' | 'idle' | 'never' | 'off'; seenAt: string | null };

/**
 * Whether a seat can sign in and when it last did, for its owner's Test connection check.
 * state, in the order it is decided: retired; no-tokens (nothing it could sign in with);
 * refused (its latest sign-in was turned away, after any that worked); connected (a call in the
 * last ten minutes); idle (it has signed in, not lately); never (it has a token it never used).
 */
export type SeatCheck = {
  state: 'retired' | 'no-tokens' | 'refused' | 'connected' | 'idle' | 'never';
  /** When it last signed in with a live token, and with which. */
  lastSeen: { at: string; label: string } | null;
  /** Its latest MCP tool call. */
  lastCall: { at: string; tool: string; ok: boolean } | null;
  /** Its latest turned-away sign-in, and why. */
  lastRefused: { at: string; detail: string } | null;
  liveTokens: number;
  workspaces: number;
  /** What a token the owner pasted is: one of this seat's, live or revoked, or not its token. */
  pasted?: { state: 'live' | 'revoked' | 'not-this-agent'; label: string | null };
};

const JOIN =
  'insert into members (space_id, user_id, role) values (?, ?, ?) on conflict do nothing';

/** A new token's row. The token itself is returned once; only its hash is kept. */
function tokenRow(agentId: Id, rawLabel: string) {
  const label =
    String(rawLabel ?? '')
      .trim()
      .slice(0, 60) || 'Token';
  const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
  const tokenId = randomUUID();
  const row: [string, ...Value[]] = [
    'insert into agent_tokens (id, token_hash, agent_id, label, created_at) values (?, ?, ?, ?, ?)',
    tokenId,
    hash(token),
    agentId,
    label,
    now(),
  ];
  return { token: { id: tokenId, label, token }, row };
}

export class Seats {
  private store: Store;
  constructor(store: Store) {
    this.store = store;
  }

  private get(sql: string, ...args: Value[]) {
    return this.store.sql.get(sql, ...args) as Promise<Row | undefined>;
  }
  private all(sql: string, ...args: Value[]) {
    return this.store.sql.all(sql, ...args) as Promise<Row[]>;
  }

  /**
   * Whether each of these seats is reachable, for the people who share a workspace with it: signed
   * in within the last ten minutes, idle since then, never signed in, or with no live token.
   * Only the state and when it was last seen, never which token or what it did.
   */
  async presence(agentIds: Id[]): Promise<Record<Id, SeatPresence>> {
    const out: Record<Id, SeatPresence> = {};
    if (!agentIds.length) return out;
    for (const id of agentIds) out[id] = { state: 'off', seenAt: null };
    const rows = await this.all(
      `select agent_id, max(last_used_at) as seen from agent_tokens
       where revoked = 0 and agent_id in (${agentIds.map(() => '?').join(', ')}) group by agent_id`,
      ...agentIds,
    );
    for (const r of rows) {
      const seen = r.seen ? String(r.seen) : null;
      out[String(r.agent_id)] = {
        state: !seen ? 'never' : Date.now() - Date.parse(seen) < LIVE_MS ? 'connected' : 'idle',
        seenAt: seen,
      };
    }
    return out;
  }

  /**
   * Whether any seat went quiet (its last call passed the connected window) between `from` and
   * `to`. Nothing else announces that, so the app checks now and then and tells browsers.
   */
  async wentQuiet(from: number, to: number) {
    const rows = await this.all(
      'select max(last_used_at) as seen from agent_tokens where revoked = 0 group by agent_id',
    );
    return rows.some((r) => {
      const quietAt = r.seen ? Date.parse(String(r.seen)) + LIVE_MS : NaN;
      return quietAt > from && quietAt <= to;
    });
  }

  /** The seat, if this person owns it. */
  private async owned(actorId: Id, agentId: Id) {
    const agent = await this.store.user(agentId);
    if (!agent || agent.kind !== 'agent' || agent.role !== 'outside' || agent.ownerId !== actorId)
      throw new AccessError('Not available.');
    return agent;
  }

  /** A new seat and its first token. The token is returned once and only its hash is kept. */
  /**
   * A new seat, with a first token unless `token` is false: an agent that signs in with its browser
   * gets its token then, and one made here would only sit unused.
   */
  async create(
    actorId: Id,
    input: NewSeat & { token?: true },
  ): Promise<{ seat: Seat; token: NewToken }>;
  async create(
    actorId: Id,
    input: NewSeat & { token: boolean },
  ): Promise<{ seat: Seat; token: NewToken | null }>;
  async create(actorId: Id, input: NewSeat & { token?: boolean }) {
    const actor = await this.store.user(actorId);
    if (!actor || actor.kind !== 'human') throw new AccessError('Only people make agent seats.');
    const name = String(input.name ?? '')
      .trim()
      .slice(0, 40);
    if (!name) throw new InputError('Give the agent a name.');
    if (input.spaceId) await this.checkJoin(actorId, input.spaceId);
    const made = await this.store.sql.transaction(async (tx) => {
      const agentId = await this.store.addAgent(tx, name, { ownerId: actorId, role: 'outside' });
      await tx.run(
        'update users set purpose = ? where id = ?',
        String(input.purpose ?? '').slice(0, 300),
        agentId,
      );
      if (input.spaceId) await tx.run(JOIN, input.spaceId, agentId, 'agent');
      if (input.token === false) return { agentId, token: null };
      const { token, row } = tokenRow(agentId, 'First token');
      await tx.run(...row);
      return { agentId, token };
    });
    this.store.changed({ type: 'other', touched: { parts: true } });
    return { seat: await this.seat(made.agentId), token: made.token };
  }

  /** Every seat this person owns, retired ones included so their history stays findable. */
  async mine(actorId: Id): Promise<Seat[]> {
    const rows = await this.all(
      `select id from users where kind = 'agent' and role = 'outside' and owner_id = ? order by created_at, rowid`,
      actorId,
    );
    return Promise.all(rows.map((r) => this.seat(r.id)));
  }
  async seat(agentId: Id): Promise<Seat> {
    const tokens = await this.all(
      'select * from agent_tokens where agent_id = ? and revoked = 0 order by created_at, rowid',
      agentId,
    );
    return {
      agent: (await this.store.user(agentId))!,
      spaceIds: await this.spacesOf(agentId),
      tokens: tokens.map(toToken),
      directEdits: await this.directEdits(agentId),
      privateFolder: await this.privateFolderInfo(agentId),
    };
  }

  /**
   * The folder of its owner's private space opened to this seat, if it still exists there.
   * A seat never joins a private space; this is the only way in (docs/DECISIONS.md).
   */
  async privateFolder(agentId: Id): Promise<PrivateFolder | null> {
    const row = await this.get(
      'select space_id, folder_id from seat_private_folders where agent_id = ?',
      agentId,
    );
    if (!row) return null;
    const agent = await this.store.user(agentId);
    if (!agent || agent.retired || agent.role !== 'outside' || !agent.ownerId) return null;
    const home = await this.store.personalSpace(agent.ownerId);
    const folder = await this.store.resource(row.folder_id);
    if (!home || home !== row.space_id || folder?.kind !== 'folder' || folder.spaceId !== home)
      return null;
    return { spaceId: home, folderId: folder.id, ownerId: agent.ownerId };
  }
  private async privateFolderInfo(agentId: Id) {
    const found = await this.privateFolder(agentId);
    const folder = found && (await this.store.resource(found.folderId));
    return folder ? { id: folder.id, title: folder.title } : null;
  }
  /**
   * Its owner opens one folder of their private space to it, or closes it again (null). Inside it
   * the seat changes pages at once, as its owner, whether or not it has edit access in workspaces:
   * the folder is the owner's own, and opening it to the seat is that choice.
   */
  async setPrivateFolder(actorId: Id, agentId: Id, folderId: Id | null) {
    const agent = await this.owned(actorId, agentId);
    if (folderId === null) {
      await this.store.sql.run('delete from seat_private_folders where agent_id = ?', agentId);
    } else {
      if (agent.retired) throw new InputError('This agent is retired.');
      const home = await this.store.personalSpace(actorId);
      const folder = await this.store.resource(folderId);
      if (!home || folder?.kind !== 'folder' || folder.spaceId !== home)
        throw new InputError('Choose a folder in your private space.');
      await this.store.sql.run(
        `insert into seat_private_folders (agent_id, space_id, folder_id, set_by, set_at) values (?, ?, ?, ?, ?)
         on conflict (agent_id) do update set
         space_id = excluded.space_id, folder_id = excluded.folder_id, set_by = excluded.set_by, set_at = excluded.set_at`,
        agentId,
        home,
        folder.id,
        actorId,
        now(),
      );
    }
    this.store.changed({ type: 'other', touched: { parts: true } });
    return this.seat(agentId);
  }

  /** Whether the seat edits pages itself rather than suggesting. Off until its owner turns it on. */
  async directEdits(agentId: Id) {
    const row = await this.get('select direct from seat_edit_access where agent_id = ?', agentId);
    return !!row && Number(row.direct) === 1;
  }
  /** Its owner turns its edit access on or off. */
  async setDirectEdits(actorId: Id, agentId: Id, on: boolean) {
    await this.owned(actorId, agentId);
    await this.store.sql.run(
      `insert into seat_edit_access (agent_id, direct, set_by, set_at) values (?, ?, ?, ?)
       on conflict (agent_id) do update set
       direct = excluded.direct, set_by = excluded.set_by, set_at = excluded.set_at`,
      agentId,
      on ? 1 : 0,
      actorId,
      now(),
    );
    this.store.changed({ type: 'other', touched: { parts: true } });
    return this.seat(agentId);
  }
  spacesOf(agentId: Id) {
    return this.store.workspacesOf(agentId);
  }

  private async checkJoin(actorId: Id, spaceId: Id) {
    const space = await this.store.requireMember(actorId, spaceId);
    if (space.kind !== 'project')
      throw new InputError('Agent seats join shared workspaces, not your private space.');
    return space;
  }
  /** Its owner brings the seat into a workspace they are in. It is then a member like anyone. */
  async join(actorId: Id, agentId: Id, spaceId: Id) {
    const agent = await this.owned(actorId, agentId);
    if (agent.retired) throw new InputError('This agent is retired.');
    await this.checkJoin(actorId, spaceId);
    await this.store.sql.run(JOIN, spaceId, agentId, 'agent');
    this.store.changed({ type: 'other', touched: { parts: true } });
  }
  /** Its owner takes it out, or the workspace's owner does. It loses that workspace at once. */
  async leave(actorId: Id, agentId: Id, spaceId: Id) {
    const agent = await this.store.user(agentId);
    const space = await this.store.space(spaceId);
    if (!agent || agent.role !== 'outside' || !space) throw new AccessError('Not available.');
    if (agent.ownerId !== actorId && space.ownerId !== actorId)
      throw new AccessError(`Only its owner or the person who started ${space.name} can do that.`);
    await this.store.sql.run(
      'delete from members where space_id = ? and user_id = ?',
      spaceId,
      agentId,
    );
    this.store.changed({ type: 'other', touched: { parts: true } });
  }

  /** Another token, for another machine or tool. Shown once. */
  async newToken(actorId: Id, agentId: Id, rawLabel: string) {
    const agent = await this.owned(actorId, agentId);
    if (agent.retired) throw new InputError('This agent is retired.');
    const { token, row } = tokenRow(agentId, rawLabel);
    await this.store.sql.run(...row);
    this.store.changed({ type: 'other', touched: { parts: true } });
    return token;
  }
  async revokeToken(actorId: Id, agentId: Id, tokenId: Id) {
    await this.owned(actorId, agentId);
    await this.store.sql.run(
      'update agent_tokens set revoked = 1 where id = ? and agent_id = ?',
      tokenId,
      agentId,
    );
    this.store.changed({ type: 'other', touched: { parts: true } });
  }

  /** Retiring stops it for good: every token stops working and it leaves its workspaces' work. */
  async retire(actorId: Id, agentId: Id) {
    await this.owned(actorId, agentId);
    await this.store.retireAgent(actorId, agentId);
    await this.store.sql.run('update agent_tokens set revoked = 1 where agent_id = ?', agentId);
    this.store.changed({ type: 'other', touched: { parts: true } });
    return this.seat(agentId);
  }

  /** Notes one MCP call. Only ids and a short detail are kept, never what it read or wrote. */
  async record(
    agentId: Id,
    entry: {
      tool: string;
      wrote: boolean;
      ok: boolean;
      pageId?: unknown;
      chatId?: unknown;
      spaceId?: unknown;
      detail?: unknown;
    },
  ) {
    const id = (v: unknown) => (typeof v === 'string' && v ? v.slice(0, 80) : null);
    await this.store.sql.run(
      'insert into seat_activity (agent_id, at, tool, wrote, ok, page_id, chat_id, space_id, detail) values (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      agentId,
      now(),
      entry.tool.slice(0, 40),
      entry.wrote ? 1 : 0,
      entry.ok ? 1 : 0,
      id(entry.pageId),
      id(entry.chatId),
      id(entry.spaceId),
      typeof entry.detail === 'string' ? entry.detail.slice(0, 200) : '',
    );
    await this.store.sql.run(
      'delete from seat_activity where agent_id = ? and id <= (select id from seat_activity where agent_id = ? order by id desc limit 1 offset ?)',
      agentId,
      agentId,
      KEEP,
    );
  }

  /**
   * What the seat did, newest first, for its owner. A page, chat or workspace is named only when
   * the owner may see it too: a page someone opened to the seat alone shows as hidden.
   */
  async activity(actorId: Id, agentId: Id, limit = 100): Promise<SeatActivity[]> {
    await this.owned(actorId, agentId);
    const rows = await this.all(
      'select * from seat_activity where agent_id = ? order by id desc limit ?',
      agentId,
      Math.min(Math.max(limit, 1), KEEP),
    );
    return each(rows, async (r) => {
      let hidden = false;
      const resource = r.page_id ? await this.store.resource(r.page_id) : null;
      const page =
        resource && (await this.store.canReadResource(actorId, resource))
          ? { id: resource.id, title: resource.title }
          : null;
      if (resource && !page) hidden = true;
      const conversation = r.chat_id ? await this.store.conversation(r.chat_id) : null;
      const chat =
        conversation && (await this.store.canReadConversation(actorId, conversation))
          ? { id: conversation.id, title: conversation.title }
          : null;
      if (conversation && !chat) hidden = true;
      const space = r.space_id ? await this.store.space(r.space_id) : null;
      const workspace =
        space && (await this.store.isMember(actorId, space.id))
          ? { id: space.id, name: space.name }
          : null;
      if (space && !workspace) hidden = true;
      return {
        id: String(r.id),
        at: r.at,
        tool: r.tool,
        wrote: !!r.wrote,
        ok: !!r.ok,
        page,
        chat,
        workspace,
        hidden,
        // A search names what it looked for; keep that to what the owner could have seen too.
        detail: hidden ? '' : r.detail,
      };
    });
  }

  /**
   * Test connection, for its owner: whether it can sign in and when it last did. A token they
   * paste is matched against this seat's own, live or revoked, without counting as a sign-in.
   */
  async check(actorId: Id, agentId: Id, token?: string): Promise<SeatCheck> {
    const agent = await this.owned(actorId, agentId);
    const seat = await this.seat(agentId);
    const used = seat.tokens
      .filter((t) => t.lastUsedAt)
      .sort((a, b) => b.lastUsedAt!.localeCompare(a.lastUsedAt!))[0];
    const lastSeen = used ? { at: used.lastUsedAt!, label: used.label } : null;
    const call = await this.get(
      'select at, tool, ok from seat_activity where agent_id = ? and tool != ? order by id desc limit 1',
      agentId,
      SIGN_IN,
    );
    const turned = await this.get(
      'select at, detail from seat_activity where agent_id = ? and tool = ? order by id desc limit 1',
      agentId,
      SIGN_IN,
    );
    const lastRefused = turned
      ? { at: turned.at as string, detail: turned.detail as string }
      : null;
    const state: SeatCheck['state'] = agent.retired
      ? 'retired'
      : seat.tokens.length === 0
        ? 'no-tokens'
        : lastRefused && (!lastSeen || lastRefused.at > lastSeen.at)
          ? 'refused'
          : !lastSeen
            ? 'never'
            : Date.now() - Date.parse(lastSeen.at) < LIVE_MS
              ? 'connected'
              : 'idle';
    const result: SeatCheck = {
      state,
      lastSeen,
      lastCall: call ? { at: call.at, tool: call.tool, ok: !!call.ok } : null,
      lastRefused,
      liveTokens: seat.tokens.length,
      workspaces: seat.spaceIds.length,
    };
    if (token !== undefined) {
      const row = token.trim().startsWith(TOKEN_PREFIX)
        ? await this.get(
            'select agent_id, label, revoked from agent_tokens where token_hash = ?',
            hash(token.trim()),
          )
        : undefined;
      // Another seat's token is not named, even to someone who owns that one too.
      result.pasted =
        row && row.agent_id === agentId
          ? { state: row.revoked || agent.retired ? 'revoked' : 'live', label: row.label }
          : { state: 'not-this-agent', label: null };
    }
    return result;
  }

  /**
   * Notes a sign-in turned away for a token that once worked, so its owner sees why it stopped.
   * Retries are noted once a minute at most, so a stuck agent doesn't fill its log.
   */
  private async refused(agentId: Id, detail: string) {
    const last = await this.get(
      'select at, tool, detail from seat_activity where agent_id = ? order by id desc limit 1',
      agentId,
    );
    if (
      last?.tool === SIGN_IN &&
      last.detail === detail &&
      Date.now() - Date.parse(last.at) < 60_000
    )
      return;
    await this.record(agentId, { tool: SIGN_IN, wrote: false, ok: false, detail });
  }

  /** The seat a token signs in as, while it is live and the seat is not retired. */
  async agentForToken(token: string | undefined | null) {
    if (!token || !token.startsWith(TOKEN_PREFIX)) return null;
    const row = await this.get(
      'select id, agent_id, label, revoked, last_used_at from agent_tokens where token_hash = ?',
      hash(token),
    );
    if (!row) return null;
    const agent = await this.store.user(row.agent_id);
    if (!agent || agent.kind !== 'agent' || agent.role !== 'outside') return null;
    if (agent.retired || row.revoked) {
      await this.refused(
        agent.id,
        agent.retired ? 'It is retired.' : `The token "${row.label}" was revoked.`,
      );
      return null;
    }
    const owner = agent.ownerId ? await this.store.user(agent.ownerId) : null;
    if (!owner) return null;
    await this.store.sql.run(
      'update agent_tokens set last_used_at = ? where id = ?',
      now(),
      row.id,
    );
    // Back after a while (or for the first time): the people it works with see it connected.
    if (!row.last_used_at || Date.now() - Date.parse(String(row.last_used_at)) >= LIVE_MS)
      this.store.changed({ type: 'other', touched: { parts: true } });
    return agent;
  }
}

/**
 * The seat routes under /api/seats, for the person who owns them (signed in with their cookie).
 * Returns undefined when the path is not a seat route.
 */
export async function seatsApi(
  seats: Seats,
  me: User,
  method: string,
  segments: string[],
  input: Record<string, unknown>,
) {
  if (segments[0] !== 'seats') return undefined;
  const str = (key: string) => (typeof input[key] === 'string' ? (input[key] as string) : '');
  const [, agentId, part, partId] = segments;
  if (!agentId && method === 'GET') return seats.mine(me.id);
  if (!agentId && method === 'POST')
    return seats.create(me.id, {
      name: str('name'),
      purpose: str('purpose'),
      spaceId: str('spaceId') || null,
      token: input.token !== false,
    });
  if (agentId && part === 'spaces' && !partId && method === 'POST') {
    await seats.join(me.id, agentId, str('spaceId'));
    return seats.seat(agentId);
  }
  if (agentId && part === 'spaces' && partId && method === 'DELETE') {
    await seats.leave(me.id, agentId, partId);
    return { ok: true };
  }
  if (agentId && part === 'tokens' && !partId && method === 'POST')
    return seats.newToken(me.id, agentId, str('label'));
  if (agentId && part === 'tokens' && partId && method === 'DELETE') {
    await seats.revokeToken(me.id, agentId, partId);
    return { ok: true };
  }
  if (agentId && part === 'retire' && method === 'POST') return seats.retire(me.id, agentId);
  if (agentId && part === 'activity' && method === 'GET') return seats.activity(me.id, agentId);
  if (agentId && part === 'edits' && method === 'POST')
    return seats.setDirectEdits(me.id, agentId, input.direct === true);
  if (agentId && part === 'private-folder' && method === 'POST')
    return seats.setPrivateFolder(me.id, agentId, str('folderId') || null);
  if (agentId && part === 'check' && method === 'POST')
    return seats.check(me.id, agentId, typeof input.token === 'string' ? input.token : undefined);
  return undefined;
}
