import { createHash, randomBytes } from 'node:crypto';
import { mayVisit } from '../browser/guard.ts';

/**
 * Sandbox as an MCP client: the few calls it makes to an outside MCP server (Streamable HTTP), and
 * the sign-in the MCP spec describes for one that needs it (protected-resource metadata, the
 * authorization server's metadata, dynamic client registration, PKCE, refresh). Nothing here
 * stores anything; `index.ts` keeps what comes back.
 */

export type Fetch = typeof fetch;
export type Net = {
  fetch: Fetch;
  /** Whether an address may be reached. Off by default for this machine and private networks. */
  mayReach: (url: string) => Promise<boolean>;
  /** Tests only: plain http addresses may be added. */
  insecure?: boolean;
};
export const publicNet: Net = { fetch, mayReach: (url) => mayVisit(url) };

const PROTOCOL = '2025-06-18';
const TIMEOUT_MS = 20_000;
type Json = Record<string, any>;

/** The server answered that it needs (another) sign-in. */
export class NeedsSignIn extends Error {
  /** Where the server's sign-in metadata lives, from its WWW-Authenticate header. */
  readonly metadata: string | null;
  readonly scope: string | null;
  constructor(header: string | null) {
    super('It needs signing in again.');
    this.metadata = /resource_metadata="([^"]+)"/i.exec(header ?? '')?.[1] ?? null;
    this.scope = /scope="([^"]+)"/i.exec(header ?? '')?.[1] ?? null;
  }
}
/** Anything else that went wrong, said plainly. */
export class McpProblem extends Error {}

async function call(net: Net, url: string, init: RequestInit) {
  if (!(await net.mayReach(url)))
    throw new McpProblem('That address is not reachable from Sandbox (private or not on the web).');
  try {
    return await net.fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    const timedOut = (error as Error).name === 'TimeoutError';
    throw new McpProblem(timedOut ? 'It did not answer in time.' : 'It could not be reached.');
  }
}

/** One JSON-RPC answer from a body that is either JSON or a short server-sent stream. */
async function answer(res: Response, id: number): Promise<Json> {
  const type = res.headers.get('content-type') ?? '';
  const text = await res.text();
  const messages: Json[] = [];
  if (type.includes('text/event-stream')) {
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart())
        .join('\n');
      if (data) messages.push(...[JSON.parse(data)].flat());
    }
  } else if (text.trim()) messages.push(...[JSON.parse(text)].flat());
  const reply = messages.find((m) => m && m.id === id);
  if (!reply) throw new McpProblem('It answered with something that is not MCP.');
  if (reply.error) throw new McpProblem(String(reply.error.message ?? 'It refused the request.'));
  return reply.result ?? {};
}

export type McpTool = {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Json;
  /** From the server's own annotations: true when it says the tool changes nothing. */
  readOnly: boolean;
};

/** A conversation with one MCP server: initialize once, then list or call tools. */
export class McpSession {
  private id = 0;
  private session: string | null = null;
  private ready = false;
  serverName = '';
  private net: Net;
  private url: string;
  private token: string | null;
  constructor(net: Net, url: string, token: string | null) {
    this.net = net;
    this.url = url;
    this.token = token;
  }

