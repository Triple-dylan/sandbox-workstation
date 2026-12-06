import { some } from './async.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OAuth2Client } from 'google-auth-library';
import { isPostgresUrl, openSql } from './sql/open.ts';
import { deleteMyData } from './erase.ts';
import { Live } from './live.ts';
import { PART_KEYS } from '../shared/live.ts';
import { exportMyData } from './export.ts';
import {
  clearDeadLinks,
  PURGE_EVERY_MS,
  purgeAfterDays,
  purgeDeletedPages,
  purgeDeletedWorkspaces,
} from './purge.ts';
import { databaseAnswers, storageFor } from './storage.ts';
import { COMPRESS_MIN_BYTES, COMPRESSIBLE, compress, pickEncoding } from './compress.ts';
import {
  AccessError,
  EMAIL_LINK_MINUTES,
  InputError,
  normalEmail,
  Store,
  TooLargeError,
  validEmail,
  workspaceCapNote,
} from './store.ts';
import { confirmEmail, type Mailer, selectMailer, signInEmail } from './email.ts';
import { fileStoreFor, uploadLimit, type FileStore } from './files.ts';
import { PICTURE_TYPES } from '../shared/files.ts';
import { AgentEngine } from './agents/engine.ts';
import { Connectors } from './connectors/index.ts';
import { GitHub } from './github/index.ts';
import { McpServers } from './mcpServers/index.ts';
import { OwnAi } from './ai/index.ts';
import { sealer } from './ai/secrets.ts';
import type { Net } from './mcpServers/client.ts';
import type { GitHubApi } from './github/api.ts';
import { Collab } from './collab.ts';
import { Seats, seatsApi } from './seats.ts';
import { outsideApi } from './api.ts';
import { CONNECTOR_PATH, connectorTarball } from './connect.ts';
import { Webhooks } from './webhooks.ts';
import { SeatAsks, seatAsksApi } from './seat-asks.ts';
import { Mcp } from './mcp.ts';
import { OAuth } from './oauth.ts';
import { SharedBrowsers, type BrowserInput } from './browser/index.ts';
import type { Provider } from './connectors/providers.ts';
import type { AgentRuntime } from './agents/runtime.ts';
import { VectorIndex, type Embedder } from './agents/embed.ts';
import { libraryOf, saveLink, searchLibrary } from './library.ts';
import { agentLimits, selectEmbedder, selectRuntime } from './env.ts';
import {
  backupHealth,
  backupOptions,
  listBackups,
  POSTGRES_BACKUPS,
  postgresBackupOptions,
  takeBackup,
} from './backup.ts';
import { handOverProject } from './handover.ts';
import { CANVAS_KINDS, PAGE_KINDS } from '../shared/types.ts';
import { readRange, readSheet } from '../shared/sheet.ts';
import type {
  GoalStatus,
  Id,
  InitiativeStatus,
  Presence,
  Snapshot,
  User,
} from '../shared/types.ts';

const COOKIE = 'sw_session';
/** How often a person's stay in one space is noted again (see `/api/presence`). */
const VISIT_EVERY_MS = 5 * 60 * 1000;
const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
};

export type AppOptions = {
  /** Where the data lives: a SQLite file, `:memory:`, or a `postgres://` URL. */
  database: string;
  runtime?: AgentRuntime;
  /** Turns text into search vectors. Tests pass a stand-in; by default chosen from the environment. */
  embedder?: Embedder | null;
  staticDir?: string | null;
  maintenanceDelayMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Hosts the shared browser may reach although they are private (tests use a local page). */
  browserHosts?: string[];
  /** Hosts a saved link may be read from although they are private (tests use a local page). */
  linkHosts?: string[];
  /** The browser service to use instead of BROWSER_SERVICE_URL (tests start their own). */
  browserService?: string;
  /** Where linked spreadsheets live. Tests pass stand-ins; by default Google Sheets and Excel. */
  providers?: Provider[];
  /** GitHub. Tests pass a stand-in; by default the GitHub App in the environment. */
  github?: GitHubApi;
  /** Tests: how Sandbox reaches outside MCP servers, and how often it checks them (0: never). */
  mcpNet?: Net;
  mcpCheckEvery?: number;
  /** Tests: how people's own AI keys reach their providers (checks, sign-in and answers). */
  aiFetch?: typeof fetch;
  /** Checks a Google sign-in credential. Tests pass a stand-in; by default Google's keys are used. */
  verifyGoogle?: (credential: string, clientId: string) => Promise<GoogleAccount>;
  /** Where uploaded files go. By default chosen from the environment (`server/files.ts`); null keeps them inline. */
  files?: FileStore | null;
  /** Outside agents' webhooks. Tests allow a local receiver and retry sooner. */
  webhooks?: ConstructorParameters<typeof Webhooks>[1];
  /** Sends email. Tests pass a stand-in, the in-page build none; by default from the environment. */
  mailer?: Mailer | null;
};

export type GoogleAccount = {
  subject: string;
  name: string;
  email: string | null;
  verified: boolean;
};

const googleClient = new OAuth2Client();
async function verifyWithGoogle(credential: string, clientId: string): Promise<GoogleAccount> {
  const ticket = await googleClient.verifyIdToken({ idToken: credential, audience: clientId });
  const p = ticket.getPayload();
  if (!p?.sub) throw new AccessError('Google sign-in could not be verified.');
  return {
    subject: p.sub,
    name: p.name ?? '',
    email: p.email ?? null,
    verified: !!p.email_verified,
  };
}

const segments0 = (path: string) => path.split('/')[2] ?? '';

