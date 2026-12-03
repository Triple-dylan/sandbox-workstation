import { randomBytes, randomUUID } from 'node:crypto';
import { AccessError, InputError, type Store } from '../store.ts';
import { catalogEntry, type McpAuth } from '../../shared/mcpCatalog.ts';
import type { Id, McpRegistryHit, McpServerInfo } from '../../shared/types.ts';
import type { ToolBox, ToolSpec } from '../agents/runtime.ts';
import {
  authorizeUrl,
  discover,
  exchange,
  McpProblem,
  McpSession,
  NeedsSignIn,
  pkce,
  publicNet,
  refresh,
  register,
  type AuthPlan,
  type Client,
  type McpTool,
  type Net,
} from './client.ts';

/** How often every added server is asked for its tools again, to keep its health current. */
const CHECK_EVERY_MS = 10 * 60_000;
const SIGN_IN_TTL_MS = 10 * 60_000;
const REGISTRY = 'https://registry.modelcontextprotocol.io/v0.1/servers';

type Row = Record<string, unknown>;
type Pending = {
  userId: Id;
  spaceId: Id;
  url: string;
  name: string;
  catalogId: string | null;
  plan: AuthPlan;
  client: Client;
  verifier: string;
  redirect: string;
  at: number;
};

/** Most tools one answer is offered, across every server in the workspace. */
const MAX_TOOLS = 64;
/** What a tool says back is cut to this many characters before the model reads it. */
const MAX_RESULT = 8000;

const hostName = (url: string) => new URL(url).hostname.replace(/^(www|mcp|api)\./, '');

/**
 * MCP servers added to a workspace, so its agents can use their tools. Anyone in a workspace can
 * add one; it signs in as the person who added it, and the list says whose account it uses. The
 * person who added it or the workspace owner can take it out. Each server is asked for its tools
 * when it is added and every ten minutes, which is its health: ready, needs signing in again, or
 * not answering, with the reason.
 */
export class McpServers {
  private store: Store;
  private net: Net;
  private pending = new Map<string, Pending>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private registryCache = new Map<string, { at: number; hits: McpRegistryHit[] }>();

  constructor(store: Store, net: Net = publicNet, options: { checkEvery?: number } = {}) {
    this.store = store;
    this.net = net;
    const every = options.checkEvery ?? CHECK_EVERY_MS;
    if (every > 0) this.timer = setInterval(() => void this.checkAll(), every);
  }
  close() {
    if (this.timer) clearInterval(this.timer);
  }

  /** The servers in every workspace this person is in. Never any key or token. */
  async info(userId: Id): Promise<McpServerInfo[]> {
    const rows = await this.store.sql.all(
      `select s.* from mcp_servers s join members m on m.space_id = s.space_id
       where m.user_id = ? order by s.added_at`,
      userId,
    );
    return rows.map((r) => this.describe(r));
  }

  private describe(r: Row): McpServerInfo {
    const tools = r.tools ? (JSON.parse(String(r.tools)) as McpTool[]) : [];
    return {
      id: String(r.id),
      spaceId: String(r.space_id),
      catalogId: r.catalog_id ? String(r.catalog_id) : null,
      name: String(r.name),
      url: String(r.url),
      auth: String(r.auth) as McpAuth,
      addedBy: String(r.added_by),
      addedAt: String(r.added_at),
      status: String(r.status) as McpServerInfo['status'],
      error: r.error ? String(r.error) : null,
      checkedAt: r.checked_at ? String(r.checked_at) : null,
      tools: tools.map((t) => ({
        name: t.name,
        ...(t.title ? { title: t.title } : {}),
        readOnly: t.readOnly,
      })),
    };
  }

  private async member(userId: Id, spaceId: Id) {
    const space = await this.store.space(spaceId);
    if (!space || !(await this.store.isMember(userId, spaceId)))
      throw new AccessError('Not available.');
    if ((await this.store.user(userId))?.kind === 'agent')
      throw new AccessError('Agents cannot add MCP servers.');
    return space;
  }
  private async row(id: Id) {
    return (await this.store.sql.get('select * from mcp_servers where id = ?', id)) ?? null;
  }