  private async rpc(method: string, params?: Json, notify = false): Promise<Json> {
    const id = ++this.id;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    if (this.session) headers['mcp-session-id'] = this.session;
    if (this.ready) headers['mcp-protocol-version'] = PROTOCOL;
    const body = notify
      ? { jsonrpc: '2.0', method, ...(params ? { params } : {}) }
      : { jsonrpc: '2.0', id, method, ...(params ? { params } : {}) };
    const res = await call(this.net, this.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    if (res.status === 401) throw new NeedsSignIn(res.headers.get('www-authenticate'));
    if (res.status === 403) throw new McpProblem('It refused this account (403).');
    if (!res.ok && res.status !== 202)
      throw new McpProblem(
        `It answered ${res.status}${res.statusText ? ` ${res.statusText}` : ''}.`,
      );
    const session = res.headers.get('mcp-session-id');
    if (session) this.session = session;
    if (notify) return {};
    return answer(res, id);
  }

  async start() {
    if (this.ready) return;
    const result = await this.rpc('initialize', {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: { name: 'sandbox', title: 'Sandbox', version: '0.1.0' },
    });
    this.serverName = String(result.serverInfo?.title ?? result.serverInfo?.name ?? '');
    this.ready = true;
    await this.rpc('notifications/initialized', undefined, true).catch(() => undefined);
  }

  async tools(): Promise<McpTool[]> {
    await this.start();
    const out: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const result = await this.rpc('tools/list', cursor ? { cursor } : {});
      for (const t of result.tools ?? [])
        out.push({
          name: String(t.name),
          ...(t.title || t.annotations?.title
            ? { title: String(t.title ?? t.annotations.title) }
            : {}),
          ...(t.description ? { description: String(t.description).slice(0, 1000) } : {}),
          inputSchema: t.inputSchema ?? { type: 'object' },
          readOnly: t.annotations?.readOnlyHint === true,
        });
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return out;
  }

  async callTool(name: string, args: Json) {
    await this.start();
    return this.rpc('tools/call', { name, arguments: args });
  }
}

// ---------- sign-in (MCP authorization, OAuth 2.1) ----------

export type AuthPlan = {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string | null;
  scope: string | null;
  resource: string;
  authMethods: string[];
};
export type Client = { clientId: string; clientSecret: string | null };
export type Tokens = { access: string; refresh: string | null; expiresAt: number | null };

async function json(net: Net, url: string): Promise<Json | null> {
  try {
    const res = await call(net, url, { headers: { accept: 'application/json' } });
    if (!res.ok) return null;
    return (await res.json()) as Json;
  } catch {
    return null;
  }
}

/** The places the spec says to look for a server's metadata, most specific first. */
function wellKnown(base: string, name: string) {
  const u = new URL(base);
  const path = u.pathname.replace(/\/$/, '');
  return path && path !== '/'
    ? [`${u.origin}/.well-known/${name}${path}`, `${u.origin}/.well-known/${name}`]
    : [`${u.origin}/.well-known/${name}`];
}

/**
 * Works out how to sign in to a server that asked for it: which authorization server it trusts and
 * that server's endpoints, scope and the resource the token is for.
 */
export async function discover(net: Net, url: string, hint?: NeedsSignIn): Promise<AuthPlan> {
  let resourceMeta: Json | null = null;
  for (const at of [
    ...(hint?.metadata ? [hint.metadata] : []),
    ...wellKnown(url, 'oauth-protected-resource'),
  ]) {
    resourceMeta = await json(net, at);
    if (resourceMeta) break;
  }
  const issuer = String(resourceMeta?.authorization_servers?.[0] ?? new URL(url).origin);
  let meta: Json | null = null;
  const issuerUrl = new URL(issuer);
  const tries =
    issuerUrl.pathname && issuerUrl.pathname !== '/'
      ? [
          ...wellKnown(issuer, 'oauth-authorization-server').slice(0, 1),
          ...wellKnown(issuer, 'openid-configuration').slice(0, 1),
          `${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`,
        ]
      : [
          ...wellKnown(issuer, 'oauth-authorization-server'),
          ...wellKnown(issuer, 'openid-configuration'),
        ];
  for (const at of tries) {
    meta = await json(net, at);
    if (meta?.authorization_endpoint) break;
  }
  if (!meta?.authorization_endpoint || !meta.token_endpoint)
    throw new McpProblem(
      'It asks for a sign-in but does not say where. Add it with a key instead.',
    );
  const scopes = resourceMeta?.scopes_supported;
  return {
    authorizationEndpoint: String(meta.authorization_endpoint),
    tokenEndpoint: String(meta.token_endpoint),
    registrationEndpoint: meta.registration_endpoint ? String(meta.registration_endpoint) : null,
    scope: hint?.scope ?? (Array.isArray(scopes) && scopes.length ? scopes.join(' ') : null),
    resource: String(resourceMeta?.resource ?? url),
    authMethods: Array.isArray(meta.token_endpoint_auth_methods_supported)
      ? meta.token_endpoint_auth_methods_supported.map(String)
      : ['client_secret_basic'],
  };
}

/** Registers Sandbox with the authorization server (dynamic client registration). */
export async function register(net: Net, plan: AuthPlan, redirect: string): Promise<Client> {
  if (!plan.registrationEndpoint)
    throw new McpProblem(
      'Its sign-in does not let new apps register themselves, so Sandbox cannot sign in to it. Add it with a key instead.',
    );
  const res = await call(net, plan.registrationEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_name: 'Sandbox',
      redirect_uris: [redirect],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      ...(plan.scope ? { scope: plan.scope } : {}),
    }),
  });
  if (!res.ok) {
    const why = (await res.json().catch(() => ({}))) as Json;
    throw new McpProblem(
      why.error === 'invalid_redirect_uri'
        ? `Its sign-in refused this site's address (${redirect}). It needs https, or localhost while testing.`
        : `Its sign-in refused to register Sandbox (${why.error_description ?? why.error ?? res.status}).`,
    );
  }
  const body = (await res.json()) as Json;
  if (!body.client_id) throw new McpProblem('Its sign-in did not give Sandbox a client id.');
  return {
    clientId: String(body.client_id),
    clientSecret: body.client_secret ? String(body.client_secret) : null,
  };
}