export async function createApp(options: AppOptions) {
  const env = options.env ?? process.env;
  // Hosted copies run by invitation; a local copy lets anyone pick a name.
  const mode: 'open' | 'invite' = env.SIGN_IN === 'invite' ? 'invite' : 'open';
  const store = await Store.open(await openSql(options.database), {
    closed: mode === 'invite',
    files: options.files === undefined ? fileStoreFor(env, options.database) : options.files,
    uploadLimit: uploadLimit(env),
  });
  // A picture travels as base64 text in its request: a third larger than the file, plus the rest.
  const uploadBodyLimit = Math.ceil((store.uploadLimit * 4) / 3) + 100_000;
  const runtime = options.runtime ?? selectRuntime(options.env ?? process.env, store);
  const embedder =
    options.embedder === undefined
      ? options.runtime
        ? undefined
        : selectEmbedder(env)
      : (options.embedder ?? undefined);
  const engine = new AgentEngine(store, runtime, {
    maintenanceDelayMs: options.maintenanceDelayMs,
    limits: agentLimits(env),
    embedder,
  });
  // The library searches by meaning with the same stored vectors agents use.
  const libraryVectors = embedder ? new VectorIndex(store, embedder) : null;
  const linkTries = new Map<Id, { n: number; at: number }>();
  const linkHosts = new Set((options.linkHosts ?? []).map((h) => h.toLowerCase()));
  const connectors = new Connectors(store, env, options.providers);
  const github = new GitHub(store, env, options.github);
  const mcpServers = new McpServers(store, options.mcpNet, { checkEvery: options.mcpCheckEvery });
  engine.toolsFor = (spaceId) => mcpServers.toolbox(spaceId);
  // People's and workspaces' own AI: whoever owns an agent pays for it (docs/DECISIONS.md, 2026-12-06).
  const ownAi = new OwnAi(store, {
    sealer: sealer(env.AI_KEYS_SECRET),
    siteAiFor: env.SITE_AI_FOR,
    fetch: options.aiFetch,
  });
  engine.ownAi = ownAi;
  engine.aiFetch = options.aiFetch;
  const collab = new Collab(store);
  const seats = new Seats(store);
  // Before webhooks: an answer to a seat's ask is marked before its event goes out.
  const asks = new SeatAsks(store);
  const webhooks = new Webhooks(store, { ...options.webhooks, before: () => asks.settled() });
  const mcp = new Mcp(store, seats, asks);
  const oauth = new OAuth(store, seats);
  // Chrome runs in its own service (browser-service/), never inside this app or on its machine.
  const browsers = new SharedBrowsers(store, {
    endpoint: options.browserService ?? (env.BROWSER_SERVICE_URL?.trim() || null),
    allowHosts: options.browserHosts,
  });
  // Where Google and Microsoft send people back after they sign in to link a spreadsheet.
  const origin = (req: IncomingMessage) =>
    env.PUBLIC_URL?.trim().replace(/\/$/, '') ||
    `${req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http'}://${req.headers['x-forwarded-host'] ?? req.headers.host}`;
  const mcpCallback = (req: IncomingMessage) => `${origin(req)}/api/mcp-servers/callback`;
  const callback = (req: IncomingMessage, provider: string) =>
    `${origin(req)}/api/connect/${provider}/callback`;
  const staticDir =
    options.staticDir === undefined
      ? fileURLToPath(new URL('../dist/', import.meta.url))
      : options.staticDir;
  // When set, joining needs this code: the least a hosted copy should ask before real accounts exist.
  const accessCode = env.ACCESS_CODE?.trim() || '';
  // With a Google client ID set, people sign in with Google; device links still work.
  const googleClientId = env.GOOGLE_CLIENT_ID?.trim() || '';
  const verifyGoogle = options.verifyGoogle ?? verifyWithGoogle;
  // Who may start a workspace: emails and/or @domains. Unset, anyone signed in may.
  const creators = (env.WORKSPACE_CREATORS ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  // The shared-workspace cap: the most workspaces one person may own at once. Unset, 0 or not a
  // whole number, there is no cap. Joining others' workspaces is never limited by it.
  const workspaceCap = Number(env.WORKSPACES_PER_PERSON?.trim() || 0);
  const maxOwned = Number.isInteger(workspaceCap) && workspaceCap > 0 ? workspaceCap : 0;
  /** Why this person may not start a workspace now, or null when they may. */
  const startWorkspaceBlock = async (userId: Id) => {
    if (creators.length) {
      const email = (await store.emailOf(userId))?.toLowerCase();
      const listed =
        !!email && creators.some((c) => (c.startsWith('@') ? email.endsWith(c) : email === c));
      if (!listed) return 'Starting workspaces is limited on this workstation. Ask for an invite.';
    }
    if (maxOwned && (await store.workspacesOwnedBy(userId)) >= maxOwned)
      return workspaceCapNote(maxOwned);
    return null;
  };
  // Who may download the whole database: the people who run this copy, by email. Unset, nobody.
  // Nightly copies of the database (server/backup.ts); on Postgres, only where a folder is set.
  const onPostgres = isPostgresUrl(options.database);
  const backups = onPostgres ? postgresBackupOptions(env) : backupOptions(options.database, env);
  const backupSource = () => (onPostgres ? store.sql : options.database);
  // On Postgres with no folder named (and backups not turned off), say how to have them.
  const noBackupFolder = onPostgres && !backups && env.BACKUPS?.trim().toLowerCase() !== 'off';
  const backupsOff = noBackupFolder ? POSTGRES_BACKUPS.note : 'Backups are off on this server.';
  const backupOwners = (env.BACKUP_OWNERS ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  const mayDownloadBackup = async (userId: Id) => {
    const email = (await store.emailOf(userId))?.toLowerCase();
    return !!email && backupOwners.includes(email);
  };
  // A few tries a minute per address on the doors in, so codes and links cannot be guessed.
  const attempts = new Map<string, { n: number; at: number }>();
  const clientAddress = (req: IncomingMessage) =>
    String(req.headers['x-forwarded-for'] ?? req.socket?.remoteAddress ?? '')
      .split(',')[0]
      .trim();
  const slowDown = (req: IncomingMessage) => {
    const who = clientAddress(req);
    const seen = attempts.get(who);
    const fresh = !seen || Date.now() - seen.at > 60_000;
    const next = fresh ? { n: 1, at: Date.now() } : { n: seen.n + 1, at: seen.at };
    attempts.set(who, next);
    if (attempts.size > 5000) attempts.clear();
    if (next.n > 20) throw new InputError('Too many tries. Wait a minute and try again.');
  };
  // Email: sign-in links for a lost device. With no mailer (production without Resend) it is hidden.
  // Emailed links are built on PUBLIC_URL, never on the request's Host header, which whoever asks
  // for a link could set to their own site to catch the token. Real email needs it.
  const publicUrl = env.PUBLIC_URL?.trim().replace(/\/$/, '') || '';
  const chosenMailer = options.mailer === undefined ? selectMailer(env) : options.mailer;
  if (chosenMailer?.id === 'resend' && !publicUrl)
    console.warn('RESEND_API_KEY is set but PUBLIC_URL is not; email is off.');
  const mailer = chosenMailer?.id === 'resend' && !publicUrl ? null : chosenMailer;
  const linkOrigin = (req: IncomingMessage) => publicUrl || origin(req);
  // How many emails may be asked for in an hour, per address and per network address, so nobody
  // can flood a mailbox or use the server to send mail in bulk.
  const EMAILS_PER_ADDRESS = 5;
  const EMAILS_PER_IP = 20;
  const emailAsks = new Map<string, number[]>();
  const allowEmail = (key: string, max: number) => {
    const hourAgo = Date.now() - 3_600_000;
    const recent = (emailAsks.get(key) ?? []).filter((t) => t > hourAgo);
    if (recent.length >= max) return false;
    recent.push(Date.now());
    emailAsks.set(key, recent);
    if (emailAsks.size > 5000) emailAsks.clear();
    return true;
  };
  const emailLimit = (req: IncomingMessage, email: string) => {
    // Both are counted before either refuses, the same for every address.
    const byIp = allowEmail(`ip:${clientAddress(req)}`, EMAILS_PER_IP);
    const byAddress = allowEmail(`to:${email}`, EMAILS_PER_ADDRESS);
    if (!byIp || !byAddress)
      throw new InputError('Too many emails asked for. Wait an hour and try again.');
  };
  // Sign-in emails go out after the answer, so how long the answer takes says nothing about
  // whether the address has an account. close() waits for any still going out.
  let mailing: Promise<void> = Promise.resolve();
  const sendLater = (work: () => Promise<void>) => {
    mailing = mailing.then(work).catch((error) => console.error('email failed', error));
  };
  const cookieFor = (req: IncomingMessage, token: string) =>
    `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`;
  const presence = new Map<Id, Presence>();
  /** Counts presence changes, so a browser can tell a snapshot's presence from a newer event's. */
  let presenceSeq = 0;
  const visits = new Map<Id, { spaceId: Id; at: number }>();
  const streams = new Map<ServerResponse, Id>();
  // What changed goes to each browser as the records its person may see (`server/live.ts`).
  const live = new Live(store, {
    parts: async (userId) => {
      const snap = (await snapshotFor(userId)) as unknown as Record<string, unknown>;
      return Object.fromEntries(PART_KEYS.filter((k) => k in snap).map((k) => [k, snap[k]]));
    },
  });
  const heartbeat = setInterval(() => live.ping(), 25_000);
  // An outside agent turns from connected to idle with time alone: say so when it happens.
  let quietCheckedAt = Date.now();
  const quietCheck = setInterval(() => {
    const from = quietCheckedAt;
    quietCheckedAt = Date.now();
    void seats
      .wentQuiet(from, quietCheckedAt)
      .then((quiet) => quiet && store.changed({ type: 'other', touched: { parts: true } }))
      .catch((error) => console.error('Seat check failed:', error));
  }, 60_000);
  quietCheck.unref();
  // Deleted workspaces and pages are purged for good once their grace period is over, and dead
  // invite and sign-in links are cleared out: now, then every few hours.
  let purging: Promise<void> = Promise.resolve();
  const purgeOnce = async () => {
    try {
      const afterDays = purgeAfterDays(env);
      const purged = await purgeDeletedWorkspaces(store.sql, { afterDays });
      if (purged.length) console.log(`Purged ${purged.length} deleted workspace(s).`);
      const pages = await purgeDeletedPages(store.sql, { afterDays });
      if (pages.length) console.log(`Purged ${pages.length} deleted page(s).`);
      // Then the stored files of pages that are gone for good.
      const files = await store.sweepFiles();
      if (files) console.log(`Removed ${files} stored file(s).`);
      await clearDeadLinks(store.sql);
    } catch (error) {
      console.error('purge failed', error);
    }
  };
  // One purge at a time; close() waits for the one under way.
  const purge = () => {
    purging = purging.then(purgeOnce);
  };
  purge();
  const purgeTimer = setInterval(purge, PURGE_EVERY_MS);
  purgeTimer.unref();
  const runtimeInfo = {
    id: runtime.id,
    label: runtime.label,
    ...(runtime.model ? { model: runtime.model } : {}),
    ...(runtime.fallback ? { fallback: runtime.fallback } : {}),
  };

  const cookie = (req: IncomingMessage) =>
    Object.fromEntries(
      (req.headers.cookie ?? '').split(';').map((part) => {
        const [k, ...v] = part.trim().split('=');
        return [k, decodeURIComponent(v.join('='))];
      }),
    )[COOKIE];

  async function body(req: IncomingMessage, limit = 1_000_000) {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit)
        throw new TooLargeError(
          limit > 1_000_000
            ? `That file is larger than ${Math.round(store.uploadLimit / 1024 / 1024)} MB, the most one upload can hold.`
            : 'Request too large.',
        );
      chunks.push(chunk);
    }
    if (!chunks.length) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new InputError('Invalid JSON.');
    }
  }
  const send = (
    res: ServerResponse,
    status: number,
    data: unknown,
    headers: Record<string, string> = {},
  ) => {
    const json = JSON.stringify(data);
    const base = {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      // How far the changes go that this answer follows from: the browser waits for them, not a
      // fetch. Read now, before compressing, so it names the changes this answer follows.
      'x-version': live.tag(),
      ...headers,
    };
    // The in-page build hands in a stand-in response with no request, so it is never compressed.
    const encoding =
      json.length >= COMPRESS_MIN_BYTES ? pickEncoding(res.req?.headers['accept-encoding']) : null;
    if (!encoding) {
      res.writeHead(status, base);
      return void res.end(json);
    }
    // Compressed off the main thread; the request stays open until it is sent.
    return compress(Buffer.from(json), encoding).then(
      (packed) => {
        res.writeHead(status, { ...base, 'content-encoding': encoding, vary: 'accept-encoding' });
        res.end(packed);
      },
      () => {
        res.writeHead(status, base);
        res.end(json);
      },
    );
  };
  const setPresence = (userId: Id, patch: Partial<Presence>) => {
    const current = presence.get(userId) ?? {
      userId,
      spaceId: null,
      resourceId: null,
      conversationId: null,
      editing: false,
      online: false,
    };
    presence.set(userId, { ...current, ...patch });
    presenceSeq++;
    void sendPresence(userId, presenceSeq).catch((error) =>
      console.error('Presence not sent:', error),
    );
  };
  /**
   * Where someone is goes only to the people who may know it, as its own event: moving between
   * pages is not a change to anyone's data, so it must not make every browser fetch its snapshot
   * again. The rule is the snapshot's: someone in a space you are not in is not shown at all, and
   * a page or conversation you can't open is left out.
   */
  const presenceSeenBy = async (viewerId: Id, p: Presence): Promise<Presence | null> => {
    if (p.spaceId && !(await store.isMember(viewerId, p.spaceId))) return null;
    const page = p.resourceId ? await store.resource(p.resourceId) : null;
    const chat = p.conversationId ? await store.conversation(p.conversationId) : null;
    return {
      ...p,
      resourceId: page && (await store.canReadResource(viewerId, page)) ? page.id : null,
      conversationId: chat && (await store.canReadConversation(viewerId, chat)) ? chat.id : null,
    };
  };
  const sendPresence = async (userId: Id, seq: number) => {
    const current = presence.get(userId);
    if (!current) return;
    const viewers = new Map<Id, ServerResponse[]>();
    for (const [stream, viewerId] of streams)
      if (viewerId !== userId) viewers.set(viewerId, [...(viewers.get(viewerId) ?? []), stream]);
    for (const [viewerId, open] of viewers) {
      const seen = await presenceSeenBy(viewerId, current);
      const data = JSON.stringify({ seq, userId, presence: seen });
      for (const stream of open) stream.write(`event: presence\ndata: ${data}\n\n`);
    }
  };

  /** Everything this person may see, as the app loads it (and live updates send its small lists). */
  async function snapshotFor(userId: Id): Promise<Snapshot> {
    const block = await startWorkspaceBlock(userId);
    const seq = presenceSeq;
    const snap = await store.snapshot(userId, [...presence.values()], runtimeInfo);
    return {
      ...snap,
      epoch: live.epoch,
      presenceSeq: seq,
      seatPresence: await seats.presence(
        snap.users.filter((u) => u.role === 'outside' && !u.retired).map((u) => u.id),
      ),
      signIn: mode,
      mayStartWorkspace: !block,
      ...(block ? { startWorkspaceNote: block } : {}),
      connectors: await connectors.info(userId),
      github: await github.info(userId),
      mcpServers: await mcpServers.info(userId),
      githubLive: await github.live(
        snap.resources
          .filter((r) => r.kind === 'doc' && r.source?.name === 'GitHub')
          .map((r) => r.id),
      ),
    };
  }

  async function api(req: IncomingMessage, res: ServerResponse, path: string) {
    const method = req.method ?? 'GET';
    // Outside agents sign in with their seat's token, not a cookie, so no browser sends it for them.
    if (segments0(path) === 'v1') {
      const query = new URL(req.url ?? '/', 'http://local').searchParams;
      const { authorization } = req.headers;
      const input = method === 'GET' ? {} : await body(req);
      // The changes feed may hold its answer open; stop waiting if the caller hangs up.
      const gone = new AbortController();
      res.once('close', () => gone.abort());
      const result = await outsideApi(
        store,
        seats,
        { method, path, query, authorization, input, signal: gone.signal },
        webhooks,
        asks,
      );
      return send(res, result.status, result.data);
    }
    if (method !== 'GET' && req.headers['x-workstation'] !== '1')
      return send(res, 403, { error: 'Missing request header.' });
    if (path === '/api/config' && method === 'GET')
      return send(res, 200, {
        accessCode: !!accessCode,
        mode,
        googleClientId: googleClientId || null,
        emailSignIn: !!mailer,
      });
    // Asks for a sign-in link by email. The answer is the same whether or not the address has an
    // account; a link goes out only when it does.
    if (path === '/api/auth/email' && method === 'POST') {
      if (!mailer) return send(res, 404, { error: 'Email sign-in is not set up here.' });
      const input = await body(req);
      slowDown(req);
      const email = normalEmail(String(input.email ?? ''));
      if (!validEmail(email)) throw new InputError('That does not look like an email address.');
      emailLimit(req, email);
      const link = (token: string) => `${linkOrigin(req)}/?signin=${encodeURIComponent(token)}`;
      sendLater(async () => {
        const user = await store.userByEmail(email);
        if (!user) return;
        const { token } = await store.signInLink(user.id);
        await mailer.send(signInEmail(email, link(token), EMAIL_LINK_MINUTES));
      });
      return send(res, 200, { ok: true });
    }
    // Opening the link that confirms an address. The token alone says whose it is.
    if (path === '/api/auth/confirm-email' && method === 'POST') {
      const input = await body(req);
      slowDown(req);
      return send(res, 200, await store.confirmEmail(String(input.token ?? '')));
    }
    if (path === '/api/auth/google' && method === 'POST') {
      if (!googleClientId) return send(res, 404, { error: 'Google sign-in is not set up here.' });
      const input = await body(req);
      slowDown(req);
      let account: GoogleAccount;
      try {
        account = await verifyGoogle(String(input.credential ?? ''), googleClientId);
      } catch {
        throw new AccessError('Google sign-in could not be verified.');
      }
      if (!account.verified) throw new AccessError('Use a Google account with a verified email.');
      const invite = typeof input.invite === 'string' ? input.invite : '';
      let user = await store.googleUser(account.subject);
      // Anyone with a verified Google account may sign up; what they can reach is still only
      // their own space and the workspaces they start or are invited to.
      const created = !user;
      if (!user) user = await store.createGoogleUser(account.subject, account.name, account.email);
      if (invite) await store.acceptInvite(user.id, invite);
      const token = await store.createSession(user.id);
      // `created` tells the app to welcome a new account rather than greet someone coming back.
      return send(res, 200, { ok: true, created }, { 'set-cookie': cookieFor(req, token) });
    }
    if (segments0(path) === 'invite' && method === 'GET') {
      slowDown(req);
      return send(res, 200, await store.inviteInfo(path.split('/')[3] ?? ''));
    }
    if (path === '/api/profiles' && method === 'GET')
      return send(
        res,
        200,
        // With an access code set, the list of people is not shown to someone who has not joined.
        accessCode || mode === 'invite'
          ? []
          : (await store.profiles()).map(({ id, name, color }) => ({ id, name, color })),
      );
    if (path === '/api/join' && method === 'POST') {
      const input = await body(req);
      slowDown(req);
      let user: User | null = null;
      let created = false;
      if (typeof input.signin === 'string') user = await store.useSignInLink(input.signin);
      else if (googleClientId) throw new AccessError('Sign in with Google.');
      else if (mode === 'invite') {
        // A new account needs an invite link, or the setup code for the first people in.
        const invite = typeof input.invite === 'string' ? input.invite : '';
        if (invite) await store.inviteInfo(invite);
        else if (!accessCode || String(input.code ?? '').trim() !== accessCode)
          throw new AccessError(
            accessCode ? 'That setup code is not right.' : 'You need an invite link to join.',
          );
        user = await store.createHuman(String(input.name ?? ''));
        created = true;
        if (invite) await store.acceptInvite(user.id, invite);
      } else {
        if (accessCode && String(input.code ?? '').trim() !== accessCode)
          throw new AccessError('That access code is not right.');
        const named = String(input.name ?? '')
          .trim()
          .toLowerCase();
        const returning = accessCode
          ? (await store.profiles()).find((p) => p.name.toLowerCase() === named)
          : undefined;
        created = !input.userId && !returning;
        user = input.userId
          ? await store.user(String(input.userId))
          : (returning ?? (await store.createHuman(String(input.name ?? ''))));
        if (user && typeof input.invite === 'string' && input.invite)
          await store.acceptInvite(user.id, input.invite);
      }
      if (!user || user.kind !== 'human') throw new InputError('Unknown person.');
      const token = await store.createSession(user.id);
      return send(res, 200, { ok: true, created }, { 'set-cookie': cookieFor(req, token) });
    }
    const me: User | null = await store.userForToken(cookie(req));
    if (!me) return send(res, 401, { error: 'Sign in first.' });
    if (path === '/api/logout' && method === 'POST') {
      await store.endSession(cookie(req));
      return send(res, 200, { ok: true }, { 'set-cookie': `${COOKIE}=; Max-Age=0; Path=/` });
    }
    // Deletes everything that is theirs and signs them out everywhere. They type their name first.
    if (path === '/api/me/export' && method === 'GET')
      return send(res, 200, await exportMyData(store, me.id), {
        'content-disposition': `attachment; filename="my-data-${new Date().toISOString().slice(0, 10)}.json"`,
      });
    if (path === '/api/me/delete' && method === 'POST') {
      await deleteMyData(store, me.id, String((await body(req)).confirm ?? ''));
      await store.sweepFiles();
      for (const [stream, userId] of streams) if (userId === me.id) stream.end();
      return send(res, 200, { ok: true }, { 'set-cookie': `${COOKIE}=; Max-Age=0; Path=/` });
    }
    if (path === '/api/backup' && method === 'GET') {
      if (!backups) return send(res, 404, { error: backupsOff });
      if (!(await mayDownloadBackup(me.id)))
        throw new AccessError('Only the people who run this server can download its backups.');
      // The newest nightly copy; if there is none yet, one is taken now.
      const newest = listBackups(backups.dir)[0] ?? (await takeBackup(backupSource(), backups));
      res.writeHead(200, {
        'content-type': 'application/vnd.sqlite3',
        'content-length': newest.bytes,
        'content-disposition': `attachment; filename="sandbox-${newest.name}"`,
        'cache-control': 'no-store',
      });
      await new Promise<void>((resolve, reject) =>
        createReadStream(newest.path).on('error', reject).on('end', resolve).pipe(res),
      );
      return;
    }
    // What Settings shows an owner: the newest copy and how many are kept. Refused for anyone else.
    if (path === '/api/backups' && method === 'GET') {
      if (!backups) return send(res, 404, { error: backupsOff });
      if (!(await mayDownloadBackup(me.id)))
        throw new AccessError('Only the people who run this server can see its backups.');
      const kept = listBackups(backups.dir);
      const newest = kept[0];
      return send(res, 200, {
        count: kept.length,
        keep: backups.keep,
        newest: newest ? { name: newest.name, takenAt: newest.takenAt, bytes: newest.bytes } : null,
      });
    }
    // Back up now: an owner takes a copy on demand, for example before a risky change.
    if (path === '/api/backup' && method === 'POST') {
      if (!backups) return send(res, 404, { error: backupsOff });
      if (!(await mayDownloadBackup(me.id)))
        throw new AccessError('Only the people who run this server can take backups.');
      // A copy from the last minute is returned as it is rather than taking another.
      const recent = listBackups(backups.dir)[0];
      const fresh =
        recent && Date.now() - Date.parse(recent.takenAt) < 60_000
          ? recent
          : await takeBackup(backupSource(), backups);
      return send(res, 200, { name: fresh.name, takenAt: fresh.takenAt, bytes: fresh.bytes });
    }
    if (path === '/api/snapshot' && method === 'GET') {
      const snap = await snapshotFor(me.id);
      live.saw(me.id, snap);
      return send(res, 200, snap);
    }
    // Adding GitHub to a workspace: off to GitHub to install the app, and back.
    if (path === '/api/github/install' && method === 'GET') {
      const query = new URL(req.url ?? '/', 'http://local').searchParams;
      let location: string;
      try {
        location = await github.start(me.id, query.get('spaceId') ?? '');
      } catch (error) {
        location = `/?connect-error=${encodeURIComponent((error as Error).message)}`;
      }
      res.writeHead(302, { location, 'cache-control': 'no-store' });
      return res.end();
    }
    if (path === '/api/github/callback' && method === 'GET') {
      const query = new URL(req.url ?? '/', 'http://local').searchParams;
      let note: string;
      try {
        const done = await github.finish(me.id, {
          code: query.get('code') ?? '',
          installationId: query.get('installation_id') ?? '',
          state: query.get('state') ?? '',
          setupAction: query.get('setup_action') ?? '',
        });
        note = `connected=github&space=${encodeURIComponent(done.spaceId)}`;
      } catch (error) {
        note = `connect-error=${encodeURIComponent((error as Error).message)}`;
      }
      res.writeHead(302, { location: `/?${note}`, 'cache-control': 'no-store' });
      return res.end();
    }
    // MCP servers for a workspace's agents: the registry search, adding one (at once, or after
    // the service's own sign-in page), coming back from that page, checking, signing in again.
    if (path === '/api/mcp-servers/registry' && method === 'GET') {
      const query = new URL(req.url ?? '/', 'http://local').searchParams;
      return send(res, 200, await mcpServers.registry(query.get('q') ?? ''));
    }
    if (path === '/api/ai' && method === 'GET') return send(res, 200, await ownAi.info(me.id));
    if (path === '/api/ai/usage' && method === 'GET')
      return send(
        res,
        200,
        await ownAi.usage(
          me.id,
          runtime.id === 'none' ? null : agentLimits(env).personTokensPerDay,
        ),
      );
    if (path === '/api/ai/openrouter/callback' && method === 'GET') {
      const query = new URL(req.url ?? '/', 'http://local').searchParams;
      let note: string;
      try {
        const done = await ownAi.finishOpenRouter(
          me.id,
          query.get('state') ?? '',
          query.get('code') ?? '',
        );
        note = `connected=ai${done.spaceId ? `&space=${encodeURIComponent(done.spaceId)}` : ''}`;
      } catch (error) {
        note = `connect-error=${encodeURIComponent((error as Error).message)}`;
      }
      res.writeHead(302, { location: `/?${note}`, 'cache-control': 'no-store' });
      return res.end();
    }
    if (path === '/api/mcp-servers/callback' && method === 'GET') {
      const query = new URL(req.url ?? '/', 'http://local').searchParams;
      let note: string;
      try {
        const done = await mcpServers.finish(me.id, {
          code: query.get('code') ?? '',
          state: query.get('state') ?? '',
          ...(query.get('error') ? { error: query.get('error')! } : {}),
        });
        note = `connected=mcp&space=${encodeURIComponent(done.spaceId)}&name=${encodeURIComponent(done.name)}`;
      } catch (error) {
        note = `connect-error=${encodeURIComponent((error as Error).message)}`;
      }
      res.writeHead(302, { location: `/?${note}`, 'cache-control': 'no-store' });
      return res.end();
    }
    if (segments0(path) === 'connect' && method === 'GET') {
      const [, , , provider, step] = path.split('/');
      const query = new URL(req.url ?? '/', 'http://local').searchParams;
      if (step === 'callback') {
        let note = `connected=${provider}`;
        try {
          if (query.get('error')) throw new InputError('Sign-in was cancelled.');
          await connectors.finish(
            me.id,
            provider,
            query.get('code') ?? '',
            query.get('state') ?? '',
            callback(req, provider),
          );
        } catch (error) {
          note = `connect-error=${encodeURIComponent((error as Error).message)}`;
        }
        res.writeHead(302, { location: `/?${note}`, 'cache-control': 'no-store' });
        return res.end();
      }
      res.writeHead(302, {
        location: connectors.start(me.id, provider, callback(req, provider)),
        'cache-control': 'no-store',
      });
      return res.end();
    }
    if (path === '/api/events' && method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      // Where the browser is up to: its last event on a reconnect, its snapshot's version at first.
      const since =
        (req.headers['last-event-id'] as string | undefined) ??
        new URL(req.url ?? '/', 'http://local').searchParams.get('since');
      live.connect(res, me.id, since || null);
      streams.set(res, me.id);
      setPresence(me.id, { online: true });
      res.on('close', () => {
        streams.delete(res);
        if (![...streams.values()].includes(me.id))
          setPresence(me.id, { online: false, editing: false });
      });
      return;
    }
    // A stored picture or file, for someone who can read the page it belongs to.
    if (segments0(path) === 'files' && method === 'GET') {
      const file = await store.readFile(me.id, path.split('/')[3] ?? '');
      if (!file) return send(res, 404, { error: 'Not found.' });
      const picture = file.type in PICTURE_TYPES;
      res.writeHead(200, {
        'content-type': picture ? file.type : 'application/octet-stream',
        'content-length': String(file.bytes.byteLength),
        // A file never changes under its name; only someone who could read it has it cached.
        'cache-control': 'private, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
        ...(picture ? {} : { 'content-disposition': 'attachment' }),
      });
      return res.end(file.bytes);
    }
    const input =
      method === 'GET'
        ? {}
        : await body(req, segments0(path) === 'resources' ? uploadBodyLimit : undefined);
    const str = (key: string) => (typeof input[key] === 'string' ? (input[key] as string) : '');
    const segments = path.split('/').slice(2);
    const seatResult = await seatsApi(seats, me, method, segments, input);
    if (seatResult !== undefined) return send(res, 200, seatResult);
    const askResult = await seatAsksApi(asks, me, method, segments, input);
    if (askResult !== undefined) return send(res, 200, askResult);
    if (segments[0] === 'ai') {
      if (segments[1] === 'keys' && !segments[2] && method === 'POST')
        return send(res, 200, await ownAi.add(me.id, input as any));
      if (segments[1] === 'keys' && segments[2] && !segments[3] && method === 'PATCH')
        return send(res, 200, await ownAi.update(me.id, segments[2], input as any));
      if (segments[1] === 'keys' && segments[2] && !segments[3] && method === 'DELETE') {
        await ownAi.remove(me.id, segments[2]);
        return send(res, 200, { ok: true });
      }
      if (segments[1] === 'keys' && segments[3] === 'check' && method === 'POST')
        return send(res, 200, await ownAi.check(me.id, segments[2]));
      if (segments[1] === 'openrouter' && method === 'POST')
        return send(
          res,
          200,
          await ownAi.startOpenRouter(
            me.id,
            { owner: str('owner'), spaceId: str('spaceId') },
            `${origin(req)}/api/ai/openrouter/callback`,
          ),
        );
    }
    if (path === '/api/mcp-servers' && method === 'POST') {
      const opt = (key: string) => (str(key) ? { [key]: str(key) } : {});
      return send(
        res,
        200,
        await mcpServers.add(
          me.id,
          {
            spaceId: str('spaceId'),
            ...opt('catalogId'),
            ...opt('url'),
            ...opt('name'),
            ...opt('key'),
          },
          mcpCallback(req),
        ),
      );
    }
    if (segments[0] === 'mcp-servers' && segments[1] && !segments[2] && method === 'DELETE') {
      await mcpServers.remove(me.id, segments[1]);
      return send(res, 200, { ok: true });
    }
    if (segments[0] === 'mcp-servers' && segments[2] === 'check' && method === 'POST')
      return send(res, 200, await mcpServers.check(me.id, segments[1]));
    if (segments[0] === 'mcp-servers' && segments[2] === 'reconnect' && method === 'POST')
      return send(res, 200, await mcpServers.reconnect(me.id, segments[1], mcpCallback(req)));
    if (path === '/api/presence' && method === 'POST') {
      const spaceId = str('spaceId');
      // Remember where each person is, for their next sign-in anywhere: when they move to another
      // space, and every few minutes while they stay, not on every presence beat.
      const last = visits.get(me.id);
      if (spaceId && (last?.spaceId !== spaceId || Date.now() - last.at > VISIT_EVERY_MS)) {
        visits.set(me.id, { spaceId, at: Date.now() });
        if (visits.size > 5000) visits.clear();
        await store.markVisited(me.id, spaceId);
      }
      setPresence(me.id, {
        spaceId: str('spaceId') || null,
        resourceId: str('resourceId') || null,
        conversationId: str('conversationId') || null,
        editing: !!input.editing,
      });
      return send(res, 200, { ok: true });
    }
    if (path === '/api/cursor' && method === 'POST') {
      // Where someone is on a page, passed straight to the others who can open it. Nothing is stored.
      const page = await store.resource(str('resourceId'));
      const n = (key: string) =>
        Math.max(0, Math.min(1_000_000, Math.round(Number(input[key]) || 0)));
      const kind = str('kind') || 'point';
      const spot =
        kind === 'point'
          ? { kind, x: n('x'), y: n('y') }
          : kind === 'text'
            ? { kind, from: n('from'), to: n('to') }
            : kind === 'cell'
              ? { kind, row: n('row'), col: n('col') }
              : kind === 'slide'
                ? { kind, slide: n('slide') }
                : kind === 'gone'
                  ? { kind }
                  : null;
      if (page && spot && (await store.canReadResource(me.id, page))) {
        const data = JSON.stringify({ userId: me.id, resourceId: page.id, ...spot });
        for (const [stream, userId] of streams)
          if (userId !== me.id && (await store.canReadResource(userId, page)))
            stream.write(`event: cursor\ndata: ${data}\n\n`);
      }
      return send(res, 200, { ok: true });
    }
    if (path === '/api/signal' && method === 'POST') {
      // Passes a connection message to one other person, only if the two share a space.
      const to = str('to');
      const shared = await some(await store.memberSpaces(me.id), (spaceId) =>
        store.isMember(to, spaceId),
      );
      if (shared && input.data && typeof input.data === 'object') {
        const data = JSON.stringify({ from: me.id, data: input.data });
        if (data.length < 60_000)
          for (const [stream, userId] of streams)
            if (userId === to) stream.write(`event: signal\ndata: ${data}\n\n`);
      }
      return send(res, 200, { ok: true });
    }
    if (path === '/api/invites' && method === 'POST')
      return send(res, 200, await store.invite(me.id, str('spaceId'), input.fresh === true));
    if (path === '/api/invites/accept' && method === 'POST')
      return send(res, 200, await store.acceptInvite(me.id, str('token')));
    if (path === '/api/signin-links' && method === 'POST')
      return send(res, 200, await store.signInLink(me.id));
    // The addresses a person can be emailed a sign-in link at, and confirming a new one.
    if (path === '/api/me/emails' && method === 'GET')
      return send(res, 200, { available: !!mailer, emails: await store.signInEmails(me.id) });
    if (path === '/api/me/emails' && method === 'POST') {
      if (!mailer) return send(res, 404, { error: 'Email sign-in is not set up here.' });
      const email = normalEmail(str('email'));
      if (!validEmail(email)) throw new InputError('That does not look like an email address.');
      emailLimit(req, email);
      const { token } = await store.emailConfirmation(me.id, email);
      const link = `${linkOrigin(req)}/?confirm-email=${encodeURIComponent(token)}`;
      await mailer.send(confirmEmail(email, link, EMAIL_LINK_MINUTES));
      return send(res, 200, { ok: true, email });
    }
    if (path === '/api/me/emails' && method === 'DELETE') {
      await store.removeConfirmedEmail(me.id);
      return send(res, 200, { ok: true });
    }
    if (path === '/api/projects' && method === 'POST') {
      const block = await startWorkspaceBlock(me.id);
      if (block) throw new AccessError(block);
      return send(res, 200, await store.createProject(me.id, str('name'), { maxOwned }));
    }
    if (segments[0] === 'projects' && segments[2] === 'members' && method === 'POST') {
      await store.addMember(me.id, segments[1], str('userId'));
      return send(res, 200, { ok: true });
    }
    if (
      segments[0] === 'projects' &&
      segments[2] === 'members' &&
      segments[3] &&
      method === 'DELETE'
    ) {
      await store.removeMember(me.id, segments[1], segments[3]);
      return send(res, 200, { ok: true });
    }
    if (segments[0] === 'projects' && segments[2] === 'owner' && !segments[3] && method === 'POST')
      return send(
        res,
        200,
        await handOverProject(store, me.id, segments[1], str('userId'), str('confirm')),
      );
    if (segments[0] === 'projects' && segments[1] && !segments[2] && method === 'PATCH')
      return send(res, 200, await store.renameProject(me.id, segments[1], str('name')));
    if (segments[0] === 'projects' && segments[1] && !segments[2] && method === 'DELETE') {
      await store.deleteProject(me.id, segments[1], str('confirm'));
      return send(res, 200, { ok: true });
    }
    if (path === '/api/channels' && method === 'POST')
      return send(res, 200, await store.createChannel(me.id, str('spaceId'), str('title')));
    if (path === '/api/dms' && method === 'POST')
      return send(res, 200, await store.openDm(me.id, str('userId')));
    if (path === '/api/discussions' && method === 'POST')
      return send(res, 200, await store.openDiscussion(me.id, str('resourceId')));
    if (path === '/api/messages' && method === 'POST')
      return send(
        res,
        200,
        await store.postMessage(me.id, {
          conversationId: str('conversationId'),
          text: str('text'),
          addressedTo: str('addressedTo') || null,
          delegate: input.delegate === true,
          anchor:
            input.anchor && typeof input.anchor.resourceId === 'string'
              ? {
                  resourceId: input.anchor.resourceId,
                  quote: String(input.anchor.quote ?? ''),
                  ...(readRange(input.anchor.range)
                    ? { range: readRange(input.anchor.range)! }
                    : {}),
                }
              : null,
          replyTo: str('replyTo') || null,
          sharedFrom: str('sharedFrom') || null,
          embed:
            input.embed && typeof input.embed.resourceId === 'string'
              ? {
                  resourceId: input.embed.resourceId,
                  ...(Number.isInteger(input.embed.from) && Number.isInteger(input.embed.to)
                    ? { from: input.embed.from, to: input.embed.to }
                    : {}),
                }
              : null,
          context:
            input.context && Array.isArray(input.context.resourceIds)
              ? {
                  resourceIds: input.context.resourceIds.filter(
                    (x: unknown) => typeof x === 'string',
                  ),
                  spaceId: typeof input.context.spaceId === 'string' ? input.context.spaceId : null,
                  handTo: typeof input.context.handTo === 'string' ? input.context.handTo : null,
                  conversationIds: Array.isArray(input.context.conversationIds)
                    ? input.context.conversationIds.filter((x: unknown) => typeof x === 'string')
                    : [],
                }
              : null,
        }),
      );
    if (
      segments[0] === 'messages' &&
      segments[1] &&
      segments[2] === 'resolve' &&
      method === 'POST'
    ) {
      await store.resolveMessage(me.id, segments[1], input.resolved !== false);
      return send(res, 200, { ok: true });
    }
    if (segments[0] === 'messages' && segments[1] && !segments[2] && method === 'DELETE') {
      await store.deleteMessage(me.id, segments[1]);
      return send(res, 200, { ok: true });
    }
    if (segments[0] === 'messages' && segments[1] && segments[2] === 'react' && method === 'POST') {
      await store.toggleReaction(me.id, segments[1], str('emoji'));
      return send(res, 200, { ok: true });
    }
    if (
      segments[0] === 'conversations' &&
      segments[1] &&
      segments[2] === 'pins' &&
      method === 'POST'
    ) {
      await store.setPin(me.id, segments[1], str('resourceId'), input.on !== false);
      return send(res, 200, { ok: true });
    }
    if (
      segments[0] === 'resources' &&
      segments[1] &&
      segments[2] === 'grants' &&
      method === 'POST'
    ) {
      await store.setGrant(me.id, segments[1], str('userId'), input.on !== false);
      return send(res, 200, { ok: true });
    }
    if (segments[0] === 'resources' && segments[1] && segments[2] === 'cells' && method === 'POST')
      return send(
        res,
        200,
        Array.isArray(input.edits)
          ? await store.setCells(
              me.id,
              segments[1],
              (input.edits as any[]).map((e) => ({
                row: Number(e?.row),
                col: Number(e?.col),
                value: String(e?.value ?? ''),
              })),
            )
          : await store.setCell(
              me.id,
              segments[1],
              Number(input.row),
              Number(input.col),
              str('value'),
            ),
      );
    if (segments[0] === 'collab' && segments[1]) {
      const page = await store.resource(segments[1]);
      if (
        !page ||
        (page.kind !== 'doc' && page.kind !== 'deck') ||
        !(await store.canReadResource(me.id, page))
      )
        throw new AccessError('Not available.');
      if (method === 'GET') {
        const client = new URL(req.url ?? '/', 'http://local').searchParams.get('client') ?? '';
        if (!/^[\w-]{6,64}$/.test(client)) throw new InputError('Unknown editor.');
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-store',
          connection: 'keep-alive',
        });
        await collab.watch(page.id, client, res);
        return;
      }
      if (method === 'POST') {
        if (page.role === 'orientation') throw new AccessError('This page is kept by its agent.');
        return send(res, 200, {
          ok: await collab.update(page.id, str('client'), str('update'), str('epoch'), me.id),
        });
      }
    }
    if (segments[0] === 'browser' && segments[1]) {
      const page = await store.resource(segments[1]);
      if (!page || page.kind !== 'browser' || !(await store.canReadResource(me.id, page)))
        throw new AccessError('Not available.');
      if (segments[2] === 'stream' && method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-store',
          connection: 'keep-alive',
        });
        try {
          await browsers.watch(page.id, me.id, res);
        } catch (error) {
          res.write(`data: ${JSON.stringify({ t: 'error', text: (error as Error).message })}\n\n`);
          res.end();
        }
        return;
      }
      if (segments[2] === 'input' && method === 'POST') {
        await browsers.input(page.id, me.id, input as BrowserInput);
        return send(res, 200, { ok: true });
      }
    }
    if (path === '/api/github/peek' && method === 'GET') {
      const query = new URL(req.url ?? '/', 'http://local').searchParams;
      return send(
        res,
        200,
        await github.peek(me.id, query.get('spaceId') ?? '', query.get('url') ?? ''),
      );
    }
    if (path === '/api/github/items' && method === 'POST')
      return send(
        res,
        200,
        await github.link(me.id, {
          spaceId: str('spaceId'),
          url: str('url'),
          parentId: str('parentId') || null,
          visibility: input.visibility === 'private' ? 'private' : 'space',
        }),
      );
    if (
      segments[0] === 'github' &&
      segments[1] === 'spaces' &&
      segments[2] &&
      method === 'DELETE'
    ) {
      await github.remove(me.id, segments[2]);
      return send(res, 200, { ok: true });
    }
    if (segments[0] === 'connections' && segments[1] && method === 'DELETE') {
      await connectors.disconnect(me.id, segments[1]);
      return send(res, 200, { ok: true });
    }
    if (path === '/api/sheets/link' && method === 'POST')
      return send(
        res,
        200,
        await connectors.link(me.id, {
          spaceId: str('spaceId'),
          url: str('url'),
          parentId: str('parentId') || null,
          visibility: input.visibility === 'private' ? 'private' : 'space',
        }),
      );
    if (segments[0] === 'resources' && segments[1] && segments[2] === 'sync' && method === 'POST') {
      const page = await store.resource(segments[1]);
      if (!page || !(await store.canReadResource(me.id, page)))
        throw new AccessError('Not available.');
      if (await github.follows(page.id)) await github.pull(page.id);
      else await connectors.pull(page.id);
      return send(res, 200, { ok: true });
    }
    if (segments[0] === 'resources' && segments[1] && segments[2] === 'layout' && method === 'POST')
      return send(
        res,
        200,
        await store.setSheetLayout(me.id, segments[1], {
          formats: input.formats,
          widths: input.widths,
          freeze: input.freeze,
          filter: input.filter,
        }),
      );
    if (path === '/api/reads' && method === 'POST') {
      await store.markRead(me.id, str('conversationId'));
      return send(res, 200, { ok: true });
    }
    if (path === '/api/agents' && method === 'POST')
      return send(
        res,
        200,
        await store.newAgent(me.id, {
          name: str('name'),
          purpose: str('purpose'),
          instructions: str('instructions'),
          spaceId: str('spaceId') || null,
          template: str('template') || null,
        }),
      );
    if (path === '/api/skills' && method === 'POST')
      return send(
        res,
        200,
        await store.createSkill(me.id, {
          spaceId: str('spaceId'),
          name: str('name'),
          description: str('description'),
          body: str('body'),
        }),
      );
    if (segments[0] === 'skills' && segments[1] && method === 'PATCH')
      return send(
        res,
        200,
        await store.updateSkill(me.id, segments[1], {
          ...(typeof input.name === 'string' ? { name: input.name } : {}),
          ...(typeof input.description === 'string' ? { description: input.description } : {}),
          ...(typeof input.body === 'string' ? { body: input.body } : {}),
        }),
      );
    if (segments[0] === 'skills' && segments[1] && method === 'DELETE') {
      await store.deleteSkill(me.id, segments[1]);
      return send(res, 200, { ok: true });
    }
    if (segments[0] === 'agents' && segments[1] && segments[2] === 'skills' && method === 'POST') {
      await store.setAgentSkill(me.id, segments[1], str('skillId'), input.on !== false);
      return send(res, 200, { ok: true });
    }
    if (path === '/api/goals' && method === 'POST')
      return send(
        res,
        200,
        await store.createGoal(me.id, {
          spaceId: str('spaceId'),
          title: str('title'),
          sourceMessageId: str('sourceMessageId') || null,
          resourceId: str('resourceId') || null,
          initiativeId: str('initiativeId') || null,
          ...(typeof input.status === 'string' ? { status: input.status as GoalStatus } : {}),
          ownerId: str('ownerId') || null,
          agentId: str('agentId') || null,
          due: str('due') || null,
          linkId: str('linkId') || null,
        }),
      );
    if (segments[0] === 'goals' && segments[1] && method === 'PATCH')
      return send(
        res,
        200,
        await store.updateGoal(me.id, segments[1], {
          ...(typeof input.title === 'string' ? { title: input.title } : {}),
          ...('ownerId' in input ? { ownerId: input.ownerId ? String(input.ownerId) : null } : {}),
          ...('agentId' in input ? { agentId: input.agentId ? String(input.agentId) : null } : {}),
          ...('due' in input ? { due: input.due ? String(input.due) : null } : {}),
          ...(typeof input.done === 'boolean' ? { done: input.done } : {}),
          ...(typeof input.status === 'string' ? { status: input.status as GoalStatus } : {}),
          ...('initiativeId' in input
            ? { initiativeId: input.initiativeId ? String(input.initiativeId) : null }
            : {}),
          ...('linkId' in input ? { linkId: input.linkId ? String(input.linkId) : null } : {}),
          ...('beforeId' in input
            ? { beforeId: input.beforeId ? String(input.beforeId) : null }
            : {}),
        }),
      );
    if (segments[0] === 'goals' && segments[1] && segments[2] === 'move' && method === 'POST') {
      await store.moveGoal(me.id, segments[1], input.direction === 'up' ? 'up' : 'down');
      return send(res, 200, { ok: true });
    }
    if (segments[0] === 'agents' && segments[1] && segments[2] === 'retire' && method === 'POST')
      return send(res, 200, await store.retireAgent(me.id, segments[1]));
    if (segments[0] === 'goals' && segments[1] && method === 'DELETE') {
      await store.deleteGoal(me.id, segments[1]);
      return send(res, 200, { ok: true });
    }
    if (path === '/api/initiatives' && method === 'POST')
      return send(
        res,
        200,
        await store.createInitiative(me.id, {
          spaceId: str('spaceId'),
          title: str('title'),
          detail: str('detail'),
          due: str('due') || null,
        }),
      );
    if (segments[0] === 'initiatives' && segments[1] && !segments[2] && method === 'PATCH')
      return send(
        res,
        200,
        await store.updateInitiative(me.id, segments[1], {
          ...(typeof input.title === 'string' ? { title: input.title } : {}),
          ...(typeof input.detail === 'string' ? { detail: input.detail } : {}),
          ...('ownerId' in input ? { ownerId: input.ownerId ? String(input.ownerId) : null } : {}),
          ...('due' in input ? { due: input.due ? String(input.due) : null } : {}),
          ...(typeof input.status === 'string' ? { status: input.status as InitiativeStatus } : {}),
        }),
      );
    if (
      segments[0] === 'initiatives' &&
      segments[1] &&
      segments[2] === 'move' &&
      method === 'POST'
    ) {
      await store.moveInitiative(me.id, segments[1], input.direction === 'up' ? 'up' : 'down');
      return send(res, 200, { ok: true });
    }
    if (segments[0] === 'initiatives' && segments[1] && !segments[2] && method === 'DELETE') {
      await store.deleteInitiative(me.id, segments[1]);
      return send(res, 200, { ok: true });
    }
    if (segments[0] === 'agents' && segments[1] && method === 'PATCH')
      return send(
        res,
        200,
        await store.updateAgent(me.id, segments[1], {
          ...(typeof input.name === 'string' ? { name: input.name } : {}),
          ...(typeof input.purpose === 'string' ? { purpose: input.purpose } : {}),
          ...(typeof input.instructions === 'string' ? { instructions: input.instructions } : {}),
          ...(typeof input.hue === 'number' ? { hue: input.hue } : {}),
          ...(typeof input.form === 'string' ? { form: input.form } : {}),
          ...(typeof input.approvals === 'string' ? { approvals: input.approvals } : {}),
        }),
      );
    if (segments[0] === 'agents' && segments[1] && segments[2] === 'watches') {
      if (method === 'POST')
        return send(
          res,
          200,
          await store.setWatch(me.id, segments[1], str('resourceId'), str('rule')),
        );
      if (method === 'DELETE' && segments[3]) {
        await store.dropWatch(me.id, segments[1], segments[3]);
        return send(res, 200, { ok: true });
      }
    }
    if (path === '/api/folders' && method === 'POST')
      return send(
        res,
        200,
        await store.createFolder(me.id, {
          spaceId: str('spaceId'),
          title: str('title'),
          parentId: str('parentId') || null,
        }),
      );
    // A space's library: what is kept there as context, a link saved with its text, a search.
    if (path === '/api/library' && method === 'GET') {
      const query = new URL(req.url ?? '/', 'http://local').searchParams;
      const spaceId = query.get('spaceId') ?? '';
      const q = query.get('q')?.trim() ?? '';
      if (q)
        return send(res, 200, {
          hits: await searchLibrary(store, me.id, spaceId, q.slice(0, 500), libraryVectors),
        });
      return send(res, 200, {
        pageIds: (await libraryOf(store, me.id, spaceId)).map((r) => r.id),
      });
    }
    if (path === '/api/library/link' && method === 'POST') {
      // Each saved link is a request from this server to someone else's: a few a minute each.
      const seen = linkTries.get(me.id);
      const fresh = !seen || Date.now() - seen.at > 60_000;
      linkTries.set(me.id, fresh ? { n: 1, at: Date.now() } : { n: seen.n + 1, at: seen.at });
      if (!fresh && seen.n >= 20) throw new InputError('Too many links at once. Wait a minute.');
      return send(
        res,
        200,
        await saveLink(
          store,
          me.id,
          {
            spaceId: str('spaceId'),
            url: str('url'),
            visibility: input.visibility === 'private' ? 'private' : 'space',
          },
          (host) => linkHosts.has(host),
        ),
      );
    }
    if (path === '/api/resources' && method === 'POST')
      return send(
        res,
        200,
        await store.createResource(me.id, {
          spaceId: str('spaceId'),
          kind: [...PAGE_KINDS, ...CANVAS_KINDS].find((k) => k === input.kind) ?? 'doc',
          title: str('title'),
          body: ownLink(str('body'), null),
          visibility: input.visibility === 'private' ? 'private' : 'space',
          parentId: str('parentId') || null,
          placement: placement(input.placement),
          style: str('style') || null,
          source:
            input.source && typeof input.source.name === 'string'
              ? { name: input.source.name, type: String(input.source.type ?? 'file') }
              : null,
          library: input.library === true,
        }),
      );
    if (
      segments[0] === 'resources' &&
      segments[1] &&
      segments[2] === 'restore' &&
      method === 'POST'
    )
      return send(res, 200, await store.restoreResource(me.id, segments[1]));
    if (segments[0] === 'resources' && segments[1]) {
      if (segments[2] === 'revisions' && method === 'GET')
        return send(res, 200, await store.revisions(me.id, segments[1]));
      // A live editor's save from a history that has since been replaced is dropped.
      if (
        method === 'PATCH' &&
        input.collab === true &&
        typeof input.body === 'string' &&
        !collab.acceptsSave(segments[1], str('epoch'), input.body)
      )
        return send(res, 200, await store.resource(segments[1]));
      if (method === 'PATCH')
        return send(
          res,
          200,
          await store.updateResource(me.id, segments[1], {
            ...(typeof input.title === 'string' ? { title: input.title } : {}),
            // A browser page's contents are only ever what its browser shows.
            ...(typeof input.body === 'string' &&
            (await store.resource(segments[1]))?.kind !== 'browser'
              ? { body: ownLink(input.body, (await store.resource(segments[1]))?.body ?? null) }
              : {}),
            ...('placement' in input ? { placement: placement(input.placement) } : {}),
            ...('style' in input ? { style: str('style') || null } : {}),
            ...('parentId' in input ? { parentId: str('parentId') || null } : {}),
            ...(typeof input.archived === 'boolean' ? { archived: input.archived } : {}),
            ...(typeof input.pinned === 'boolean' ? { pinned: input.pinned } : {}),
            ...(typeof input.library === 'boolean' ? { library: input.library } : {}),
            ...('name' in input ? { name: str('name') || null } : {}),
            ...('fields' in input ? { fields: input.fields as [string, string][] | null } : {}),
            ...(input.visibility === 'private' || input.visibility === 'space'
              ? { visibility: input.visibility }
              : {}),
          }),
        );
      if (method === 'DELETE') {
        await store.deleteResource(me.id, segments[1]);
        return send(res, 200, { ok: true });
      }
    }
    if (segments[0] === 'agent-requests' && segments[1] && method === 'POST') {
      if (segments[2] === 'draft')
        return send(res, 200, await store.draftAgentRequest(me.id, segments[1]));
      if (segments[2] === 'send')
        return send(res, 200, await store.sendAgentRequest(me.id, segments[1], str('text')));
      if (segments[2] === 'decline')
        return send(res, 200, await store.declineAgentRequest(me.id, segments[1]));
    }
    if (segments[0] === 'approvals' && segments[1] && segments[2] === 'undo' && method === 'POST')
      return send(res, 200, await store.undoApproval(me.id, segments[1]));
    if (segments[0] === 'approvals' && segments[1] && method === 'POST')
      return send(
        res,
        200,
        await store.decideApproval(
          me.id,
          segments[1],
          input.decision === 'approved' ? 'approved' : 'declined',
          typeof input.body === 'string' ? input.body : undefined,
        ),
      );
    if (segments[0] === 'jobs' && segments[1] && segments[2] === 'stop' && method === 'POST') {
      await store.stopJob(me.id, segments[1]);
      return send(res, 200, { ok: true });
    }
    if (path === '/api/routines' && method === 'POST')
      return send(
        res,
        200,
        await store.createRoutine(me.id, {
          agentId: str('agentId'),
          instruction: str('instruction'),
          cadence: str('cadence'),
          weekday: input.weekday === undefined ? null : Number(input.weekday),
          time: str('time'),
          tzOffset: Number(input.tzOffset),
          conversationId: str('conversationId') || null,
        }),
      );
    if (segments[0] === 'routines' && segments[1] && method === 'DELETE') {
      await store.deleteRoutine(me.id, segments[1]);
      return send(res, 200, { ok: true });
    }
    if (segments[0] === 'assignments' && segments[2] === 'stop' && method === 'POST') {
      await store.stopAssignment(me.id, segments[1]);
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: 'Not found.' });
  }

  /**
   * A built file as the client takes it: the .br or .gz copy written at build time
   * (scripts/precompress.mjs), compressed here when that copy is missing, or as it is.
   */
  async function encoded(file: string, req: IncomingMessage) {
    const encoding = COMPRESSIBLE.has(extname(file))
      ? pickEncoding(req.headers['accept-encoding'])
      : null;
    if (encoding) {
      const copy = await readFile(`${file}.${encoding === 'br' ? 'br' : 'gz'}`).catch(() => null);
      if (copy) return { content: copy, encoding };
    }
    const content = await readFile(file);
    if (!encoding || content.length < COMPRESS_MIN_BYTES) return { content, encoding: null };
    return { content: await compress(content, encoding), encoding };
  }

  async function serveStatic(req: IncomingMessage, res: ServerResponse, path: string) {
    if (!staticDir) return send(res, 404, { error: 'Not found.' });
    const root = normalize(staticDir.endsWith(sep) ? staticDir : staticDir + sep);
    let file = normalize(join(root, decodeURIComponent(path)));
    if (!file.startsWith(root)) return send(res, 404, { error: 'Not found.' });
    try {
      if (!(await stat(file)).isFile()) throw new Error();
    } catch {
      file = join(root, 'index.html');
    }
    try {
      const page = file.endsWith('index.html');
      const { content, encoding } = await encoded(file, req);
      res.writeHead(200, {
        'content-type': types[extname(file)] ?? 'application/octet-stream',
        ...(COMPRESSIBLE.has(extname(file)) ? { vary: 'accept-encoding' } : {}),
        ...(encoding ? { 'content-encoding': encoding } : {}),
        'x-content-type-options': 'nosniff',
        // Built files carry a fingerprint in their name and never change; the page itself is always fresh.
        'cache-control': page ? 'no-cache' : 'public, max-age=31536000, immutable',
        ...(page
          ? {
              'content-security-policy': googleClientId
                ? // Google's sign-in button loads its script, styles and frame from accounts.google.com.
                  "default-src 'self'; script-src 'self' https://accounts.google.com/gsi/client; frame-src https://accounts.google.com/gsi/; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style; font-src 'self' data:; connect-src 'self' https://accounts.google.com/gsi/; frame-ancestors 'none'; base-uri 'self'"
                : "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'",
              // Google's button needs the origin in the referrer.
              'referrer-policy': googleClientId ? 'strict-origin-when-cross-origin' : 'same-origin',
              'x-frame-options': 'DENY',
            }
          : {}),
      });
      res.end(content);
    } catch {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('The app has not been built yet. Run `npm start` (or `npm run build`).');
    }
  }

  // Requests still being answered, so close() can wait for them before the database goes: a
  // long poll whose client went away is still reading when the server stops listening.
  const answering = new Set<Promise<void>>();
  const server = createServer((req, res) => {
    const work = respond(req, res).catch((error) => console.error(error));
    answering.add(work);
    void work.finally(() => answering.delete(work));
  });
  const respond = async (req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(req.url ?? '/', 'http://local').pathname;
    try {
      if (path === '/healthz') {
        const ok = await databaseAnswers(store.sql);
        const body = {
          ok,
          version: store.version,
          ...storageFor(options.database),
          files: store.files?.kind ?? 'inline',
          ...(noBackupFolder ? { backups: POSTGRES_BACKUPS } : backupHealth(backups)),
        };
        return send(
          res,
          ok ? 200 : 503,
          ok ? body : { ...body, error: 'The database is not answering.' },
        );
      }
      // The connector that wakes an agent on someone's own computer (server/connect.ts).
      if (path === CONNECTOR_PATH && (req.method === 'GET' || req.method === 'HEAD')) {
        const tarball = connectorTarball();
        res.writeHead(200, {
          'content-type': 'application/gzip',
          'content-length': tarball.length,
          'cache-control': 'no-cache',
        });
        return void res.end(req.method === 'HEAD' ? undefined : tarball);
      }
      // Outside agents sign in here with their seat's token (server/mcp.ts).
      if (path === '/mcp') return await mcp.handle(req, res, origin(req));
      // Browser sign-in for those agents, so they need no pasted token (server/oauth.ts).
      if (path.startsWith('/.well-known/oauth-') || path.startsWith('/oauth/'))
        if (await oauth.handle(req, res, path, origin(req), await store.userForToken(cookie(req))))
          return;
      if (path.startsWith('/api/')) await api(req, res, path);
      else await serveStatic(req, res, path);
    } catch (error) {
      const status =
        error instanceof AccessError || error instanceof InputError ? error.status : 500;
      if (status === 500) console.error(error);
      if (!res.headersSent)
        await send(res, status, {
          error: status === 500 ? 'Server error.' : (error as Error).message,
        });
    }
  };

  let closed = false;
  return {
    server,
    store,
    live,
    engine,
    connectors,
    github,
    mcpServers,
    ownAi,
    browsers,
    collab,
    seats,
    webhooks,
    asks,
    mcp,
    runtime,
    /** Waits for the purge under way, such as the one each start runs. */
    purged: () => purging,
    /** Waits for sign-in emails still going out. */
    mailed: () => mailing,
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      clearInterval(quietCheck);
      live.close();
      clearInterval(purgeTimer);
      await engine.stop();
      await webhooks.stop();
      asks.stop();
      mcp.stop();
      connectors.close();
      github.close();
      mcpServers.close();
      await collab.stop();
      await browsers.stop();
      for (const res of streams.keys()) res.end();
      await new Promise((resolve) => server.close(resolve));
      while (answering.size) await Promise.allSettled([...answering]);
      await purging;
      await mailing;
      await store.sql.close();
    },
  };
}

/**
 * A sheet's link to Excel or Google Sheets reads and writes with the sign-in of whoever linked it,
 * so only the connector sets it: a body sent from outside keeps the page's own link, or none.
 */
function ownLink(body: string, current: string | null) {
  let parsed: any;
  try {
    parsed = JSON.parse(body);
  } catch {
    return body;
  }
  if (!parsed || typeof parsed !== 'object' || !('link' in parsed)) {
    const kept = current ? readSheet(current).link : null;
    return kept && parsed && typeof parsed === 'object' && Array.isArray(parsed.rows)
      ? JSON.stringify({ ...parsed, link: kept })
      : body;
  }
  const { link: _ignored, ...rest } = parsed;
  const kept = current ? readSheet(current).link : null;
  return JSON.stringify(kept ? { ...rest, link: kept } : rest);
}

function placement(value: any) {
  if (!value || typeof value !== 'object') return null;
  const numbers = ['x', 'y', 'width', 'height'].map((k) => Number(value[k]));
  if (!numbers.every(Number.isFinite)) return null;
  const [x, y, width, height] = numbers;
  return {
    x: Math.max(0, x),
    y: Math.max(0, y),
    width: Math.max(48, width),
    height: Math.max(24, height),
  };
}