  /**
   * Adds a server from the catalog, the registry or by address. One that needs no sign-in, or is
   * given a key, is added at once. One that signs in through the service is added when the person
   * comes back from its sign-in page: the answer is then where to send them.
   */
  async add(
    userId: Id,
    input: { spaceId: Id; catalogId?: string; url?: string; name?: string; key?: string },
    redirect: string,
  ): Promise<{ added: McpServerInfo } | { signIn: string }> {
    await this.member(userId, input.spaceId);
    const entry = catalogEntry(input.catalogId);
    const url = entry?.url ?? cleanUrl(input.url ?? '', !!this.net.insecure);
    const key = input.key?.trim() || null;
    if (entry?.auth === 'key' && !key) throw new InputError(`Paste a ${entry.key!.label} first.`);
    const session = new McpSession(this.net, url, key);
    try {
      const tools = await session.tools();
      const name =
        entry?.name ?? (input.name?.trim() || session.serverName || hostName(url)).slice(0, 60);
      const id = await this.save({
        spaceId: input.spaceId,
        userId,
        url,
        name,
        catalogId: entry?.id ?? null,
        auth: key ? 'key' : 'none',
        secrets: { access: key },
        tools,
      });
      return { added: this.describe((await this.row(id))!) };
    } catch (error) {
      if (!(error instanceof NeedsSignIn)) throw plain(error);
      if (key) throw new InputError('It did not accept that key. Check it and paste it again.');
      if (entry?.auth === 'key') throw new InputError(`Paste a ${entry.key!.label} first.`);
      const plan = await discover(this.net, url, error).catch((e) => {
        throw plain(e);
      });
      const client = await register(this.net, plan, redirect).catch((e) => {
        throw plain(e);
      });
      const { verifier, challenge } = pkce();
      const state = randomBytes(16).toString('hex');
      for (const [k, v] of this.pending)
        if (Date.now() - v.at > SIGN_IN_TTL_MS) this.pending.delete(k);
      this.pending.set(state, {
        userId,
        spaceId: input.spaceId,
        url,
        name: entry?.name ?? (input.name?.trim() || hostName(url)).slice(0, 60),
        catalogId: entry?.id ?? null,
        plan,
        client,
        verifier,
        redirect,
        at: Date.now(),
      });
      return { signIn: authorizeUrl(plan, client, { redirect, state, challenge }) };
    }
  }

  /** Back from the service's sign-in page: the server is added, signed in as this person. */
  async finish(userId: Id, input: { code: string; state: string; error?: string }) {
    const started = this.pending.get(input.state);
    this.pending.delete(input.state);
    if (!started || started.userId !== userId || Date.now() - started.at > SIGN_IN_TTL_MS)
      throw new AccessError('That sign-in has expired. Add the server again.');
    if (input.error) throw new InputError('Sign-in was cancelled.');
    await this.member(userId, started.spaceId);
    const tokens = await exchange(this.net, started.plan, started.client, {
      code: input.code,
      verifier: started.verifier,
      redirect: started.redirect,
    }).catch((e) => {
      throw plain(e);
    });
    let tools: McpTool[] = [];
    let problem: string | null = null;
    try {
      tools = await new McpSession(this.net, started.url, tokens.access).tools();
    } catch (error) {
      problem = plain(error).message;
    }
    const id = await this.save({
      spaceId: started.spaceId,
      userId,
      url: started.url,
      name: started.name,
      catalogId: started.catalogId,
      auth: 'oauth',
      secrets: {
        access: tokens.access,
        refresh: tokens.refresh,
        expiresAt: tokens.expiresAt,
        clientId: started.client.clientId,
        clientSecret: started.client.clientSecret,
        tokenEndpoint: started.plan.tokenEndpoint,
        resource: started.plan.resource,
      },
      tools,
      problem,
    });
    return { spaceId: started.spaceId, name: started.name, id };
  }

  /** Signs in again to a server whose sign-in ran out, keeping its place in the list. */
  async reconnect(userId: Id, id: Id, redirect: string) {
    const r = await this.row(id);
    if (!r) throw new InputError('That server is no longer added.');
    await this.member(userId, String(r.space_id));
    if (r.auth !== 'oauth') throw new InputError('Remove it and add it again with a new key.');
    return this.add(
      userId,
      {
        spaceId: String(r.space_id),
        ...(r.catalog_id ? { catalogId: String(r.catalog_id) } : { url: String(r.url) }),
        name: String(r.name),
      },
      redirect,
    );
  }