export function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function authorizeUrl(
  plan: AuthPlan,
  client: Client,
  input: { redirect: string; state: string; challenge: string },
) {
  const u = new URL(plan.authorizationEndpoint);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', client.clientId);
  u.searchParams.set('redirect_uri', input.redirect);
  u.searchParams.set('state', input.state);
  u.searchParams.set('code_challenge', input.challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  u.searchParams.set('resource', plan.resource);
  if (plan.scope) u.searchParams.set('scope', plan.scope);
  return u.toString();
}

async function token(
  net: Net,
  plan: Pick<AuthPlan, 'tokenEndpoint' | 'resource'>,
  client: Client,
  form: Record<string, string>,
): Promise<Tokens> {
  const body = new URLSearchParams({
    ...form,
    resource: plan.resource,
    client_id: client.clientId,
  });
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
    accept: 'application/json',
  };
  if (client.clientSecret) {
    headers.authorization = `Basic ${Buffer.from(
      `${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret)}`,
    ).toString('base64')}`;
    body.set('client_secret', client.clientSecret);
  }
  const res = await call(net, plan.tokenEndpoint, { method: 'POST', headers, body });
  const out = (await res.json().catch(() => ({}))) as Json;
  if (!res.ok || !out.access_token)
    throw new McpProblem(
      out.error === 'invalid_grant'
        ? 'Its sign-in has expired. Sign in again.'
        : `Its sign-in failed${out.error ? ` (${out.error})` : ` (${res.status})`}.`,
    );
  return {
    access: String(out.access_token),
    refresh: out.refresh_token ? String(out.refresh_token) : null,
    expiresAt: out.expires_in ? Date.now() + Number(out.expires_in) * 1000 : null,
  };
}

export const exchange = (
  net: Net,
  plan: Pick<AuthPlan, 'tokenEndpoint' | 'resource'>,
  client: Client,
  input: { code: string; verifier: string; redirect: string },
) =>
  token(net, plan, client, {
    grant_type: 'authorization_code',
    code: input.code,
    code_verifier: input.verifier,
    redirect_uri: input.redirect,
  });

export const refresh = (
  net: Net,
  plan: Pick<AuthPlan, 'tokenEndpoint' | 'resource'>,
  client: Client,
  refreshToken: string,
) => token(net, plan, client, { grant_type: 'refresh_token', refresh_token: refreshToken });