  private async save(input: {
    spaceId: Id;
    userId: Id;
    url: string;
    name: string;
    catalogId: string | null;
    auth: McpAuth;
    secrets: {
      access: string | null;
      refresh?: string | null;
      expiresAt?: number | null;
      clientId?: string;
      clientSecret?: string | null;
      tokenEndpoint?: string;
      resource?: string;
    };
    tools: McpTool[];
    problem?: string | null;
  }) {
    const now = new Date().toISOString();
    const s = input.secrets;
    const existing = await this.store.sql.get(
      'select id from mcp_servers where space_id = ? and url = ?',
      input.spaceId,
      input.url,
    );
    const id = existing ? String(existing.id) : randomUUID();
    const values = [
      input.catalogId,
      input.name,
      input.auth,
      input.userId,
      now,
      s.access,
      s.refresh ?? null,
      s.expiresAt ?? null,
      s.clientId ?? null,
      s.clientSecret ?? null,
      s.tokenEndpoint ?? null,
      s.resource ?? null,
      input.problem ? 'failing' : 'ready',
      input.problem ?? null,
      JSON.stringify(input.tools),
      now,
    ];
    if (existing)
      await this.store.sql.run(
        `update mcp_servers set catalog_id = ?, name = ?, auth = ?, added_by = ?, added_at = ?,
           access = ?, refresh = ?, expires_at = ?, client_id = ?, client_secret = ?,
           token_endpoint = ?, resource = ?, status = ?, error = ?, tools = ?, checked_at = ?
         where id = ?`,
        ...values,
        id,
      );
    else
      await this.store.sql.run(
        `insert into mcp_servers (id, space_id, url, catalog_id, name, auth, added_by, added_at,
           access, refresh, expires_at, client_id, client_secret, token_endpoint, resource,
           status, error, tools, checked_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.spaceId,
        input.url,
        ...values,
      );
    this.store.changed();
    return id;
  }

  /** Takes a server out of its workspace, with whatever sign-in it held. */
  async remove(userId: Id, id: Id) {
    const r = await this.row(id);
    if (!r) return;
    const space = await this.member(userId, String(r.space_id));
    if (r.added_by !== userId && space.ownerId !== userId)
      throw new AccessError('Only the person who added it or the workspace owner can remove it.');
    await this.store.sql.run('delete from mcp_servers where id = ?', id);
    this.store.changed();
  }

  /** A token that works now: refreshed first when it has run out and a refresh token is kept. */
  private async token(r: Row): Promise<string | null> {
    const access = r.access ? String(r.access) : null;
    if (r.auth !== 'oauth' || !r.refresh || !r.expires_at) return access;
    if (Number(r.expires_at) - Date.now() > 60_000) return access;
    const tokens = await refresh(
      this.net,
      { tokenEndpoint: String(r.token_endpoint), resource: String(r.resource) },
      {
        clientId: String(r.client_id),
        clientSecret: r.client_secret ? String(r.client_secret) : null,
      },
      String(r.refresh),
    );
    await this.store.sql.run(
      'update mcp_servers set access = ?, refresh = ?, expires_at = ? where id = ?',
      tokens.access,
      tokens.refresh ?? String(r.refresh),
      tokens.expiresAt,
      String(r.id),
    );
    return tokens.access;
  }

  /** Asks one server for its tools now and records how that went. */
  async check(userId: Id | null, id: Id) {
    const r = await this.row(id);
    if (!r) throw new InputError('That server is no longer added.');
    if (userId) await this.member(userId, String(r.space_id));
    let status: McpServerInfo['status'] = 'ready';
    let error: string | null = null;
    let tools: McpTool[] | null = null;
    try {
      tools = await new McpSession(this.net, String(r.url), await this.token(r)).tools();
    } catch (e) {
      if (e instanceof NeedsSignIn || /expired|sign in again/i.test((e as Error).message)) {
        status = 'sign-in';
        error =
          r.auth === 'key'
            ? 'It no longer accepts its key. Remove it and add it with a new one.'
            : 'Its sign-in ran out. Sign in again.';
      } else {
        status = 'failing';
        error = plain(e).message;
      }
    }
    await this.store.sql.run(
      `update mcp_servers set status = ?, error = ?, checked_at = ?${tools ? ', tools = ?' : ''} where id = ?`,
      status,
      error,
      new Date().toISOString(),
      ...(tools ? [JSON.stringify(tools)] : []),
      id,
    );
    this.store.changed();
    return this.describe((await this.row(id))!);
  }

  async checkAll() {
    const rows = await this.store.sql.all('select id from mcp_servers');
    for (const r of rows) await this.check(null, String(r.id)).catch(() => undefined);
  }

  /**
   * The tools a workspace's agents may call while they answer: from servers that are working, and
   * only those their server marks as changing nothing. Each runs as whoever added the server.
   */
  async toolbox(spaceId: Id): Promise<ToolBox | null> {
    const rows = await this.store.sql.all(
      `select * from mcp_servers where space_id = ? and status = 'ready' order by added_at`,
      spaceId,
    );
    const specs: ToolSpec[] = [];
    const where = new Map<string, { id: string; tool: string }>();
    for (const r of rows) {
      const slug =
        String(r.name)
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '_')
          .replace(/^_|_$/g, '')
          .slice(0, 20) || 'server';
      for (const t of (JSON.parse(String(r.tools ?? '[]')) as McpTool[]).filter(
        (t) => t.readOnly,
      )) {
        if (specs.length >= MAX_TOOLS) break;
        let name = `${slug}__${t.name}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
        while (where.has(name)) name = `${name.slice(0, 60)}_${where.size}`;
        where.set(name, { id: String(r.id), tool: t.name });
        const { $schema: _drop, ...schema } = (
          t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : {}
        ) as Record<string, unknown>;
        specs.push({
          name,
          server: String(r.name),
          description: `${String(r.name)}: ${t.title ?? t.name}. ${t.description ?? ''}`.slice(
            0,
            1000,
          ),
          parameters: { type: 'object', properties: {}, ...schema },
        });
      }
    }
    if (!specs.length) return null;
    const sessions = new Map<string, McpSession>();
    return {
      tools: specs,
      call: async (name, args) => {
        const target = where.get(name);
        if (!target) return 'There is no tool by that name.';
        try {
          const r = await this.row(target.id);
          if (!r) return 'That service was removed from the workspace.';
          let session = sessions.get(target.id);
          if (!session) {
            session = new McpSession(this.net, String(r.url), await this.token(r));
            sessions.set(target.id, session);
          }
          const out = await session.callTool(target.tool, args);
          const text = (Array.isArray(out.content) ? out.content : [])
            .map((c: Record<string, unknown>) =>
              c.type === 'text'
                ? String(c.text)
                : c.type === 'resource'
                  ? JSON.stringify(c.resource)
                  : `[${String(c.type)}]`,
            )
            .join('\n')
            .trim();
          const said =
            text ||
            (out.structuredContent
              ? JSON.stringify(out.structuredContent)
              : 'It returned nothing.');
          const cut = said.length > MAX_RESULT ? `${said.slice(0, MAX_RESULT)}\n[cut short]` : said;
          return out.isError ? `The tool reported a problem: ${cut}` : cut;
        } catch (error) {
          if (error instanceof NeedsSignIn) {
            await this.check(null, target.id).catch(() => undefined);
            return 'That service needs signing in again; say so.';
          }
          return `It did not work: ${plain(error).message}`;
        }
      },
    };
  }

  /**
   * Servers in the public MCP Registry that Sandbox can reach over the web (a Streamable HTTP
   * address), for a search. The registry is a public list; it does not vouch for any of them.
   */
  async registry(query: string): Promise<McpRegistryHit[]> {
    const q = query.trim().slice(0, 80);
    const cached = this.registryCache.get(q);
    if (cached && Date.now() - cached.at < 10 * 60_000) return cached.hits;
    const u = new URL(REGISTRY);
    u.searchParams.set('limit', '40');
    u.searchParams.set('version', 'latest');
    if (q) u.searchParams.set('search', q);
    let body: Record<string, any>;
    try {
      const res = await this.net.fetch(u, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(String(res.status));
      body = (await res.json()) as Record<string, any>;
    } catch {
      throw new InputError('The MCP Registry did not answer. Try again in a moment.');
    }
    const hits: McpRegistryHit[] = [];
    const seen = new Set<string>();
    for (const item of body.servers ?? []) {
      const s = item.server ?? {};
      const remote = (s.remotes ?? []).find(
        (r: any) =>
          r?.type === 'streamable-http' &&
          typeof r.url === 'string' &&
          r.url.startsWith('https://') &&
          !/\{[^}]+\}/.test(r.url) &&
          !(r.headers ?? []).some((h: any) => h?.isRequired),
      );
      if (!remote || seen.has(remote.url)) continue;
      seen.add(remote.url);
      hits.push({
        name: String(
          s.title ||
            String(s.name ?? '')
              .split('/')
              .pop() ||
            hostName(remote.url),
        ),
        id: String(s.name ?? remote.url),
        says: String(s.description ?? '').slice(0, 200),
        url: String(remote.url),
        site: typeof s.websiteUrl === 'string' ? s.websiteUrl : null,
      });
    }
    this.registryCache.set(q, { at: Date.now(), hits });
    return hits;
  }
}

/** An address someone typed: https only, no credentials in it. */
function cleanUrl(raw: string, insecure: boolean) {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new InputError('Paste the server’s address, starting with https://');
  }
  if (u.protocol !== 'https:' && !(insecure && u.protocol === 'http:'))
    throw new InputError('Only https addresses can be added.');
  if (u.username || u.password) throw new InputError('Leave the sign-in out of the address.');
  u.hash = '';
  return u.toString();
}

function plain(error: unknown) {
  if (error instanceof InputError || error instanceof AccessError) return error;
  if (error instanceof McpProblem) return new InputError(error.message);
  if (error instanceof SyntaxError)
    return new InputError('It answered with something that is not MCP.');
  return new InputError((error as Error)?.message || 'It did not work.');
}
