import { cellEdits, colName } from '../shared/formula.ts';
import { MAX_COLS, MAX_ROWS, readRange, readSheet } from '../shared/sheet.ts';
import { readOp, runOp } from '../shared/sheetOps.ts';
import { agentTemplate } from '../shared/agentTemplates.ts';
import { layoutAdds, storedCanvasOp } from '../shared/canvasOps.ts';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { keep, some } from './async.ts';
import { list, oneOf, type Sql, type Value } from './sql/index.ts';
import { passageVectors, type PassageVectors } from './sql/vectors.ts';
import { dataUrlBytes, decodeDataUrl, UPLOAD_LIMIT_MB, type FileStore } from './files.ts';
import { filePointer, isPictureBody, PICTURE_TYPES } from '../shared/files.ts';
import { replaceInDeck } from '../shared/deck.ts';
import {
  CANVAS_KINDS,
  AGENT_FORMS,
  MAX_QUOTE,
  GOAL_STATUSES,
  INITIATIVE_STATUSES,
  PAGE_KINDS,
  REACTIONS,
  SHAPES,
  STICKY_COLORS,
  followsGitHub,
  isPage,
} from '../shared/types.ts';
import type {
  AgentRequest,
  ApprovalLevel,
  BrowserBody,
  Watch,
  Anchor,
  Approval,
  Assignment,
  Routine,
  Character,
  Conversation,
  Goal,
  GoalStatus,
  Id,
  Initiative,
  InitiativeStatus,
  Job,
  JobKind,
  JobStatus,
  Member,
  Message,
  Placement,
  Presence,
  Proposal,
  Resource,
  SendRequest,
  SheetFormat,
  SheetLink,
  Snapshot,
  Skill,
  Space,
  User,
} from '../shared/types.ts';

export class AccessError extends Error {
  status = 403;
}
export class InputError extends Error {
  status = 400;
}
/** An upload over the size limit (UPLOAD_LIMIT_MB). */
export class TooLargeError extends InputError {
  status = 413;
}
/** A change made from a copy that is out of date: someone saved the page since. */
/** A page's text with `find` replaced once: in a deck, within its slides. Null when not there. */
function replaceText(page: Resource, find: string, replace: string): string | null {
  if (page.kind === 'deck') return replaceInDeck(page.body, find, replace);
  return page.body.includes(find) ? page.body.replace(find, () => replace) : null;
}

export class StaleError extends Error {
  status = 409;
}

/** What someone at the shared-workspace cap is told (WORKSPACES_PER_PERSON). */
export const workspaceCapNote = (cap: number) =>
  `Each person can own ${cap === 1 ? 'one workspace' : `${cap} workspaces`} on this server. Delete one of yours or hand it over to start another. You can still join others with an invite link.`;

const now = () => new Date().toISOString();
const hash = (token: string) => createHash('sha256').update(token).digest('base64url');
const later = (ms: number) => new Date(Date.now() + ms).toISOString();
/** How long an emailed sign-in or confirmation link works. */
export const EMAIL_LINK_MINUTES = 15;
export const normalEmail = (email: string) =>
  String(email ?? '')
    .trim()
    .toLowerCase();
export const validEmail = (email: string) =>
  email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
const id = () => randomUUID();
const fileUrl = (file: { id: string; key: string }) =>
  `/api/files/${file.id}.${file.key.split('.').pop()}`;
const json = (value: unknown) => (value == null ? null : JSON.stringify(value));
export const titleFrom = (body: string) =>
  body.trim().split('\n')[0].trim().slice(0, 60) || 'Untitled';
const parse = <T>(value: unknown): T | null => {
  if (typeof value !== 'string' || !value) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};

const humanColors = ['#b4443c', '#2f6fb3', '#2f8a57', '#8a55b5', '#b86a1f', '#1f8a8a', '#b03f7c'];
const shapes: Character['shape'][] = ['round', 'tall', 'wide'];
const eyes: Character['eyes'][] = ['dot', 'arc'];

type Row = Record<string, any>;
const styleFor = (kind: string, style: unknown): string | null => {
  if (kind === 'note') return style === 'heading' ? 'heading' : null;
  if (kind === 'sticky')
    return (STICKY_COLORS as readonly string[]).includes(style as string)
      ? (style as string)
      : 'yellow';
  if (kind === 'shape')
    return (SHAPES as readonly string[]).includes(style as string) ? (style as string) : 'rect';
  return null;
};

const toUser = (r: Row): User => ({
  id: r.id,
  name: r.name,
  color: r.color,
  kind: r.kind,
  ...(r.character ? { character: parse<Character>(r.character)! } : {}),
  ...(r.owner_id ? { ownerId: r.owner_id } : {}),
  ...(r.space_id ? { spaceId: r.space_id } : {}),
  ...(r.role ? { role: r.role } : {}),
  ...(r.kind === 'agent'
    ? {
        purpose: r.purpose ?? '',
        instructions: r.instructions ?? '',
        retired: !!r.retired,
        approvals: (['ask', 'small', 'plan'].includes(r.approvals)
          ? r.approvals
          : 'ask') as ApprovalLevel,
      }
    : {}),
});
/**
 * On Postgres, holds the rows a transaction read until it ends, so a change worked out from them
 * is not lost to another saved meanwhile. SQLite has only one writer, so it needs nothing.
 */
/** The fields of a new message beyond who said what where. Each is stored as JSON or a flag. */
type MessageFields = {
  anchor?: unknown;
  addressedTo?: Id | null;
  replyTo?: Id | null;
  jobId?: Id | null;
  approvalId?: Id | null;
  runtime?: string | null;
  delegated?: boolean;
  embed?: unknown;
  sources?: Id[] | null;
  context?: unknown;
  sharedFrom?: unknown;
  asked?: unknown;
  replies?: string[] | null;
  read?: string[] | null;
  used?: string[] | null;
};
/** The insert for a new message, as a query and its values. */
const messageRow = (
  messageId: Id,
  conversationId: Id,
  authorId: Id,
  text: string,
  f: MessageFields = {},
): [string, ...Value[]] => [
  `insert into messages (id, conversation_id, author_id, text, anchor, addressed_to, reply_to, job_id,
   approval_id, runtime, created_at, delegated, embed, sources, context, shared_from, asked, replies, read, used)
   values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  messageId,
  conversationId,
  authorId,
  text,
  json(f.anchor ?? null),
  f.addressedTo ?? null,
  f.replyTo ?? null,
  f.jobId ?? null,
  f.approvalId ?? null,
  f.runtime ?? null,
  now(),
  f.delegated ? 1 : 0,
  json(f.embed ?? null),
  json(f.sources ?? null),
  json(f.context ?? null),
  json(f.sharedFrom ?? null),
  json(f.asked ?? null),
  json(f.replies ?? null),
  json(f.read ?? null),
  json(f.used ?? null),
];
/** Marks a conversation read for someone, as of now. */
/** The page a person's agent keeps about them in their private space. */
const ABOUT_YOU = {
  kind: 'doc',
  title: 'About you',
  body: '# About you\n\nYour agent keeps this page current from what you bring into your private space and what you tell it in private chats, in any workspace. It links to the pages it makes from your sources. Only you and your agent can read it.',
  visibility: 'private',
  role: 'orientation',
} as const;
const AGENT_COUNT = `select count(*) n from users where kind = 'agent'`;
const MEMBER = 'insert into members (space_id, user_id, role) values (?, ?, ?)';
const READ = `insert into reads (user_id, conversation_id, last_read_at) values (?, ?, ?)
  on conflict (user_id, conversation_id) do update set last_read_at = excluded.last_read_at`;
/**
 * Holds a lock on a key until the transaction ends, so two finds-or-makes of the same thing take
 * turns on Postgres. SQLite transactions already take turns.
 */
const lockKey = async (tx: Sql, key: string) => {
  if (tx.dialect === 'postgres') await tx.get('select pg_advisory_xact_lock(hashtext(?))', key);
};
const lockingRead = (tx: Sql, query: string) =>
  tx.dialect === 'postgres' ? `${query} for update` : query;

type NewResource = {
  spaceId: Id;
  kind: Resource['kind'];
  title: string;
  body: string;
  visibility: Resource['visibility'];
  parentId?: Id | null;
  placement?: Placement | null;
  role?: Resource['role'];
};

type ResourcePatch = {
  title?: string;
  body?: string;
  placement?: Placement | null;
  visibility?: Resource['visibility'];
  style?: string | null;
  parentId?: Id | null;
  archived?: boolean;
  pinned?: boolean;
  /** The page's link name; null or '' takes it away. */
  name?: string | null;
  /** All of the page's fields, replacing the ones it had; null or [] takes them away. */
  fields?: [string, string][] | null;
  /** In the space's library: kept as context and reference. */
  library?: boolean;
};

type Meta = { name?: string; fields?: [string, string][]; library?: true };
/** A page's link name and fields, checked: no more than a page can sensibly show. */
export function cleanMeta(name: unknown, fields: unknown): Meta {
  const meta: Meta = {};
  const n = typeof name === 'string' ? name.trim().slice(0, 120) : '';
  if (n) meta.name = n;
  if (fields !== undefined && fields !== null && !Array.isArray(fields))
    throw new InputError('fields is a list of [name, value] pairs.');
  const seen = new Set<string>();
  const list: [string, string][] = [];
  for (const pair of (fields as unknown[] | null) ?? []) {
    if (!Array.isArray(pair) || typeof pair[0] !== 'string')
      throw new InputError('fields is a list of [name, value] pairs.');
    const key = pair[0].trim();
    if (!/^[A-Za-z_][\w-]{0,39}$/.test(key))
      throw new InputError(`"${key.slice(0, 40)}" isn't a field name: letters, digits, - and _.`);
    if (seen.has(key)) continue;
    seen.add(key);
    list.push([
      key,
      String(pair[1] ?? '')
        .replace(/[\r\n]+/g, ' ')
        .slice(0, 2000),
    ]);
  }
  if (list.length > 60) throw new InputError('A page holds 60 fields at most.');
  if (list.length) meta.fields = list;
  return meta;
}

const toResource = (r: Row): Resource => ({
  id: r.id,
  spaceId: r.space_id,
  parentId: r.parent_id,
  kind: r.kind,
  title: r.title,
  body: r.body,
  visibility: r.visibility,
  ownerId: r.owner_id,
  placement: parse<Placement>(r.placement),
  ...(r.role ? { role: r.role } : {}),
  ...(r.style ? { style: r.style as string } : {}),
  ...(r.source ? { source: parse<NonNullable<Resource['source']>>(r.source)! } : {}),
  ...(r.archived ? { archived: true } : {}),
  ...(r.pinned ? { pinned: true } : {}),
  ...(parse<Meta>(r.meta) ?? {}),
  updatedAt: r.updated_at,
  updatedBy: r.updated_by,
});
const toMessage = (r: Row): Message => ({
  id: r.id,
  conversationId: r.conversation_id,
  authorId: r.author_id,
  text: r.text,
  anchor: parse<Anchor>(r.anchor),
  addressedTo: r.addressed_to,
  delegated: !!r.delegated,
  replyTo: r.reply_to,
  jobId: r.job_id,
  approvalId: r.approval_id,
  runtime: r.runtime,
  resolved: !!r.resolved,
  embed: parse<Message['embed']>(r.embed),
  sourceIds: parse<Id[]>(r.sources) ?? [],
  sharedFrom: parse<Message['sharedFrom']>(r.shared_from),
  asked: parse<Message['asked']>(r.asked),
  replies: parse<string[]>(r.replies) ?? [],
  read: parse<string[]>(r.read) ?? [],
  used: parse<string[]>(r.used) ?? [],
  reactions: [],
  createdAt: r.created_at,
});
const toWatch = (r: Row): Watch => ({
  agentId: r.agent_id,
  resourceId: r.resource_id,
  rule: r.rule,
  setBy: r.set_by,
});
const toAgentRequest = (r: Row): AgentRequest => ({
  id: r.id,
  spaceId: r.space_id,
  fromUserId: r.from_user,
  fromAgentId: r.from_agent,
  toUserId: r.to_user,
  request: r.request,
  status: r.status,
  draftId: r.draft_id,
  answer: r.answer,
  createdAt: r.created_at,
});
const toJob = (r: Row): Job => ({
  id: r.id,
  agentId: r.agent_id,
  spaceId: r.space_id,
  conversationId: r.conversation_id,
  kind: r.kind,
  status: r.status,
  request: r.request,
  targetResourceId: r.target_resource_id,
  runtime: r.runtime,
  error: r.error,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
const toAssignment = (r: Row): Assignment => ({
  id: r.id,
  agentId: r.agent_id,
  spaceId: r.space_id,
  conversationId: r.conversation_id,
  instruction: r.instruction,
  createdBy: r.created_by,
  active: !!r.active,
  lastRunAt: r.last_run_at,
  createdAt: r.created_at,
});
const toRoutine = (r: Row): Routine => ({
  id: r.id,
  agentId: r.agent_id,
  spaceId: r.space_id,
  conversationId: r.conversation_id,
  instruction: r.instruction,
  cadence: r.cadence,
  weekday: r.weekday ?? null,
  time: r.time,
  tzOffset: Number(r.tz_offset),
  createdBy: r.created_by,
  lastRunAt: r.last_run_at,
  createdAt: r.created_at,
});

/**
 * When a routine last should have run, at or before `at`: today's time if it has passed and today
 * fits the cadence, else the most recent earlier day that fits.
 */
export function lastOccurrence(
  r: Pick<Routine, 'cadence' | 'weekday' | 'time' | 'tzOffset'>,
  at: Date,
) {
  const [hh, mm] = r.time.split(':').map(Number);
  const local = new Date(at.getTime() - r.tzOffset * 60_000);
  for (let back = 0; back < 8; back++) {
    const day = new Date(
      Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - back, hh, mm),
    );
    const weekday = day.getUTCDay();
    const fits =
      r.cadence === 'daily' ||
      (r.cadence === 'weekdays' && weekday >= 1 && weekday <= 5) ||
      (r.cadence === 'weekly' && weekday === r.weekday);
    const real = new Date(day.getTime() + r.tzOffset * 60_000);
    if (fits && real <= at) return real;
  }
  return null;
}

const toApproval = (r: Row): Approval => ({
  id: r.id,
  jobId: r.job_id,
  spaceId: r.space_id,
  agentId: r.agent_id,
  proposal: parse<Proposal>(r.proposal)!,
  status: r.status,
  decidedBy: r.decided_by,
  resultResourceId: r.result_resource_id,
  createdAt: r.created_at,
});

/**
 * What a change touched, so open browsers are sent those records (as each reader may see them)
 * instead of fetching everything again. A change that says nothing makes every browser fetch its
 * snapshot again (`server/live.ts`).
 */
export type Touched = {
  resources?: Id[];
  messages?: Id[];
  conversations?: Id[];
  /** Who may see what changed in ways a record can't say (sharing, membership): fetch it all. */
  resync?: true;
  jobs?: Id[];
  approvals?: Id[];
  /**
   * The small lists changed (people, agents, members, goals, skills, requests, connectors…):
   * everyone (`parts`) or these people (`partsFor`) are sent them again, as their snapshot has them.
   */
  parts?: true;
  partsFor?: Id[];
  /** …or the members of these spaces. */
  partsIn?: Id[];
  /** Who may see what changed in ways no record says (membership, sharing): these spaces' members… */
  spaces?: Id[];
  /** …and these people fetch their whole snapshot again. */
  users?: Id[];
  /** These people read a conversation: their own read marks go to them. */
  reads?: Id[];
};
export type ChangeEvent = (
  | { type: 'message'; message: Message }
  | { type: 'resource'; resource: Resource; actorId: Id }
  /** A message was marked Decided, or unmarked: the workspace summary lists decisions. */
  | { type: 'decided'; spaceId: Id }
  | { type: 'other' }
) & { touched?: Touched };

/** The records a change touched, from what it says, or nothing known (everyone refetches). */
export function touchedBy(event: ChangeEvent): Touched {
  if (event.touched) return event.touched;
  if (event.type === 'message') return { messages: [event.message.id] };
  if (event.type === 'resource') return { resources: [event.resource.id] };
  return { resync: true };
}

type StoreOptions = { closed?: boolean; files?: FileStore | null; uploadLimit?: number };

/** A file kept outside the database, waiting for its `files` row. */
type StoredFile = { id: string; spaceId: Id; key: string; type: string; bytes: number };

export class Store {
  version = 0;
  private listeners = new Set<(event: ChangeEvent) => void>();
  /** The database, SQLite or Postgres, through the async layer (`server/sql/`). */
  readonly sql: Sql;
  /** Search vectors of pages' passages. Callers pass only pages the asker may read. */
  readonly vectors: PassageVectors;
  /** Invitation only: people outside your spaces are not visible and cannot be messaged. */
  closed = false;
  /**
   * Where uploaded files are kept (`server/files.ts`). Null keeps them inline in the page, as
   * `data:` URLs: the in-page build, which has nowhere else to put them.
   */
  readonly files: FileStore | null;
  /** The most one upload may hold, in bytes. */
  readonly uploadLimit: number;
  private constructor(sql: Sql, options: StoreOptions) {
    this.sql = sql;
    this.vectors = passageVectors(sql);
    this.closed = !!options.closed;
    this.files = options.files ?? null;
    this.uploadLimit = options.uploadLimit ?? UPLOAD_LIMIT_MB * 1024 * 1024;
  }

  /** A store on `sql`, its data brought up to date first. */
  static async open(sql: Sql, options: StoreOptions = {}) {
    const store = new Store(sql, options);
    await store.migrate();
    return store;
  }

  /** Data changes that older databases need, each safe to repeat. */
  private async migrate() {
    // Earlier versions kept loose pieces on one board per space. They now live on a canvas page.
    const loose = await this.sql.all(
      `select distinct space_id from resources where deleted = 0 and parent_id is null and kind in ('note','pin','image','plan')`,
    );
    for (const spaceId of new Set(loose.map((r) => r.space_id as Id)))
      await this.sql.transaction(async (tx) => {
        const space = await tx.get('select owner_id, kind from spaces where id = ?', spaceId);
        if (!space) return;
        const boardId = await this.addResource(tx, space.owner_id, {
          spaceId,
          kind: 'canvas',
          title: 'Board',
          body: '',
          visibility: space.kind === 'personal' ? 'private' : 'space',
        });
        await tx.run(
          `update resources set parent_id = ? where space_id = ? and deleted = 0 and parent_id is null and kind in ('note','pin','image','plan')`,
          boardId,
          spaceId,
        );
        await tx.run(
          `update resources set placement = null where space_id = ? and kind in ('doc','folder')`,
          spaceId,
        );
      });
    // Accounts made before private spaces had a context page get one.
    for (const row of await this.sql.all(
      `select s.id, s.owner_id from spaces s where s.kind = 'personal' and not exists (select 1 from resources r where r.space_id = s.id and r.role = 'orientation' and r.deleted = 0)`,
    ))
      await this.sql.transaction((tx) =>
        this.addResource(tx, row.owner_id as Id, { spaceId: row.id as Id, ...ABOUT_YOU }),
      );
  }

  onChange(listener: (event: ChangeEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  changed(event: ChangeEvent = { type: 'other' }) {
    this.version++;
    for (const listener of this.listeners) listener(event);
  }

  // ---------- identity ----------

  async profiles() {
    const rows = await this.sql.all(
      `select * from users where kind = 'human' order by created_at, rowid`,
    );
    return rows.map(toUser);
  }
  /** `sql` is the transaction to read in, when there is one. */
  async user(userId: Id, sql: Sql = this.sql) {
    const row = await sql.get('select * from users where id = ?', userId);
    return row ? toUser(row) : null;
  }
  /** A person's verified email: the Google one they signed in with, else one they confirmed. */
  async emailOf(userId: Id) {
    const row = await this.sql.get(
      `select email from identities where user_id = ? and email is not null
       order by case when subject like 'email:%' then 1 else 0 end limit 1`,
      userId,
    );
    return row?.email ? String(row.email) : null;
  }
  /** Every verified address a person can be sent a sign-in link at, Google's first. */
  async signInEmails(userId: Id) {
    const rows = await this.sql.all(
      `select subject, email from identities where user_id = ? and email is not null
       order by case when subject like 'email:%' then 1 else 0 end, email`,
      userId,
    );
    return rows.map((r) => ({
      email: String(r.email),
      from: String(r.subject).startsWith('email:') ? ('confirmed' as const) : ('google' as const),
    }));
  }
  /** The person a verified address belongs to, if any. Addresses match without regard to case. */
  async userByEmail(email: string) {
    const row = await this.sql.get(
      `select i.user_id from identities i join users u on u.id = i.user_id
       where lower(i.email) = ? and u.kind = 'human' order by i.rowid limit 1`,
      normalEmail(email),
    );
    return row ? await this.user(String(row.user_id)) : null;
  }
  /** The person who signed in with this Google account before, if any. */
  async googleUser(subject: string) {
    const row = await this.sql.get('select user_id from identities where subject = ?', subject);
    return row ? await this.user(String(row.user_id)) : null;
  }
  /** A new person from a Google account, under the first free version of their Google name. */
  async createGoogleUser(subject: string, googleName: string, email: string | null) {
    const base = googleName.trim().slice(0, 36) || 'Guest';
    let name = base;
    for (
      let n = 2;
      await this.sql.get(
        `select 1 from users where kind = 'human' and lower(name) = lower(?)`,
        name,
      );
      n++
    )
      name = `${base} ${n}`;
    const user = await this.createHuman(name);
    await this.sql.run(
      'insert into identities (subject, user_id, email) values (?, ?, ?)',
      subject,
      user.id,
      email,
    );
    return user;
  }
  async createHuman(rawName: string) {
    const name = rawName.trim().slice(0, 40);
    if (!name) throw new InputError('A name is required.');
    const userId = id();
    await this.sql.transaction(async (tx) => {
      // Two people taking the same name at once: the second waits, then finds it taken.
      await lockKey(tx, `human:${name.toLowerCase()}`);
      if (await tx.get(`select 1 from users where kind = 'human' and lower(name) = lower(?)`, name))
        throw new InputError(
          'That name is already on this server. Continue as that person instead.',
        );
      const count = Number((await tx.get(`select count(*) n from users where kind = 'human'`))!.n);
      const at = now();
      await tx.run(
        'insert into users (id, name, color, kind, created_at) values (?, ?, ?, ?, ?)',
        userId,
        name,
        humanColors[count % humanColors.length],
        'human',
        at,
      );
      const spaceId = id();
      await tx.run(
        'insert into spaces (id, kind, name, owner_id, created_at) values (?, ?, ?, ?, ?)',
        spaceId,
        'personal',
        'Personal',
        userId,
        at,
      );
      await tx.run(MEMBER, spaceId, userId, 'owner');
      const agentId = await this.addAgent(tx, `${name}'s agent`, {
        ownerId: userId,
        role: 'personal',
      });
      await tx.run(MEMBER, spaceId, agentId, 'agent');
      await this.addConversation(tx, 'agent-private', spaceId, 'Your agent', null, [
        userId,
        agentId,
      ]);
      await this.addResource(tx, userId, { spaceId, ...ABOUT_YOU });
    });
    this.changed({ type: 'other', touched: { parts: true } });
    return (await this.user(userId))!;
  }
  /** A new agent's row; its look follows how many agents there are already. */
  private agentRow(
    name: string,
    scope: { ownerId?: Id; spaceId?: Id; role: 'personal' | 'project' | 'outside' },
    taken: number,
  ): { agentId: Id; row: [string, ...Value[]] } {
    const agentId = id();
    const character: Character = {
      form: AGENT_FORMS[(taken * 4 + 1) % AGENT_FORMS.length],
      hue: (taken * 137 + 20) % 360,
      shape: shapes[Math.floor(Math.random() * shapes.length)],
      eyes: eyes[Math.floor(Math.random() * eyes.length)],
    };
    return {
      agentId,
      row: [
        'insert into users (id, name, color, kind, character, owner_id, space_id, role, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        agentId,
        name,
        `hsl(${character.hue} 35% 45%)`,
        'agent',
        json(character),
        scope.ownerId ?? null,
        scope.spaceId ?? null,
        scope.role,
        now(),
      ],
    };
  }
  /** A new agent, made in the transaction `tx`. */
  async addAgent(tx: Sql, name: string, scope: Parameters<Store['agentRow']>[1]) {
    const taken = Number((await tx.get(AGENT_COUNT))!.n);
    const { agentId, row } = this.agentRow(name, scope, taken);
    await tx.run(...row);
    return agentId;
  }
  /** A personal agent is edited by its owner; a project agent by any member of that project. */
  /** An agent this person may change: a workspace agent of theirs, or their own agent. */
  private async manageableAgent(actorId: Id, agentId: Id) {
    const agent = await this.user(agentId);
    if (!agent || agent.kind !== 'agent') throw new AccessError('Not available.');
    const allowed =
      agent.role === 'project'
        ? !!agent.spaceId && (await this.isMember(actorId, agent.spaceId))
        : agent.ownerId === actorId;
    if (!allowed) throw new AccessError('Not available.');
    return agent;
  }
  async updateAgent(
    actorId: Id,
    agentId: Id,
    patch: {
      name?: string;
      purpose?: string;
      instructions?: string;
      hue?: number;
      form?: string;
      approvals?: string;
    },
  ) {
    const agent = await this.manageableAgent(actorId, agentId);
    const name = patch.name === undefined ? agent.name : patch.name.trim().slice(0, 40);
    if (!name) throw new InputError('Give the agent a name.');
    const hue =
      typeof patch.hue === 'number' && Number.isFinite(patch.hue)
        ? ((Math.round(patch.hue) % 360) + 360) % 360
        : null;
    const form =
      patch.form && (AGENT_FORMS as readonly string[]).includes(patch.form) ? patch.form : null;
    await this.sql.transaction(async (tx) => {
      await tx.run(
        'update users set name = ?, purpose = ?, instructions = ? where id = ?',
        name,
        (patch.purpose ?? agent.purpose ?? '').slice(0, 300),
        (patch.instructions ?? agent.instructions ?? '').slice(0, 4000),
        agentId,
      );
      if (patch.approvals && ['ask', 'small', 'plan'].includes(patch.approvals))
        await tx.run('update users set approvals = ? where id = ?', patch.approvals, agentId);
      if (hue !== null)
        await tx.run(
          'update users set character = ?, color = ? where id = ?',
          json({ ...(agent.character ?? { shape: 'round', eyes: 'dot' }), hue }),
          `hsl(${hue} 35% 45%)`,
          agentId,
        );
      if (form) {
        const current =
          hue !== null
            ? { ...(agent.character ?? { shape: 'round', eyes: 'dot' }), hue }
            : (agent.character ?? { hue: 210, shape: 'round', eyes: 'dot' });
        await tx.run(
          'update users set character = ? where id = ?',
          json({ ...current, form }),
          agentId,
        );
      }
    });
    this.changed({ type: 'other', touched: { parts: true } });
    return (await this.user(agentId))!;
  }
  /** Retiring stops new work and ongoing responsibilities; the agent's history stays readable. */
  async retireAgent(actorId: Id, agentId: Id) {
    const agent = await this.manageableAgent(actorId, agentId);
    // Every workspace keeps its own agent: it is the workspace's front door.
    if (
      agent.role === 'project' &&
      agent.spaceId &&
      (await this.projectAgent(agent.spaceId))?.id === agentId
    )
      throw new InputError(
        'A workspace always keeps its own agent. You can rename it or change how it works.',
      );
    await this.sql.transaction(async (tx) => {
      await tx.run('update users set retired = 1 where id = ?', agentId);
      await tx.run('update assignments set active = 0 where agent_id = ?', agentId);
      await tx.run('update goals set agent_id = null where agent_id = ?', agentId);
    });
    this.changed({ type: 'other', touched: { parts: true } });
    return (await this.user(agentId))!;
  }
  async createSession(userId: Id) {
    if (!(await this.user(userId)) || (await this.user(userId))!.kind !== 'human')
      throw new InputError('Unknown person.');
    const token = randomBytes(24).toString('base64url');
    // Only a hash is kept, so the database alone never lets anyone sign in as someone.
    await this.sql.run('insert into sessions (token, user_id) values (?, ?)', hash(token), userId);
    return token;
  }
  async userForToken(token: string | undefined) {
    if (!token) return null;
    const row =
      (await this.sql.get('select user_id from sessions where token = ?', hash(token))) ??
      // Sessions made before tokens were hashed.
      (await this.sql.get('select user_id from sessions where token = ?', token));
    return row ? await this.user(row.user_id) : null;
  }
  async endSession(token: string | undefined) {
    if (token) await this.sql.run('delete from sessions where token in (?, ?)', hash(token), token);
  }

  // ---------- invitations and sign-in links ----------

  /** The space's current invite link, made if there is none. Anyone in a shared space may invite. */
  async invite(actorId: Id, spaceId: Id, fresh = false) {
    const space = await this.requireMember(actorId, spaceId);
    if (space.kind !== 'project') throw new InputError('Only shared spaces take invitations.');
    if (fresh) await this.sql.run('update invites set revoked = 1 where space_id = ?', spaceId);
    const current = await this.sql.get(
      'select * from invites where space_id = ? and revoked = 0 and expires_at > ? order by created_at desc limit 1',
      spaceId,
      now(),
    );
    if (current) return { token: current.token as string, expiresAt: current.expires_at as string };
    const token = randomBytes(18).toString('base64url');
    const expiresAt = later(14 * 86_400_000);
    await this.sql.run(
      'insert into invites (token, space_id, created_by, created_at, expires_at) values (?, ?, ?, ?, ?)',
      token,
      spaceId,
      actorId,
      now(),
      expiresAt,
    );
    return { token, expiresAt };
  }
  private async liveInvite(token: string) {
    const row = await this.sql.get(
      'select * from invites where token = ? and revoked = 0 and expires_at > ?',
      String(token ?? ''),
      now(),
    );
    if (!row)
      throw new AccessError('This invite link has expired or been replaced. Ask for a new one.');
    return row;
  }
  /** What an invite link leads to, shown before someone joins. */
  async inviteInfo(token: string) {
    const row = await this.liveInvite(token);
    return {
      spaceName: (await this.space(row.space_id))!.name,
      invitedBy: (await this.user(row.created_by))?.name ?? 'Someone',
    };
  }
  async acceptInvite(userId: Id, token: string) {
    const row = await this.liveInvite(token);
    await this.sql.run(
      'insert into members (space_id, user_id, role) values (?, ?, ?) on conflict do nothing',
      row.space_id,
      userId,
      'member',
    );
    await this.sql.run('update invites set uses = uses + 1 where token = ?', row.token);
    this.changed({ type: 'other', touched: { spaces: [row.space_id as Id] } });
    return (await this.space(row.space_id))!;
  }
  /** A one-time link to sign in as yourself on another device, good for fifteen minutes. */
  async signInLink(userId: Id) {
    const token = randomBytes(24).toString('base64url');
    await this.sql.run(
      'insert into signin_links (token_hash, user_id, expires_at, used) values (?, ?, ?, 0)',
      hash(token),
      userId,
      later(15 * 60_000),
    );
    return { token, expiresAt: later(15 * 60_000) };
  }
  async useSignInLink(token: string) {
    const row = await this.sql.get(
      'select * from signin_links where token_hash = ? and used = 0 and expires_at > ?',
      hash(String(token ?? '')),
      now(),
    );
    if (!row)
      throw new AccessError('This sign-in link has been used or has expired. Make a new one.');
    await this.sql.run('update signin_links set used = 1 where token_hash = ?', row.token_hash);
    return (await this.user(row.user_id))!;
  }
  /**
   * A link that confirms an address is theirs before it can be used to sign in. One use,
   * `EMAIL_LINK_MINUTES`. Confirming replaces any address they confirmed before.
   */
  async emailConfirmation(userId: Id, rawEmail: string) {
    const email = normalEmail(rawEmail);
    if (!validEmail(email)) throw new InputError('That does not look like an email address.');
    const token = randomBytes(24).toString('base64url');
    await this.sql.run(
      'insert into email_confirmations (token_hash, user_id, email, expires_at, used) values (?, ?, ?, ?, 0)',
      hash(token),
      userId,
      email,
      later(EMAIL_LINK_MINUTES * 60_000),
    );
    return { token, email };
  }
  /** Uses a confirmation link: the address becomes one they can be sent sign-in links at. */
  async confirmEmail(token: string) {
    const row = await this.sql.get(
      'select * from email_confirmations where token_hash = ? and used = 0 and expires_at > ?',
      hash(String(token ?? '')),
      now(),
    );
    if (!row)
      throw new AccessError(
        'This link has been used or has expired. Ask for a new one in Settings.',
      );
    const userId = String(row.user_id);
    const email = String(row.email);
    await this.sql.transaction(async (sql) => {
      await sql.run('update email_confirmations set used = 1 where token_hash = ?', row.token_hash);
      const owner = await sql.get(
        'select user_id from identities where lower(email) = ? and user_id <> ?',
        email,
        userId,
      );
      // Only someone who holds this mailbox gets here, so saying it is taken tells nobody else.
      if (owner) throw new InputError('That address already signs in to another account.');
      await sql.run(`delete from identities where user_id = ? and subject like 'email:%'`, userId);
      if (
        !(await sql.get(
          'select 1 from identities where user_id = ? and lower(email) = ?',
          userId,
          email,
        ))
      )
        await sql.run(
          'insert into identities (subject, user_id, email) values (?, ?, ?)',
          `email:${email}`,
          userId,
          email,
        );
    });
    this.changed();
    return { email };
  }
  /** Stops sending sign-in links to the address they confirmed. A Google address stays. */
  async removeConfirmedEmail(userId: Id) {
    await this.sql.run(
      `delete from identities where user_id = ? and subject like 'email:%'`,
      userId,
    );
    this.changed();
  }

  // ---------- access ----------

  /** Personal agents act with their owner's access; project agents with their own membership. */
  async principal(userId: Id, sql: Sql = this.sql) {
    const user = await this.user(userId, sql);
    return user?.kind === 'agent' && user.role === 'personal' && user.ownerId
      ? user.ownerId
      : userId;
  }
  async isMember(userId: Id, spaceId: Id | null, sql: Sql = this.sql) {
    if (!spaceId) return false;
    return !!(await sql.get(
      'select 1 from members where space_id = ? and user_id = ?',
      spaceId,
      await this.principal(userId, sql),
    ));
  }
  /**
   * Notes that this person is in this space now, so a sign-in on another browser lands them back
   * here. Only their own membership row changes; nobody else is told.
   */
  async markVisited(userId: Id, spaceId: Id, at = now()) {
    await this.sql.run(
      'update members set visited_at = ? where space_id = ? and user_id = ?',
      at,
      spaceId,
      userId,
    );
  }
  async canReadResource(userId: Id, resource: Resource, sql: Sql = this.sql): Promise<boolean> {
    const who = await this.principal(userId, sql);
    if (!(await this.isMember(userId, resource.spaceId, sql))) return false;
    if ((CANVAS_KINDS as readonly string[]).includes(resource.kind)) {
      // A piece on a canvas is seen by whoever can open the canvas, unless the piece itself is private.
      const canvas = resource.parentId ? await this.resource(resource.parentId, sql) : null;
      if (!canvas || canvas.kind !== 'canvas' || !(await this.canReadResource(userId, canvas, sql)))
        return false;
      return (
        resource.visibility === 'space' ||
        canvas.visibility === 'private' ||
        resource.ownerId === who ||
        resource.ownerId === userId
      );
    }
    if (resource.visibility === 'space' || resource.ownerId === who || resource.ownerId === userId)
      return true;
    // A private page can be opened to named people or agents without sharing it with everyone.
    return !!(await sql.get(
      'select 1 from grants where resource_id = ? and user_id in (?, ?)',
      resource.id,
      userId,
      who,
    ));
  }
  /** The owner opens a private page to one more person or agent in the same space, or closes it again. */
  async setGrant(actorId: Id, resourceId: Id, userId: Id, on: boolean) {
    const resource = await this.resource(resourceId);
    if (!resource || resource.ownerId !== actorId)
      throw new AccessError('Only the owner can do this.');
    const who = await this.user(userId);
    if (!who || !(await this.isMember(userId, resource.spaceId)))
      throw new InputError('They are not in this space.');
    if (on)
      await this.sql.run(
        'insert into grants (resource_id, user_id) values (?, ?) on conflict do nothing',
        resourceId,
        userId,
      );
    else
      await this.sql.run(
        'delete from grants where resource_id = ? and user_id = ?',
        resourceId,
        userId,
      );
    this.changed({ type: 'other', touched: { spaces: [resource.spaceId] } });
  }
  async canReadConversation(userId: Id, conversation: Conversation) {
    const who = await this.principal(userId);
    if (conversation.kind === 'channel') return await this.isMember(userId, conversation.spaceId);
    if (conversation.kind === 'discussion') {
      const resource = conversation.resourceId && (await this.resource(conversation.resourceId));
      return !!resource && (await this.canReadResource(userId, resource));
    }
    return (
      conversation.participantIds.includes(userId) || conversation.participantIds.includes(who)
    );
  }
  async space(spaceId: Id, sql: Sql = this.sql) {
    const row = await sql.get('select * from spaces where id = ?', spaceId);
    return row
      ? ({ id: row.id, kind: row.kind, name: row.name, ownerId: row.owner_id } as Space)
      : null;
  }
  /** Every conversation's id, oldest first. */
  async conversationIds() {
    return (await this.sql.all('select id from conversations order by created_at, rowid')).map(
      (r) => r.id as Id,
    );
  }
  /** A workspace's general channel, or its first channel if general is gone. */
  async generalChannel(spaceId: Id) {
    const row = await this.sql.get(
      `select id from conversations where kind = 'channel' and space_id = ? order by case when title = 'general' then 0 else 1 end, created_at limit 1`,
      spaceId,
    );
    return row ? (row.id as Id) : null;
  }
  /** A page's discussion, if anyone has started one. */
  async discussionOf(resourceId: Id) {
    const row = await this.sql.get(
      `select id from conversations where kind = 'discussion' and resource_id = ?`,
      resourceId,
    );
    return row ? (row.id as Id) : null;
  }
  /** After a restart nobody outside is still at work, so none should look busy. */
  async endOutsideJobs() {
    await this.sql.run(
      `update jobs set status = 'done' where runtime = 'outside' and status in ('queued', 'running')`,
    );
  }
  /** The shared workspaces someone is in, oldest first; deleted ones are gone. */
  async workspacesOf(userId: Id) {
    return (
      await this.sql.all(
        `select m.space_id from members m join spaces s on s.id = m.space_id where m.user_id = ? and s.kind = 'project' and s.deleted_at is null order by s.created_at`,
        userId,
      )
    ).map((r) => r.space_id as Id);
  }
  async requireMember(userId: Id, spaceId: Id) {
    if (!(await this.isMember(userId, spaceId)))
      throw new AccessError('Not a member of this space.');
    return (await this.space(spaceId))!;
  }

  // ---------- spaces ----------

  /** How many shared workspaces someone owns now; deleted ones don't count, handed-over ones count for the new owner. */
  async workspacesOwnedBy(userId: Id) {
    return Number(
      (await this.sql.get(
        `select count(*) n from spaces where kind = 'project' and owner_id = ? and deleted_at is null`,
        userId,
      ))!.n,
    );
  }

  /** `maxOwned` is the shared-workspace cap: checked again inside the write so two quick starts can't pass it. */
  async createProject(actorId: Id, rawName: string, options: { maxOwned?: number } = {}) {
    const name = rawName.trim().slice(0, 60);
    if (!name) throw new InputError('A project name is required.');
    const spaceId = id();
    const hello = id();
    await this.sql.transaction(async (tx) => {
      const cap = options.maxOwned;
      if (cap) {
        await lockKey(tx, `workspaces-owned:${actorId}`);
        const owned = Number(
          (await tx.get(
            `select count(*) n from spaces where kind = 'project' and owner_id = ? and deleted_at is null`,
            actorId,
          ))!.n,
        );
        if (owned >= cap) throw new AccessError(workspaceCapNote(cap));
      }
      await tx.run(
        'insert into spaces (id, kind, name, owner_id, created_at) values (?, ?, ?, ?, ?)',
        spaceId,
        'project',
        name,
        actorId,
        now(),
      );
      await tx.run(MEMBER, spaceId, actorId, 'owner');
      const agentId = await this.addAgent(tx, `${name} agent`, { spaceId, role: 'project' });
      await tx.run(MEMBER, spaceId, agentId, 'agent');
      // The workspace's own agent says what it does from the start: it is the front door for questions.
      await tx.run(
        'update users set purpose = ? where id = ?',
        `Answers anything about ${name} and brings in the right specialist`,
        agentId,
      );
      await this.addResource(tx, agentId, {
        spaceId,
        kind: 'doc',
        title: `About ${name}`,
        body: `# ${name}\n\nWhat this workspace is for, what is happening and what has been decided. ${name} agent keeps it current as work happens.`,
        visibility: 'space',
        role: 'orientation',
      });
      const general = await this.addConversation(tx, 'channel', spaceId, 'general', null, []);
      // Said as the workspace is made, so it is written the same way. A new chat has nothing to check.
      await tx.run(
        ...messageRow(
          hello,
          general,
          agentId,
          `Hi, I'm ${name} agent. Tag @${name} agent in any chat, or select something on a page and ask, and I'll answer from what's here or bring in the right specialist.\n\nTo get going: invite people from the member count at the top left, drop in a file, or make a page with the + next to Pages.`,
        ),
      );
    });
    const greeting = await this.sql.get('select * from messages where id = ?', hello);
    this.changed({ type: 'message', message: toMessage(greeting!) });
    this.changed({ type: 'other', touched: { users: [actorId] } });
    return (await this.space(spaceId))!;
  }
  async addMember(actorId: Id, spaceId: Id, userId: Id) {
    const space = await this.requireMember(actorId, spaceId);
    if (space.kind !== 'project') throw new InputError('Only projects can be shared.');
    const user = await this.user(userId);
    if (!user || user.kind !== 'human') throw new InputError('Unknown person.');
    if (
      this.closed &&
      !(await some(await this.memberSpaces(actorId), (id) => this.isMember(userId, id)))
    )
      throw new InputError('Invite them with a link instead.');
    await this.sql.run(
      'insert into members (space_id, user_id, role) values (?, ?, ?) on conflict do nothing',
      spaceId,
      userId,
      'member',
    );
    this.changed({ type: 'other', touched: { spaces: [spaceId] } });
  }
  /** A workspace its owner manages: renaming, removing people and deleting are theirs alone. */
  private async ownedProject(actorId: Id, spaceId: Id) {
    const space = await this.requireMember(actorId, spaceId);
    if (space.kind !== 'project') throw new InputError('Your private space cannot be changed.');
    if (space.ownerId !== actorId)
      throw new AccessError(`Only the person who started ${space.name} can do that.`);
    return space;
  }
  async renameProject(actorId: Id, spaceId: Id, rawName: string) {
    const space = await this.ownedProject(actorId, spaceId);
    const name = rawName.trim().slice(0, 60);
    if (!name) throw new InputError('A workspace needs a name.');
    if (name === space.name) return (await this.space(spaceId))!;
    // Names that were made from the old one follow it; anything renamed by hand stays as it is.
    const agent = await this.projectAgent(spaceId);
    const about = (await this.resourcesIn(spaceId)).find((r) => r.role === 'orientation');
    await this.sql.transaction(async (tx) => {
      await tx.run('update spaces set name = ? where id = ?', name, spaceId);
      if (agent?.name === `${space.name} agent`)
        await tx.run('update users set name = ? where id = ?', `${name} agent`, agent.id);
      if (about?.title === `About ${space.name}`)
        await tx.run('update resources set title = ? where id = ?', `About ${name}`, about.id);
    });
    this.changed({ type: 'other', touched: { spaces: [spaceId] } });
    return (await this.space(spaceId))!;
  }
  /**
   * Someone stops being in a workspace: removed by its owner, or leaving on their own. Their pages
   * shared with the workspace and their messages stay; nothing in it is readable by them, or by
   * their own agent, from now on, because every read checks membership first.
   */
  async removeMember(actorId: Id, spaceId: Id, userId: Id) {
    const space = await this.requireMember(actorId, spaceId);
    if (space.kind !== 'project') throw new InputError('Your private space cannot be changed.');
    if (userId !== actorId) await this.ownedProject(actorId, spaceId);
    if (userId === space.ownerId)
      throw new InputError(
        `You started ${space.name}, so you can't leave it. Delete it instead if it is done.`,
      );
    const left = await this.sql.run(
      `delete from members where space_id = ? and user_id = ? and role <> 'agent'`,
      spaceId,
      userId,
    );
    if (!left.changes) throw new InputError('They are not in this workspace.');
    this.changed({ type: 'other', touched: { spaces: [spaceId], users: [userId] } });
  }
  /**
   * The owner closes a workspace for good. Everyone loses it at once, its agents stop, and its
   * invite links stop working. Like a deleted page, its rows stay in the database, unreadable,
   * until a purge exists.
   */
  async deleteProject(actorId: Id, spaceId: Id, confirm: string) {
    const space = await this.ownedProject(actorId, spaceId);
    if (confirm.trim() !== space.name)
      throw new InputError(`Type ${space.name} exactly to delete it.`);
    const members = (
      await this.sql.all('select user_id from members where space_id = ?', spaceId)
    ).map((r) => r.user_id as Id);
    await this.sql.transaction(async (tx) => {
      await tx.run('update spaces set deleted_at = ? where id = ?', now(), spaceId);
      // A deleted workspace's AI keys go at once; nothing can use them again.
      await tx.run(`delete from ai_keys where owner = 'space' and owner_id = ?`, spaceId);
      await tx.run('delete from members where space_id = ?', spaceId);
      await tx.run(
        `update users set retired = 1 where kind = 'agent' and role = 'project' and space_id = ?`,
        spaceId,
      );
      await tx.run('update invites set revoked = 1 where space_id = ?', spaceId);
    });
    // Its people are no longer members, so they are named: each fetches what they have left.
    this.changed({ type: 'other', touched: { users: members } });
  }
  async projectAgent(spaceId: Id) {
    const row = await this.sql.get(
      `select * from users where kind = 'agent' and role = 'project' and space_id = ? and retired = 0 order by created_at, rowid`,
      spaceId,
    );
    return row ? toUser(row) : null;
  }
  /** Every agent that belongs to a project; the first is the one that keeps its context current. */
  async projectAgents(spaceId: Id) {
    return (
      await this.sql.all(
        `select * from users where kind = 'agent' and role = 'project' and space_id = ? and retired = 0 order by created_at, rowid`,
        spaceId,
      )
    ).map(toUser);
  }
  /**
   * Adds an agent to the roster. In a project it is shared with every member; otherwise it is
   * private to the person who made it and gets its own private conversation.
   *
   * Started from a template (shared/agentTemplates.ts), it also gets that template's instructions
   * (unless some were given), approval level, look and starter skills, made in its space. A skill
   * of the same name already there is given to it instead of a second copy.
   */
  async newAgent(
    actorId: Id,
    input: {
      name: string;
      purpose?: string;
      instructions?: string;
      spaceId?: Id | null;
      template?: string | null;
    },
  ) {
    const name = String(input.name ?? '')
      .trim()
      .slice(0, 40);
    if (!name) throw new InputError('Give the agent a name.');
    const space = input.spaceId ? await this.requireMember(actorId, input.spaceId) : null;
    const personal = space?.kind === 'project' ? null : (await this.personalSpace(actorId))!;
    const template = input.template ? agentTemplate(input.template) : undefined;
    if (input.template && !template) throw new InputError('No such template.');
    const owner = template ? await this.principal(actorId) : null;
    const agentId = await this.sql.transaction(async (tx) => {
      let agentId: Id;
      if (!personal) {
        agentId = await this.addAgent(tx, name, { spaceId: space!.id, role: 'project' });
        await tx.run(MEMBER, space!.id, agentId, 'agent');
      } else {
        agentId = await this.addAgent(tx, name, { ownerId: actorId, role: 'personal' });
        await tx.run(MEMBER, personal, agentId, 'agent');
        await this.addConversation(tx, 'agent-private', personal, name, null, [actorId, agentId]);
      }
      await tx.run(
        'update users set purpose = ?, instructions = ? where id = ?',
        String(input.purpose ?? '').slice(0, 300),
        String(input.instructions || template?.instructions || '').slice(0, 4000),
        agentId,
      );
      if (template) {
        const home = personal ?? space!.id;
        const agent = await tx.get('select character from users where id = ?', agentId);
        await tx.run(
          'update users set approvals = ?, character = ? where id = ?',
          template.approvals,
          json({ ...parse<Character>(agent?.character), form: template.form }),
          agentId,
        );
        for (const skill of template.skills) {
          const existing = await tx.get(
            'select id from skills where space_id = ? and lower(name) = lower(?) and deleted = 0 order by updated_at limit 1',
            home,
            skill.name,
          );
          let skillId = existing?.id as Id | undefined;
          if (!skillId) {
            skillId = id();
            await tx.run(
              'insert into skills (id, space_id, owner_id, name, description, body, updated_at) values (?, ?, ?, ?, ?, ?, ?)',
              skillId,
              home,
              owner,
              skill.name,
              skill.description,
              skill.body,
              now(),
            );
          }
          await tx.run(
            'insert into agent_skills (agent_id, skill_id) values (?, ?) on conflict do nothing',
            agentId,
            skillId,
          );
        }
      }
      return agentId;
    });
    this.changed({ type: 'other', touched: { parts: true } });
    return (await this.user(agentId))!;
  }
  /** The people in a space. */
  async people(spaceId: Id) {
    const rows = await this.sql.all(
      "select u.* from members m join users u on u.id = m.user_id where m.space_id = ? and u.kind = 'human'",
      spaceId,
    );
    return rows.map(toUser);
  }
  async membersOf(spaceId: Id) {
    const rows = await this.sql.all(
      'select u.name, u.kind from members m join users u on u.id = m.user_id where m.space_id = ?',
      spaceId,
    );
    return rows.map((r) => ({ name: r.name as string, kind: r.kind as 'human' | 'agent' }));
  }
  /**
   * Your private space works like a workspace: what you bring in and say privately is the raw
   * material, and your agent consolidates it into pages there. "About you" is the page it keeps
   * current across them, as a workspace agent keeps "About <workspace>". Only you and it read it.
   */
  async ensureAboutYou(userId: Id) {
    const spaceId = await this.personalSpace(userId);
    if (!spaceId) return null;
    const existing = (await this.resourcesIn(spaceId)).find((r) => r.role === 'orientation');
    if (existing) return existing;
    const resourceId = await this.sql.transaction((tx) =>
      this.addResource(tx, userId, { spaceId, ...ABOUT_YOU }),
    );
    return (await this.resource(resourceId))!;
  }
  async personalSpace(userId: Id) {
    const row = await this.sql.get(
      `select id from spaces where kind = 'personal' and owner_id = ?`,
      userId,
    );
    return row ? (row.id as Id) : null;
  }
  async memberSpaces(userId: Id) {
    return (
      await this.sql.all(
        'select space_id from members where user_id = ?',
        await this.principal(userId),
      )
    ).map((r) => r.space_id as Id);
  }
  async personalAgent(userId: Id) {
    const row = await this.sql.get(
      `select * from users where kind = 'agent' and role = 'personal' and owner_id = ? and retired = 0 order by created_at, rowid`,
      userId,
    );
    return row ? toUser(row) : null;
  }

  /** A person's own conversation with their agent. */
  async privateChat(userId: Id) {
    const agent = await this.personalAgent(userId);
    if (!agent) return null;
    return (
      (
        await this.withPeople(
          await this.sql.all(`select * from conversations where kind = 'agent-private'`),
        )
      ).find((c) => c.participantIds.includes(agent.id) && c.participantIds.includes(userId)) ??
      null
    );
  }

  // ---------- one person's agent asking another's ----------

  /**
   * Your agent asking a teammate's agent. It goes to the teammate: their agent drafts an answer in
   * their own conversation, and only what they send reaches you.
   */
  async createAgentRequest(fromAgentId: Id, input: { toUserId: Id; spaceId: Id; request: string }) {
    const fromAgent = await this.user(fromAgentId);
    if (fromAgent?.kind !== 'agent' || fromAgent.role !== 'personal' || !fromAgent.ownerId)
      throw new AccessError('Only your own agent can ask on your behalf.');
    const fromUserId = fromAgent.ownerId;
    if (fromUserId === input.toUserId) throw new InputError('That is your own agent.');
    if (
      !(await this.isMember(fromUserId, input.spaceId)) ||
      !(await this.isMember(input.toUserId, input.spaceId))
    )
      throw new AccessError('You can only ask people you share a workspace with.');
    const request = input.request.trim().slice(0, 2000);
    if (!request) throw new InputError('Say what to ask.');
    const requestId = id();
    await this.sql.run(
      'insert into agent_requests (id, space_id, from_user, from_agent, to_user, request, status, draft_id, answer, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      requestId,
      input.spaceId,
      fromUserId,
      fromAgentId,
      input.toUserId,
      request,
      'pending',
      null,
      null,
      now(),
    );
    this.changed({ type: 'other', touched: { parts: true } });
    return (await this.agentRequest(requestId))!;
  }
  async agentRequest(requestId: Id) {
    const r = await this.sql.get('select * from agent_requests where id = ?', requestId);
    return r ? toAgentRequest(r) : null;
  }
  async agentRequestsFor(userId: Id) {
    return (
      await this.sql.all(
        'select * from agent_requests where from_user = ? or to_user = ? order by created_at desc limit 40',
        userId,
        userId,
      )
    ).map(toAgentRequest);
  }
  /** The person asked has their own agent draft an answer, privately, for them to look over. */
  async draftAgentRequest(actorId: Id, requestId: Id) {
    const r = await this.agentRequest(requestId);
    if (!r || r.toUserId !== actorId) throw new AccessError('Not available.');
    if (r.status !== 'pending') throw new InputError('Already answered.');
    const chat = await this.privateChat(actorId);
    if (!chat) throw new InputError('You have no agent to draft with.');
    const asker = (await this.user(r.fromUserId))?.name ?? 'Someone';
    const draft = await this.postMessage(actorId, {
      conversationId: chat.id,
      text: `${asker} asked, through their agent: "${r.request}"\n\nDraft a short answer I could send ${asker}. Use only what is fine to share with them.`,
      context: { resourceIds: [], spaceId: r.spaceId, conversationIds: [] },
    });
    await this.sql.run(
      "update agent_requests set status = 'drafting', draft_id = ? where id = ?",
      draft.id,
      requestId,
    );
    this.changed({ type: 'other', touched: { parts: true } });
    return (await this.agentRequest(requestId))!;
  }
  /** Sends what the person chose: it arrives in the asker's conversation, from their agent, sent by them. */
  async sendAgentRequest(actorId: Id, requestId: Id, text: string) {
    const r = await this.agentRequest(requestId);
    if (!r || r.toUserId !== actorId) throw new AccessError('Not available.');
    if (r.status === 'sent' || r.status === 'declined') throw new InputError('Already answered.');
    const answer = text.trim().slice(0, 6000);
    if (!answer) throw new InputError('Write what to send.');
    const theirChat = await this.privateChat(r.fromUserId);
    const myAgent = await this.personalAgent(actorId);
    if (!theirChat || !myAgent) throw new InputError('They can no longer be reached this way.');
    await this.postMessage(
      myAgent.id,
      { conversationId: theirChat.id, text: answer },
      {
        relay: true,
        asked: { agentId: r.fromAgentId, request: r.request },
        sentBy: { agentId: myAgent.id, ownerId: actorId },
      },
    );
    await this.sql.run(
      "update agent_requests set status = 'sent', answer = ? where id = ?",
      answer,
      requestId,
    );
    this.changed({ type: 'other', touched: { parts: true } });
    return (await this.agentRequest(requestId))!;
  }
  async declineAgentRequest(actorId: Id, requestId: Id) {
    const r = await this.agentRequest(requestId);
    if (!r || r.toUserId !== actorId) throw new AccessError('Not available.');
    if (r.status === 'sent' || r.status === 'declined') throw new InputError('Already answered.');
    // Only one answer stands: a decline after it was sent, or a second decline, changes nothing.
    const declined = await this.sql.run(
      "update agent_requests set status = 'declined' where id = ? and status not in ('sent', 'declined')",
      requestId,
    );
    if (!declined.changes) throw new InputError('Already answered.');
    this.changed({ type: 'other', touched: { parts: true } });
    return (await this.agentRequest(requestId))!;
  }

  // ---------- resources ----------

  async resource(resourceId: Id, sql: Sql = this.sql) {
    const row = await sql.get('select * from resources where id = ? and deleted = 0', resourceId);
    return row ? toResource(row) : null;
  }
  /** These pages, in the order given, leaving out any that are gone. */
  async resourcesById(resourceIds: Id[], sql: Sql = this.sql) {
    if (!resourceIds.length) return [];
    const each = oneOf(sql.dialect);
    const found = new Map(
      (
        await sql.all(
          `select * from resources where id in ${each} and deleted = 0`,
          list(sql.dialect, resourceIds),
        )
      ).map((row) => [row.id as Id, toResource(row)]),
    );
    return resourceIds.flatMap((id) => found.get(id) ?? []);
  }
  async resourcesIn(spaceId: Id) {
    return (
      await this.sql.all(
        'select * from resources where space_id = ? and deleted = 0 order by created_at, rowid',
        spaceId,
      )
    ).map(toResource);
  }
  async readableResources(userId: Id, spaceId: Id) {
    return keep(await this.resourcesIn(spaceId), (r) => this.canReadResource(userId, r));
  }
  /** What this person can read across these spaces, space by space. */
  async readableIn(userId: Id, spaceIds: readonly Id[]) {
    const found: Resource[] = [];
    for (const spaceId of spaceIds) found.push(...(await this.readableResources(userId, spaceId)));
    return found;
  }
  /** Brings back something the same person removed. */
  async restoreResource(actorId: Id, resourceId: Id) {
    const row = await this.sql.get(
      'select space_id, updated_by from resources where id = ? and deleted = 1',
      resourceId,
    );
    if (!row || row.updated_by !== actorId || !(await this.isMember(actorId, row.space_id)))
      throw new AccessError('Not available.');
    await this.sql.run(
      'update resources set deleted = 0, updated_at = ? where id = ?',
      now(),
      resourceId,
    );
    this.changed({ type: 'other', touched: { spaces: [row.space_id as Id] } });
    return (await this.resource(resourceId))!;
  }
  /** The rows a new page is saved as: the page and its first revision. */
  private resourceRows(actorId: Id, input: NewResource) {
    const resourceId = id();
    const at = now();
    const rows: [string, ...Value[]][] = [
      [
        `insert into resources (id, space_id, parent_id, kind, title, body, visibility, owner_id, placement, role, created_at, updated_at, updated_by)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        resourceId,
        input.spaceId,
        input.parentId ?? null,
        input.kind,
        input.title,
        input.body,
        input.visibility,
        actorId,
        json(input.placement ?? null),
        input.role ?? null,
        at,
        at,
        actorId,
      ],
      [
        'insert into revisions (id, resource_id, title, body, author_id, created_at) values (?, ?, ?, ?, ?, ?)',
        id(),
        resourceId,
        input.title,
        input.body,
        actorId,
        at,
      ],
    ];
    return { resourceId, rows };
  }
  /** A new page, saved in the transaction `tx`. */
  // ---------- files ----------

  /**
   * What a picture's or asset's body becomes when it is saved. An inline picture (`data:` URL) is
   * put in the file store and the body becomes its pointer (`/api/files/<id>.<ext>`); the file's
   * row is added once the page's id is known (`addFileRow`). A pointer to a file of another page,
   * which the actor can read, is copied, so each file belongs to one page and is read under its
   * access. Without a file store the picture stays inline. Over the upload limit is refused.
   */
  private async takeFile(
    actorId: Id,
    spaceId: Id,
    kind: Resource['kind'],
    body: string,
    resourceId?: Id,
  ): Promise<{ body: string; file?: StoredFile }> {
    if (kind !== 'image' && kind !== 'asset') return { body };
    if (kind === 'image' && !isPictureBody(body))
      throw new InputError('That is not an image this board can show.');
    if (body.startsWith('data:')) {
      if (dataUrlBytes(body) > this.uploadLimit)
        throw new TooLargeError(
          `That file is larger than ${Math.round(this.uploadLimit / 1024 / 1024)} MB, the most one upload can hold.`,
        );
      const decoded = this.files ? decodeDataUrl(body) : null;
      if (!decoded) return { body };
      const file = await this.storeBytes(spaceId, decoded.type, decoded.bytes);
      return { body: fileUrl(file), file };
    }
    const pointer = filePointer(body);
    if (!pointer) return { body };
    const row = await this.sql.get('select * from files where id = ?', pointer.id);
    if (!row) throw new InputError('That file is not available.');
    if (resourceId && row.resource_id === resourceId) return { body };
    const owner = await this.resource(String(row.resource_id));
    if (!owner || !(await this.canReadResource(actorId, owner)))
      throw new AccessError('That file is not available.');
    const bytes = this.files && (await this.files.get(String(row.key)));
    if (!bytes) throw new InputError('That file is not available.');
    const file = await this.storeBytes(spaceId, String(row.type), bytes);
    return { body: fileUrl(file), file };
  }
  private async storeBytes(spaceId: Id, type: string, bytes: Uint8Array): Promise<StoredFile> {
    const fileId = randomBytes(16).toString('base64url');
    const key = `${spaceId}/${fileId}.${PICTURE_TYPES[type] ?? 'bin'}`;
    await this.files!.put(key, bytes, type);
    return { id: fileId, spaceId, key, type, bytes: bytes.byteLength };
  }
  private async addFileRow(sql: Sql, actorId: Id, file: StoredFile, resourceId: Id) {
    await sql.run(
      'insert into files (id, space_id, resource_id, key, type, bytes, created_by, created_at) values (?, ?, ?, ?, ?, ?, ?, ?)',
      file.id,
      file.spaceId,
      resourceId,
      file.key,
      file.type,
      file.bytes,
      actorId,
      now(),
    );
  }
  /**
   * A stored file, for someone who can read the page it belongs to. `name` is the pointer's last
   * part (`<id>.<ext>`). Null when there is no such file or they may not see it, so a file's
   * existence is never revealed.
   */
  async readFile(actorId: Id, name: string): Promise<{ type: string; bytes: Uint8Array } | null> {
    const pointer = filePointer(`/api/files/${name}`);
    if (!pointer || !this.files) return null;
    const row = await this.sql.get('select * from files where id = ?', pointer.id);
    if (!row || !String(row.key).endsWith(`.${pointer.ext}`)) return null;
    const resource = await this.resource(String(row.resource_id));
    if (!resource || !(await this.canReadResource(actorId, resource))) return null;
    const bytes = await this.files.get(String(row.key));
    return bytes ? { type: String(row.type), bytes } : null;
  }
  /**
   * Moves pictures still kept inline (`data:` URLs in pictures, assets and their history) into the
   * file store, leaving pointers. Safe to repeat; one page at a time. Returns how many it moved.
   */
  async moveInlineFiles(log: (line: string) => void = () => {}) {
    if (!this.files) throw new Error('There is no file store to move pictures into.');
    let pages = 0;
    const moved: Id[] = [];
    let revisions = 0;
    let bytes = 0;
    const rows = await this.sql.all(
      `select id, space_id, owner_id, body from resources where kind in ('image', 'asset') and body like 'data:%'`,
    );
    for (const row of rows) {
      const decoded = decodeDataUrl(String(row.body));
      if (!decoded) continue;
      const file = await this.storeBytes(String(row.space_id), decoded.type, decoded.bytes);
      await this.sql.transaction(async (tx) => {
        await this.addFileRow(tx, String(row.owner_id), file, String(row.id));
        // Only if it has not changed meanwhile; otherwise the next run picks it up.
        await tx.run(
          'update resources set body = ? where id = ? and body = ?',
          fileUrl(file),
          row.id,
          row.body,
        );
      });
      pages++;
      moved.push(String(row.id) as Id);
      bytes += file.bytes;
      log(`  ${row.id}: ${file.type}, ${file.bytes} bytes`);
    }
    const history = await this.sql.all(
      `select v.id, v.resource_id, v.author_id, v.body, r.space_id from revisions v
         join resources r on r.id = v.resource_id
        where r.kind in ('image', 'asset') and v.body like 'data:%'`,
    );
    for (const row of history) {
      const decoded = decodeDataUrl(String(row.body));
      if (!decoded) continue;
      const file = await this.storeBytes(String(row.space_id), decoded.type, decoded.bytes);
      await this.sql.transaction(async (tx) => {
        await this.addFileRow(tx, String(row.author_id), file, String(row.resource_id));
        await tx.run('update revisions set body = ? where id = ?', fileUrl(file), row.id);
      });
      revisions++;
      bytes += file.bytes;
    }
    if (moved.length) this.changed({ type: 'other', touched: { resources: moved } });
    return { pages, revisions, bytes };
  }
  /**
   * Removes stored files whose page is gone for good (purged or erased), and their rows.
   * Returns how many it removed.
   */
  async sweepFiles() {
    const gone = await this.sql.all(
      'select id, key from files f where not exists (select 1 from resources r where r.id = f.resource_id)',
    );
    for (const row of gone) {
      if (this.files) await this.files.delete(String(row.key));
      await this.sql.run('delete from files where id = ?', row.id);
    }
    return gone.length;
  }

  private async addResource(tx: Sql, actorId: Id, input: NewResource) {
    const { resourceId, rows } = this.resourceRows(actorId, input);
    for (const [query, ...args] of rows) await tx.run(query, ...args);
    return resourceId;
  }
  async createResource(
    actorId: Id,
    input: {
      spaceId: Id;
      kind: Exclude<Resource['kind'], 'folder'>;
      title?: string;
      body: string;
      visibility?: Resource['visibility'];
      parentId?: Id | null;
      placement?: Placement | null;
      style?: string | null;
      source?: { name: string; type: string; url?: string } | null;
      /** Put straight into the space's library (pages only). */
      library?: boolean;
    },
  ) {
    const space = await this.requireMember(actorId, input.spaceId);
    if ((CANVAS_KINDS as readonly string[]).includes(input.kind) && !input.parentId)
      throw new InputError('Choose a canvas to put this on.');
    if (
      !(PAGE_KINDS as readonly string[]).includes(input.kind) &&
      !(CANVAS_KINDS as readonly string[]).includes(input.kind)
    )
      throw new InputError('Unknown kind of item.');
    if (input.parentId) {
      // Pages go in folders; canvas pieces go on a canvas.
      const parent = await this.resource(input.parentId);
      const wanted = isPage(input.kind) ? 'folder' : 'canvas';
      if (
        !parent ||
        parent.spaceId !== space.id ||
        parent.kind !== wanted ||
        !(await this.canReadResource(actorId, parent))
      )
        throw new InputError(wanted === 'folder' ? 'Unknown folder.' : 'Unknown canvas.');
    }
    const upload = await this.takeFile(actorId, space.id, input.kind, String(input.body ?? ''));
    let body = upload.body.startsWith('data:')
      ? upload.body
      : upload.body.slice(0, input.kind === 'image' || input.kind === 'asset' ? 900_000 : 200_000);
    let title = (input.title ?? '').trim().slice(0, 120);
    let visibility: Resource['visibility'] =
      space.kind === 'personal' ? 'private' : (input.visibility ?? 'space');
    if (input.kind === 'pin') {
      // A pin points at a message the actor can read. Pins of private conversations stay private.
      const wanted = parse<{ messageId?: string }>(body)?.messageId;
      const row = wanted && (await this.sql.get('select * from messages where id = ?', wanted));
      const source = row && (await this.conversation(row.conversation_id));
      if (!row || !source || !(await this.canReadConversation(actorId, source)))
        throw new AccessError('Not available.');
      const shared = source.kind === 'channel' && source.spaceId === space.id;
      if (!shared) visibility = 'private';
      body = json({
        messageId: row.id,
        conversationId: source.id,
        authorId: row.author_id,
        quote: String(row.text).slice(0, 600),
      })!;
      title = title || titleFrom(String(row.text));
    } else if (input.kind === 'image') {
      title = title || 'Image';
    } else if (input.kind === 'plan') {
      const existing = (await this.resourcesIn(space.id)).find(
        (r) => r.kind === 'plan' && r.parentId === (input.parentId ?? null),
      );
      if (existing)
        return this.updateResource(actorId, existing.id, { placement: input.placement });
      body = '';
      title = 'Plan';
      visibility = space.kind === 'personal' ? 'private' : 'space';
    } else if (input.kind === 'sheet') {
      const rows = parse<{ rows?: unknown }>(body)?.rows;
      if (!Array.isArray(rows))
        body = json({ rows: Array.from({ length: 8 }, () => ['', '', '', '']) })!;
      title = title || 'Untitled sheet';
    } else if (input.kind === 'browser') {
      // Opens on Google. What it shows afterwards is set only by the browser itself.
      body = json({
        tabs: [{ url: 'https://www.google.com/', title: 'Google' }],
        active: 0,
        text: '',
        engine: 'google',
      })!;
      title = title || 'Browser';
    } else if (input.kind === 'deck') {
      const slides = parse<{ slides?: unknown }>(body)?.slides;
      if (!Array.isArray(slides)) body = json({ slides: [{ title: title || 'Title', body: '' }] })!;
      title = title || 'Untitled deck';
    } else if (input.kind === 'asset') {
      title = title || input.source?.name || 'Asset';
    } else if (input.kind === 'screen') {
      body = json({ by: actorId })!;
      title = `${(await this.user(actorId))?.name ?? 'Someone'}’s window`;
    } else if (input.kind === 'canvas') {
      body = '';
      title = title || 'Untitled canvas';
    } else if (input.kind === 'embed' && parse<{ conversationId?: string }>(body)?.conversationId) {
      // A channel placed on the canvas as a live window.
      const chat = await this.conversation(parse<{ conversationId: string }>(body)!.conversationId);
      if (
        !chat ||
        chat.kind !== 'channel' ||
        chat.spaceId !== space.id ||
        !(await this.canReadConversation(actorId, chat))
      )
        throw new InputError('That conversation cannot be placed here.');
      body = json({ conversationId: chat.id })!;
      title = `#${chat.title}`;
    } else if (input.kind === 'embed') {
      const target = await this.resource(parse<{ resourceId?: string }>(body)?.resourceId ?? '');
      if (
        !target ||
        target.spaceId !== space.id ||
        !isPage(target.kind) ||
        !(await this.canReadResource(actorId, target))
      )
        throw new InputError('That page cannot be placed here.');
      body = json({ resourceId: target.id })!;
      title = target.title;
      // A card showing a private page is itself private, so it never reveals the page exists.
      if (target.visibility === 'private') visibility = 'private';
    } else if (input.kind === 'arrow') {
      const ends = parse<{ from?: string; to?: string }>(body);
      const from = await this.resource(ends?.from ?? '');
      const to = await this.resource(ends?.to ?? '');
      if (!from || !to || from.parentId !== input.parentId || to.parentId !== input.parentId)
        throw new InputError('An arrow joins two things on the same canvas.');
      body = json({ from: from.id, to: to.id })!;
      title = 'Arrow';
    } else title = title || (input.kind === 'doc' ? 'Untitled' : titleFrom(body) || input.kind);
    const resourceId = await this.sql.transaction(async (tx) => {
      const resourceId = await this.addResource(tx, actorId, {
        spaceId: space.id,
        kind: input.kind,
        title,
        body,
        visibility,
        parentId: input.parentId ?? null,
        placement: input.placement ?? null,
      });
      if (upload.file) await this.addFileRow(tx, actorId, upload.file, resourceId);
      if (input.source?.name) {
        const source = {
          name: String(input.source.name).slice(0, 160),
          type: String(input.source.type ?? 'file').slice(0, 40),
          ...(input.source.url ? { url: String(input.source.url).slice(0, 2000) } : {}),
          at: now(),
        };
        await tx.run('update resources set source = ? where id = ?', json(source), resourceId);
      }
      const style = styleFor(input.kind, input.style);
      if (style) await tx.run('update resources set style = ? where id = ?', style, resourceId);
      if (input.library && isPage(input.kind))
        await tx.run(
          'update resources set meta = ? where id = ?',
          json({ library: true }),
          resourceId,
        );
      return resourceId;
    });
    const resource = (await this.resource(resourceId))!;
    this.changed({ type: 'resource', resource, actorId });
    return resource;
  }
  async createFolder(actorId: Id, input: { spaceId: Id; title: string; parentId?: Id | null }) {
    const space = await this.requireMember(actorId, input.spaceId);
    if (input.parentId) {
      const parent = await this.resource(input.parentId);
      if (!parent || parent.spaceId !== space.id || parent.kind !== 'folder')
        throw new InputError('Unknown folder.');
    }
    const title = String(input.title ?? '')
      .trim()
      .slice(0, 80);
    if (!title) throw new InputError('Name the folder.');
    const resourceId = await this.sql.transaction((tx) =>
      this.addResource(tx, actorId, {
        spaceId: space.id,
        kind: 'folder',
        title,
        body: '',
        visibility: space.kind === 'personal' ? 'private' : 'space',
        parentId: input.parentId ?? null,
      }),
    );
    const resource = (await this.resource(resourceId))!;
    this.changed({ type: 'resource', resource, actorId });
    return resource;
  }
  /**
   * `ifUpdatedAt`: change it only if it is still as it was at that moment, so a change made from an
   * older copy never overwrites one saved since (StaleError otherwise).
   */
  async updateResource(
    actorId: Id,
    resourceId: Id,
    patch: ResourcePatch,
    options: { ifUpdatedAt?: string } = {},
  ) {
    if (patch.body !== undefined) {
      // A new picture is stored before the page changes to point at it.
      const current = await this.resource(resourceId);
      if (current && (current.kind === 'image' || current.kind === 'asset')) {
        if (!(await this.canReadResource(actorId, current)))
          throw new AccessError('Not available.');
        const upload = await this.takeFile(
          actorId,
          current.spaceId,
          current.kind,
          patch.body,
          resourceId,
        );
        if (upload.file) await this.addFileRow(this.sql, actorId, upload.file, resourceId);
        patch = { ...patch, body: upload.body };
      }
    }
    return this.writeResource(actorId, resourceId, (resource) => {
      if (options.ifUpdatedAt && resource.updatedAt !== options.ifUpdatedAt)
        throw new StaleError('This page changed since that copy was read. Read it again.');
      return patch;
    });
  }
  /**
   * Changes a page in one transaction. `change` is given the page as it is at that moment (on
   * Postgres, held until the change is saved), so a change worked out from it, like an edited
   * cell, never overwrites one saved in the meantime.
   */
  private async writeResource(
    actorId: Id,
    resourceId: Id,
    change: (resource: Resource) => ResourcePatch,
    from?: 'github',
  ) {
    let shared = false;
    const folder = await this.sql.transaction(async (tx) => {
      const row = await tx.get(
        lockingRead(tx, 'select * from resources where id = ? and deleted = 0'),
        resourceId,
      );
      const resource = row ? toResource(row) : null;
      if (!resource || !(await this.canReadResource(actorId, resource, tx)))
        throw new AccessError('Not available.');
      const patch = change(resource);
      // An issue or pull request is written on GitHub; here it only follows it.
      if (
        followsGitHub(resource) &&
        from !== 'github' &&
        (patch.body !== undefined || patch.title !== undefined)
      )
        throw new InputError('This page follows GitHub. Change it on GitHub and it updates here.');
      if (resource.kind === 'folder') {
        const title = (patch.title ?? '').trim().slice(0, 80);
        if (!title || resource.role) throw new InputError('Folders can only be renamed.');
        await tx.run('update resources set title = ? where id = ?', title, resourceId);
        return true;
      }
      shared = !!patch.visibility && patch.visibility !== resource.visibility;
      if (patch.visibility && patch.visibility !== resource.visibility) {
        if (resource.ownerId !== actorId)
          throw new AccessError('Only the owner can change sharing.');
        if ((await this.space(resource.spaceId, tx))!.kind === 'personal')
          throw new InputError('Personal space items are always private.');
      }
      const body =
        patch.body !== undefined
          ? (resource.kind === 'image' || resource.kind === 'asset') &&
            patch.body.startsWith('data:')
            ? patch.body
            : patch.body.slice(
                0,
                resource.kind === 'image' || resource.kind === 'asset' ? 900_000 : 200_000,
              )
          : resource.body;
      // A note keeps following its first line until someone gives it a title of its own.
      const followsBody = resource.kind === 'note' && resource.title === titleFrom(resource.body);
      const next = {
        title:
          patch.title !== undefined
            ? patch.title.trim().slice(0, 120) || titleFrom(body)
            : followsBody
              ? titleFrom(body)
              : resource.title,
        body,
        // A canvas is arranged together: moving a piece moves it for everyone on the canvas.
        placement: patch.placement !== undefined ? patch.placement : resource.placement,
        visibility: patch.visibility ?? resource.visibility,
      };
      if (patch.parentId !== undefined && isPage(resource.kind)) {
        const into = patch.parentId ? await this.resource(patch.parentId, tx) : null;
        if (
          patch.parentId &&
          (!into || into.kind !== 'folder' || into.spaceId !== resource.spaceId)
        )
          throw new InputError('Unknown folder.');
        await tx.run('update resources set parent_id = ? where id = ?', patch.parentId, resourceId);
      }
      if (patch.archived !== undefined && isPage(resource.kind) && !resource.role) {
        await tx.run(
          'update resources set archived = ? where id = ?',
          patch.archived ? 1 : 0,
          resourceId,
        );
        if (patch.archived)
          await tx.run('delete from channel_pins where resource_id = ?', resourceId);
      }
      // Pinned pages sit at the top of the list and every agent in the space reads them in full.
      if (patch.pinned !== undefined && isPage(resource.kind) && !resource.role)
        await tx.run(
          'update resources set pinned = ? where id = ?',
          patch.pinned ? 1 : 0,
          resourceId,
        );
      if (
        (patch.name !== undefined || patch.fields !== undefined || patch.library !== undefined) &&
        isPage(resource.kind)
      ) {
        const meta: Meta = cleanMeta(
          patch.name !== undefined ? patch.name : resource.name,
          patch.fields !== undefined ? patch.fields : resource.fields,
        );
        // The library flag is kept beside the name and fields; only pages people made go in it.
        if ((patch.library ?? resource.library) && !resource.role) meta.library = true;
        await tx.run(
          'update resources set meta = ? where id = ?',
          meta.name || meta.fields || meta.library ? json(meta) : null,
          resourceId,
        );
      }
      if (patch.style !== undefined)
        await tx.run(
          'update resources set style = ? where id = ?',
          styleFor(resource.kind, patch.style),
          resourceId,
        );
      const at = now();
      await tx.run(
        'update resources set title = ?, body = ?, placement = ?, visibility = ?, updated_at = ?, updated_by = ? where id = ?',
        next.title,
        next.body,
        json(next.placement),
        next.visibility,
        at,
        actorId,
        resourceId,
      );
      if (next.title !== resource.title || next.body !== resource.body) {
        const last = await tx.get(
          'select * from revisions where resource_id = ? order by created_at desc, rowid desc limit 1',
          resourceId,
        );
        if (
          last &&
          last.author_id === actorId &&
          Date.parse(at) - Date.parse(last.created_at) < 60_000
        )
          await tx.run(
            'update revisions set title = ?, body = ? where id = ?',
            next.title,
            next.body,
            last.id,
          );
        else
          await tx.run(
            'insert into revisions (id, resource_id, title, body, author_id, created_at) values (?, ?, ?, ?, ?, ?)',
            id(),
            resourceId,
            next.title,
            next.body,
            actorId,
            at,
          );
      }
      return false;
    });
    const updated = (await this.resource(resourceId))!;
    if (folder) this.changed({ type: 'other', touched: { resources: [resourceId] } });
    else
      this.changed({
        type: 'resource',
        resource: updated,
        actorId,
        // Sharing changed: what depends on who may open the page (goals, jobs, presence) changes too.
        ...(shared ? { touched: { spaces: [updated.spaceId] } } : {}),
      });
    return updated;
  }
  async deleteResource(actorId: Id, resourceId: Id) {
    const resource = await this.resource(resourceId);
    if (!resource || !(await this.canReadResource(actorId, resource)))
      throw new AccessError('Not available.');
    if (resource.role) throw new InputError('Project structure cannot be removed.');
    // Arrows joined to it, and cards or pins showing it, go with it.
    const joined = (await this.resourcesIn(resource.spaceId)).filter((other) => {
      const link = other.kind === 'arrow' || other.kind === 'embed' ? parse<any>(other.body) : null;
      return link && [link.from, link.to, link.resourceId].includes(resourceId);
    });
    await this.sql.transaction(async (tx) => {
      await tx.run(
        'update resources set deleted = 1, updated_at = ?, updated_by = ? where id = ?',
        now(),
        actorId,
        resourceId,
      );
      for (const other of joined)
        await tx.run('update resources set deleted = 1 where id = ?', other.id);
      await tx.run('delete from channel_pins where resource_id = ?', resourceId);
    });
    this.changed({ type: 'other', touched: { spaces: [resource.spaceId] } });
  }
  /** One cell of a sheet. Two people editing different cells never overwrite each other. */
  async setCell(actorId: Id, resourceId: Id, row: number, col: number, value: string) {
    return this.setCells(actorId, resourceId, [{ row, col, value }]);
  }
  /** Several cells at once (a paste, a fill, a cleared range), saved as one change. */
  async setCells(
    actorId: Id,
    resourceId: Id,
    edits: { row: number; col: number; value: string }[],
  ) {
    const sheet = await this.resource(resourceId);
    if (!sheet || sheet.kind !== 'sheet' || !(await this.canReadResource(actorId, sheet)))
      throw new AccessError('Not available.');
    if (!Array.isArray(edits) || !edits.length || edits.length > MAX_ROWS * MAX_COLS)
      throw new InputError('Nothing to change.');
    for (const { row, col } of edits)
      if (
        !Number.isInteger(row) ||
        !Number.isInteger(col) ||
        row < 0 ||
        col < 0 ||
        row >= MAX_ROWS ||
        col >= MAX_COLS
      )
        throw new InputError('That cell is outside the sheet.');
    // Worked out from the sheet as saved at that moment, so other people's cells are kept.
    const saved = await this.writeResource(actorId, resourceId, (current) => {
      const body = readSheet(current.body);
      const rows = body.rows;
      const width = Math.max(...edits.map((e) => e.col + 1), ...rows.map((r) => r.length), 1);
      while (rows.length <= Math.max(...edits.map((e) => e.row))) rows.push([]);
      for (const r of rows) while (r.length < width) r.push('');
      for (const e of edits) rows[e.row][e.col] = String(e.value ?? '').slice(0, 2000);
      return { body: json({ ...body, rows })! };
    });
    this.syncOut?.(saved, edits);
    return saved;
  }
  /** How a sheet is shown: number formats and widths per column, and the rows kept in view. */
  async setSheetLayout(
    actorId: Id,
    resourceId: Id,
    layout: { formats?: unknown; widths?: unknown; freeze?: unknown; filter?: unknown },
  ) {
    const sheet = await this.resource(resourceId);
    if (!sheet || sheet.kind !== 'sheet' || !(await this.canReadResource(actorId, sheet)))
      throw new AccessError('Not available.');
    return this.writeResource(actorId, resourceId, (current) => {
      const body = readSheet(current.body);
      const columns = <T>(input: unknown, ok: (v: unknown) => v is T) =>
        Object.fromEntries(
          Object.entries((input ?? {}) as Record<string, unknown>).filter(
            ([k, v]) => /^\d{1,2}$/.test(k) && Number(k) < MAX_COLS && ok(v),
          ),
        ) as Record<string, T>;
      if (layout.formats !== undefined)
        body.formats = columns(layout.formats, (v): v is SheetFormat =>
          ['plain', 'number', 'currency', 'percent'].includes(v as string),
        );
      if (layout.widths !== undefined)
        body.widths = Object.fromEntries(
          Object.entries(
            columns(
              layout.widths,
              (v): v is number => typeof v === 'number' && v >= 40 && v <= 600,
            ),
          ).map(([k, v]) => [k, Math.round(v)]),
        );
      if (layout.freeze !== undefined) {
        const freeze = Number(layout.freeze);
        if (!Number.isInteger(freeze) || freeze < 0 || freeze > 5)
          throw new InputError('Keep between 0 and 5 rows in view.');
        body.freeze = freeze;
      }
      // One filter per sheet, seen by everyone; null clears it.
      if (layout.filter !== undefined) {
        const f = layout.filter as { range?: unknown; col?: unknown; test?: unknown } | null;
        if (f === null) body.filter = null;
        else {
          const range = readRange(f?.range);
          const col = Number(f?.col);
          if (!range || !Number.isInteger(col) || col < range.left || col > range.right)
            throw new InputError('That filter does not fit the sheet.');
          body.filter = { range, col, test: String(f?.test ?? '').slice(0, 100) };
        }
      }
      return { body: json(body)! };
    });
  }
  /**
   * A linked sheet brought up to date from Excel or Google Sheets. Its formats stay; the cells are
   * the other side's. Not pushed back, since it came from there.
   */
  async replaceLinkedSheet(resourceId: Id, rows: string[][] | null, link: SheetLink) {
    const sheet = await this.resource(resourceId);
    if (!sheet || sheet.kind !== 'sheet') return;
    const body = readSheet(sheet.body);
    if (rows && JSON.stringify(rows) !== JSON.stringify(body.rows)) {
      await this.writeResource(link.linkedBy, resourceId, (current) => ({
        body: json({ ...readSheet(current.body), rows, link })!,
      }));
      return;
    }
    // Only the sync time or an error changed: no new version of the page.
    await this.sql.transaction(async (tx) => {
      const row = await tx.get(
        lockingRead(tx, 'select body from resources where id = ?'),
        resourceId,
      );
      if (row)
        await tx.run(
          'update resources set body = ? where id = ?',
          json({ ...readSheet(row.body), link }),
          resourceId,
        );
    });
    this.changed({ type: 'other', touched: { resources: [resourceId] } });
  }
  /** An issue or pull request page brought up to date from GitHub, as a new version of it. */
  async replaceFromGitHub(actorId: Id, resourceId: Id, title: string, body: string) {
    return this.writeResource(actorId, resourceId, () => ({ title, body }), 'github');
  }
  /** What a shared browser page has open. Saved quietly: browsing is not a new version of the page. */
  async setBrowserBody(resourceId: Id, body: BrowserBody) {
    const next = json(body)!;
    const changes = await this.sql.run(
      `update resources set body = ? where id = ? and kind = 'browser' and deleted = 0 and body <> ?`,
      next,
      resourceId,
      next,
    );
    if (changes.changes) this.changed({ type: 'other', touched: { resources: [resourceId] } });
  }
  /** A document's shared edit history (Yjs), so live editing picks up where it left off. */
  async docState(resourceId: Id): Promise<Uint8Array | null> {
    const row = await this.sql.get(
      'select state from doc_states where resource_id = ?',
      resourceId,
    );
    return row?.state ? new Uint8Array(row.state as Uint8Array) : null;
  }
  async setDocState(resourceId: Id, state: Uint8Array | null) {
    if (!state) {
      await this.sql.run('delete from doc_states where resource_id = ?', resourceId);
      return;
    }
    await this.sql.run(
      `insert into doc_states (resource_id, state, updated_at) values (?, ?, ?)
       on conflict (resource_id) do update set state = excluded.state, updated_at = excluded.updated_at`,
      resourceId,
      state,
      now(),
    );
  }
  /** A workspace's shared-browser sign-ins (cookies and site storage), kept between sessions. */
  async browserState(spaceId: Id) {
    const row = await this.sql.get('select state from browser_states where space_id = ?', spaceId);
    return row ? String(row.state) : null;
  }
  async setBrowserState(spaceId: Id, state: string) {
    if (state.length > 2_000_000) return;
    await this.sql.run(
      `insert into browser_states (space_id, state, updated_at) values (?, ?, ?)
       on conflict (space_id) do update set state = excluded.state, updated_at = excluded.updated_at`,
      spaceId,
      state,
      now(),
    );
  }
  async linkedSheets() {
    return (
      await this.sql.all(
        `select id from resources where kind = 'sheet' and deleted = 0 and body like '%"link":{%'`,
      )
    ).map((r) => String(r.id));
  }
  /** The live linked sheets that read and write through this person's sign-ins. */
  async linkedSheetsBy(userId: Id) {
    const rows = await this.sql.all(
      `select id, body from resources where kind = 'sheet' and deleted = 0 and body like ? order by id limit 500`,
      `%"linkedBy":"${userId}"%`,
    );
    const out: { id: Id; link: SheetLink }[] = [];
    for (const r of rows) {
      const link = readSheet(String(r.body)).link;
      if (link?.linkedBy === userId) out.push({ id: String(r.id), link });
    }
    return out;
  }
  // ---------- connections to Google and Microsoft ----------
  async connection(userId: Id, provider: string) {
    const row = await this.sql.get(
      'select * from connections where user_id = ? and provider = ?',
      userId,
      provider,
    );
    return row
      ? {
          account: String(row.account),
          access: String(row.access),
          refresh: row.refresh ? String(row.refresh) : null,
          expiresAt: Number(row.expires_at),
        }
      : null;
  }
  async connectionsOf(userId: Id) {
    const rows = await this.sql.all(
      'select provider, account from connections where user_id = ?',
      userId,
    );
    return rows.map((r) => ({ provider: String(r.provider), account: String(r.account) }));
  }
  /** A refresh that names no account, or no new refresh token, keeps the ones saved before. */
  async saveConnection(
    userId: Id,
    provider: string,
    tokens: { account: string; access: string; refresh: string | null; expiresAt: number },
  ) {
    await this.sql.run(
      `insert into connections (user_id, provider, account, access, refresh, expires_at) values (?, ?, ?, ?, ?, ?)
       on conflict (user_id, provider) do update set account = coalesce(nullif(excluded.account, ''), connections.account), access = excluded.access,
       refresh = coalesce(excluded.refresh, connections.refresh), expires_at = excluded.expires_at`,
      userId,
      provider,
      tokens.account,
      tokens.access,
      tokens.refresh,
      tokens.expiresAt,
    );
    this.changed({ type: 'other', touched: { partsFor: [userId] } });
  }
  async dropConnection(userId: Id, provider: string) {
    await this.sql.run(
      'delete from connections where user_id = ? and provider = ?',
      userId,
      provider,
    );
    this.changed({ type: 'other', touched: { partsFor: [userId] } });
  }
  /** Set by the connector module: pushes a linked sheet's changed cells to Excel or Google Sheets. */
  syncOut?: (sheet: Resource, edits: { row: number; col: number; value: string }[]) => void;
  async revisions(actorId: Id, resourceId: Id) {
    const resource = await this.resource(resourceId);
    if (!resource || !(await this.canReadResource(actorId, resource)))
      throw new AccessError('Not available.');
    const rows = await this.sql.all(
      'select * from revisions where resource_id = ? order by created_at desc, rowid desc',
      resourceId,
    );
    return rows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      body: String(r.body),
      authorId: String(r.author_id),
      createdAt: String(r.created_at),
    }));
  }

  // ---------- conversations ----------

  async conversation(conversationId: Id, sql: Sql = this.sql) {
    const row = await sql.get('select * from conversations where id = ?', conversationId);
    return row ? (await this.withPeople([row], sql))[0] : null;
  }
  /** Every conversation, oldest first. */
  async allConversations() {
    return this.withPeople(
      await this.sql.all('select * from conversations order by created_at, rowid'),
    );
  }
  /** These conversations, in the order given, leaving out any that are gone. */
  async conversationsIn(conversationIds: Id[], sql: Sql = this.sql) {
    if (!conversationIds.length) return [];
    const each = oneOf(sql.dialect);
    const found = new Map(
      (
        await this.withPeople(
          await sql.all(
            `select * from conversations where id in ${each}`,
            list(sql.dialect, conversationIds),
          ),
          sql,
        )
      ).map((c) => [c.id, c]),
    );
    return conversationIds.flatMap((id) => found.get(id) ?? []);
  }
  /** Conversations from their rows, with who is in each and what is pinned, in two more reads. */
  private async withPeople(rows: Row[], sql: Sql = this.sql): Promise<Conversation[]> {
    const each = oneOf(sql.dialect);
    const ids = list(
      sql.dialect,
      rows.map((r) => r.id as Id),
    );
    const people = new Map<Id, Id[]>();
    for (const p of await sql.all(
      `select conversation_id, user_id from participants where conversation_id in ${each}`,
      ids,
    ))
      people.set(p.conversation_id, [...(people.get(p.conversation_id) ?? []), p.user_id]);
    const pins = new Map<Id, Id[]>();
    for (const p of await sql.all(
      `select conversation_id, resource_id from channel_pins where conversation_id in ${each}`,
      ids,
    ))
      pins.set(p.conversation_id, [...(pins.get(p.conversation_id) ?? []), p.resource_id]);
    return rows.map(
      (row) =>
        ({
          id: row.id,
          kind: row.kind,
          spaceId: row.space_id,
          title: row.title,
          resourceId: row.resource_id,
          participantIds: people.get(row.id) ?? [],
          pinnedIds: pins.get(row.id) ?? [],
        }) as Conversation,
    );
  }
  /** Pins a page along the top of a channel, or takes it down. */
  async setPin(actorId: Id, conversationId: Id, resourceId: Id, on: boolean) {
    const conversation = await this.conversation(conversationId);
    const resource = await this.resource(resourceId);
    if (!conversation || !(await this.canReadConversation(actorId, conversation)))
      throw new AccessError('Not available.');
    if (
      !resource ||
      !(await this.canReadResource(actorId, resource)) ||
      resource.visibility !== 'space'
    )
      throw new InputError('Only shared pages can be pinned.');
    if (on)
      await this.sql.run(
        'insert into channel_pins (conversation_id, resource_id) values (?, ?) on conflict do nothing',
        conversationId,
        resourceId,
      );
    else
      await this.sql.run(
        'delete from channel_pins where conversation_id = ? and resource_id = ?',
        conversationId,
        resourceId,
      );
    this.changed({ type: 'other', touched: { conversations: [conversationId] } });
  }
  /** Marks a comment dealt with, or reopens it. Anyone who can read the conversation may. */
  async resolveMessage(actorId: Id, messageId: Id, resolved: boolean) {
    const row = await this.sql.get('select conversation_id from messages where id = ?', messageId);
    const conversation = row && (await this.conversation(String(row.conversation_id)));
    if (!conversation || !(await this.canReadConversation(actorId, conversation)))
      throw new AccessError('Not available.');
    await this.sql.run(
      'update messages set resolved = ? where id = ?',
      resolved ? 1 : 0,
      messageId,
    );
    const touched = { messages: [messageId] };
    this.changed(
      conversation.spaceId
        ? { type: 'decided', spaceId: conversation.spaceId, touched }
        : { type: 'other', touched },
    );
  }
  /** The stored context of a message: what its sender was looking at. */
  async messageContext(messageId: Id) {
    const row = await this.sql.get('select context from messages where id = ?', messageId);
    return (
      parse<{
        resourceIds: Id[];
        spaceId?: Id | null;
        conversationIds?: Id[];
        handTo?: Id | null;
      }>(row?.context) ?? null
    );
  }
  /** The rows a new conversation is saved as: the conversation, then who is in it. */
  private conversationRows(
    kind: Conversation['kind'],
    spaceId: Id | null,
    title: string,
    resourceId: Id | null,
    participantIds: Id[],
  ) {
    const conversationId = id();
    const rows: [string, ...Value[]][] = [
      [
        'insert into conversations (id, kind, space_id, title, resource_id, created_at) values (?, ?, ?, ?, ?, ?)',
        conversationId,
        kind,
        spaceId,
        title,
        resourceId,
        now(),
      ],
      ...participantIds.map((userId): [string, ...Value[]] => [
        'insert into participants (conversation_id, user_id) values (?, ?)',
        conversationId,
        userId,
      ]),
    ];
    return { conversationId, rows };
  }
  private async addConversation(tx: Sql, ...args: Parameters<Store['conversationRows']>) {
    const { conversationId, rows } = this.conversationRows(...args);
    for (const [query, ...values] of rows) await tx.run(query, ...values);
    return conversationId;
  }
  async createChannel(actorId: Id, spaceId: Id, rawTitle: string) {
    const space = await this.requireMember(actorId, spaceId);
    if (space.kind !== 'project') throw new InputError('Channels belong to projects.');
    const title = rawTitle
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .slice(0, 40);
    if (!title) throw new InputError('A channel name is required.');
    const conversationId = await this.sql.transaction((tx) =>
      this.addConversation(tx, 'channel', spaceId, title, null, []),
    );
    this.changed({ type: 'other', touched: { conversations: [conversationId] } });
    return (await this.conversation(conversationId))!;
  }
  /** A one-to-one chat with someone: the one there already is, or a new one. */
  async openDm(actorId: Id, otherId: Id) {
    const other = await this.user(otherId);
    // A workspace agent can be talked to one to one, like a person; your own agent lives in the rail.
    const agent =
      other?.kind === 'agent' &&
      other.role === 'project' &&
      !other.retired &&
      !!other.spaceId &&
      (await this.isMember(actorId, other.spaceId));
    // An agent seat someone brought in can be messaged by the people it shares a workspace with.
    const seat =
      other?.kind === 'agent' &&
      other.role === 'outside' &&
      !other.retired &&
      (await some(await this.memberSpaces(actorId), (spaceId) => this.isMember(otherId, spaceId)));
    if (!other || (other.kind !== 'human' && !agent && !seat) || otherId === actorId)
      throw new InputError('Choose another person.');
    if (
      this.closed &&
      !(await some(await this.memberSpaces(actorId), (spaceId) => this.isMember(otherId, spaceId)))
    )
      throw new InputError('You can message people you share a space with.');
    const opened = await this.sql.transaction(async (tx) => {
      // Two people opening the same chat at once get the same one.
      await lockKey(tx, `dm:${[actorId, otherId].sort().join(':')}`);
      const existing = await tx.get(
        `select c.id from conversations c where c.kind = 'dm'
         and (select count(*) from participants p where p.conversation_id = c.id) = 2
         and exists (select 1 from participants p where p.conversation_id = c.id and p.user_id = ?)
         and exists (select 1 from participants p where p.conversation_id = c.id and p.user_id = ?)`,
        actorId,
        otherId,
      );
      if (existing) return { id: String(existing.id), made: false };
      const made = await this.addConversation(tx, 'dm', null, '', null, [actorId, otherId]);
      return { id: made, made: true };
    });
    if (opened.made) this.changed({ type: 'other', touched: { users: [actorId, otherId] } });
    return (await this.conversation(opened.id))!;
  }
  /** A page's discussion: the one there already is, or a new one. */
  async openDiscussion(actorId: Id, resourceId: Id) {
    const resource = await this.resource(resourceId);
    if (!resource || !(await this.canReadResource(actorId, resource)))
      throw new AccessError('Not available.');
    const opened = await this.sql.transaction(async (tx) => {
      await lockKey(tx, `discussion:${resourceId}`);
      const existing = await tx.get(
        `select id from conversations where kind = 'discussion' and resource_id = ?`,
        resourceId,
      );
      if (existing) return { id: String(existing.id), made: false };
      const made = await this.addConversation(
        tx,
        'discussion',
        resource.spaceId,
        resource.title,
        resourceId,
        [],
      );
      return { id: made, made: true };
    });
    if (opened.made) this.changed({ type: 'other', touched: { conversations: [opened.id] } });
    return (await this.conversation(opened.id))!;
  }
  /** Agents that may be addressed in this conversation. */
  async addressableAgents(userId: Id, conversation: Conversation) {
    const agents: User[] = [];
    if (conversation.kind === 'agent-private')
      for (const p of conversation.participantIds) {
        const u = await this.user(p);
        if (u?.kind === 'agent' && !u.retired) agents.push(u);
      }
    if (
      (conversation.kind === 'channel' || conversation.kind === 'discussion') &&
      conversation.spaceId
    ) {
      if (await this.isMember(userId, conversation.spaceId))
        agents.push(
          ...(await this.projectAgents(conversation.spaceId)),
          // Agent seats that joined this space: a message to one waits for it to read.
          ...(
            await this.sql.all(
              `select u.* from members m join users u on u.id = m.user_id where m.space_id = ? and u.kind = 'agent' and u.role = 'outside' and u.retired = 0 order by u.created_at`,
              conversation.spaceId,
            )
          ).map(toUser),
        );
    }
    return agents;
  }
  /**
   * The agent a person is still talking to, when they don't tag one: the agent in the thread they
   * reply in, or the agent whose question to them is the last thing said here, within 15 minutes.
   */
  private async continuingWith(
    actorId: Id,
    conversation: Conversation,
    replyTo: Id | null,
  ): Promise<Id | null> {
    const allowed = new Set((await this.addressableAgents(actorId, conversation)).map((a) => a.id));
    const isAgent = (userId: Id | null | undefined) => !!userId && allowed.has(userId);
    if (replyTo) {
      const root = await this.sql.get('select * from messages where id = ?', replyTo);
      if (!root) return null;
      if (isAgent(root.addressed_to)) return root.addressed_to;
      if (isAgent(root.author_id)) return root.author_id;
      const answered = await this.sql.get(
        'select author_id from messages where reply_to = ? order by created_at desc, rowid desc limit 1',
        replyTo,
      );
      return isAgent(answered?.author_id) ? answered!.author_id : null;
    }
    const last = await this.sql.get(
      'select * from messages where conversation_id = ? order by created_at desc, rowid desc limit 1',
      conversation.id,
    );
    if (!last || !isAgent(last.author_id) || !String(last.text).includes('?')) return null;
    if (Date.now() - Date.parse(last.created_at) > 15 * 60_000) return null;
    const asked = last.reply_to
      ? await this.sql.get('select author_id from messages where id = ?', last.reply_to)
      : null;
    return asked?.author_id === actorId ? last.author_id : null;
  }
  async postMessage(
    actorId: Id,
    request: SendRequest,
    extra: {
      jobId?: Id;
      approvalId?: Id;
      runtime?: string;
      sourceIds?: Id[];
      relay?: boolean;
      /** This answer was given because another agent asked: who, and what. */
      asked?: { agentId: Id; request: string };
      /** Sent on by a person from their own conversation with their agent. */
      sentBy?: { agentId: Id; ownerId: Id };
      /** Answers to tap, and what the answer read. */
      replies?: string[];
      read?: string[];
      /** Services whose tools the answer used. */
      used?: string[];
    } = {},
  ) {
    const conversation = await this.conversation(request.conversationId);
    // relay: an agent answering in someone's private conversation because their own agent asked it to.
    if (!conversation || (!extra.relay && !(await this.canReadConversation(actorId, conversation))))
      throw new AccessError('Not available.');
    if (request.embed) {
      const piece = await this.resource(request.embed.resourceId);
      if (!piece || !(await this.canReadResource(actorId, piece)))
        throw new AccessError('Not available.');
      if (piece.visibility === 'private' && conversation.kind !== 'agent-private')
        throw new InputError('Share this page before putting part of it in a conversation.');
    }
    const text = String(request.text ?? '')
      .trim()
      .slice(0, 8000);
    if (!text) throw new InputError('Message is empty.');
    const actor = (await this.user(actorId))!;
    if (request.addressedTo && actor.kind === 'human') {
      if (
        !(await this.addressableAgents(actorId, conversation)).some(
          (a) => a.id === request.addressedTo,
        )
      )
        throw new InputError('That agent is not part of this conversation.');
    }
    const delegated = !!request.delegate && actor.kind === 'human';
    if (delegated && !request.addressedTo && conversation.kind !== 'agent-private')
      throw new InputError('Choose an agent to delegate to.');
    if (request.anchor) {
      const resource = await this.resource(request.anchor.resourceId);
      if (!resource || !(await this.canReadResource(actorId, resource)))
        throw new AccessError('Not available.');
      if (
        resource.visibility === 'private' &&
        conversation.kind !== 'agent-private' &&
        conversation.kind !== 'discussion'
      )
        throw new InputError('Share this item before discussing it with others.');
    }
    // Sharing an answer from your private conversation: it must be yours, and it keeps only the
    // sources everyone at the destination could already open.
    let shared: { agentId: Id; ownerId: Id } | null = extra.sentBy ?? null;
    let sharedSources: Id[] = [];
    if (request.sharedFrom) {
      if (actor.kind !== 'human') throw new InputError('Only people share answers.');
      const original = await this.sql.get(
        'select * from messages where id = ?',
        request.sharedFrom,
      );
      const from = original && (await this.conversation(String(original.conversation_id)));
      if (
        !original ||
        !from ||
        from.kind !== 'agent-private' ||
        !from.participantIds.includes(actorId) ||
        (await this.user(String(original.author_id)))?.kind !== 'agent'
      )
        throw new AccessError('Not available.');
      shared = { agentId: String(original.author_id), ownerId: actorId };
      sharedSources = await keep(
        parse<Id[]>(original.sources as string | null) ?? [],
        async (sourceId) => {
          const source = await this.resource(sourceId);
          return (
            !!source &&
            (await this.canReadResource(actorId, source)) &&
            (conversation.kind === 'agent-private' || source.visibility !== 'private')
          );
        },
      );
    }
    if (request.replyTo) {
      const parent = await this.sql.get(
        'select conversation_id from messages where id = ?',
        request.replyTo,
      );
      if (!parent || parent.conversation_id !== conversation.id)
        throw new InputError('Unknown thread.');
    }
    // Talking to an agent works like talking to a person: a reply in its thread, or an answer to the
    // question it just asked you, reaches it without tagging it again.
    const addressedTo =
      request.addressedTo ??
      (actor.kind === 'human' && conversation.kind !== 'agent-private'
        ? await this.continuingWith(actorId, conversation, request.replyTo ?? null)
        : null);
    const messageId = id();
    const message = await this.sql.transaction(async (tx) => {
      await tx.run(
        ...messageRow(messageId, conversation.id, actorId, text, {
          anchor: request.anchor
            ? {
                resourceId: request.anchor.resourceId,
                quote: request.anchor.quote.slice(0, MAX_QUOTE),
                ...(request.anchor.range ? { range: request.anchor.range } : {}),
              }
            : null,
          addressedTo,
          replyTo: request.replyTo ?? null,
          jobId: extra.jobId ?? null,
          approvalId: extra.approvalId ?? null,
          runtime: extra.runtime ?? null,
          delegated,
          embed: request.embed ?? null,
          sources: extra.sourceIds?.length
            ? extra.sourceIds
            : sharedSources.length
              ? sharedSources
              : null,
          context: request.context
            ? {
                resourceIds: (request.context.resourceIds ?? []).slice(0, 12),
                spaceId: request.context.spaceId ?? null,
                conversationIds: (request.context.conversationIds ?? []).slice(0, 4),
                handTo: request.context.handTo ?? null,
              }
            : null,
          sharedFrom: shared,
          asked: extra.asked ?? null,
          replies: extra.replies?.length ? extra.replies : null,
          read: extra.read?.length ? extra.read : null,
          used: extra.used?.length ? extra.used : null,
        }),
      );
      if (actor.kind === 'human') await tx.run(READ, actorId, conversation.id, now());
      return toMessage((await tx.get('select * from messages where id = ?', messageId))!);
    });
    this.changed({
      type: 'message',
      message,
      // A person who says something has read the conversation up to it.
      ...(actor.kind === 'human' ? { touched: { messages: [message.id], reads: [actorId] } } : {}),
    });
    return message;
  }
  /** Takes back something you said: only its author can, and only for a few minutes. */
  async deleteMessage(actorId: Id, messageId: Id) {
    const row = await this.sql.get('select * from messages where id = ?', messageId);
    if (!row || row.author_id !== actorId) throw new AccessError('Not available.');
    if (Date.now() - Date.parse(String(row.created_at)) > 10 * 60_000)
      throw new InputError('It has been up too long to take back. Reply instead.');
    const gone = (
      await this.sql.all(
        'select id from messages where id = ? or reply_to = ?',
        messageId,
        messageId,
      )
    ).map((r) => r.id as Id);
    await this.sql.transaction(async (tx) => {
      await tx.run(
        'delete from reactions where message_id in (select id from messages where id = ? or reply_to = ?)',
        messageId,
        messageId,
      );
      await tx.run('delete from messages where id = ? or reply_to = ?', messageId, messageId);
    });
    this.changed({ type: 'other', touched: { messages: gone } });
  }
  async messages(conversationId: Id, limit = 300) {
    const messages = (
      await this.sql.all(
        'select * from (select *, rowid as seq from messages where conversation_id = ? order by created_at desc, rowid desc limit ?) recent order by created_at, seq',
        conversationId,
        limit,
      )
    ).map(toMessage);
    return this.withReactions(messages);
  }
  /** One message as the snapshot carries it (reactions included), or null when it is gone. */
  async message(messageId: Id) {
    const row = await this.sql.get('select * from messages where id = ?', messageId);
    return row ? (await this.withReactions([toMessage(row)]))[0] : null;
  }
  private async withReactions(messages: Message[]) {
    // Every reaction to these messages in one read, in the order they were made.
    const byMessage = new Map<Id, Map<string, Id[]>>();
    const each = oneOf(this.sql.dialect);
    for (const r of await this.sql.all(
      `select message_id, emoji, user_id from reactions where message_id in ${each} order by rowid`,
      list(
        this.sql.dialect,
        messages.map((m) => m.id),
      ),
    )) {
      const byEmoji = byMessage.get(r.message_id) ?? new Map<string, Id[]>();
      byEmoji.set(r.emoji, [...(byEmoji.get(r.emoji) ?? []), r.user_id]);
      byMessage.set(r.message_id, byEmoji);
    }
    return messages.map((m) => {
      const byEmoji = byMessage.get(m.id);
      return byEmoji
        ? { ...m, reactions: [...byEmoji].map(([emoji, userIds]) => ({ emoji, userIds })) }
        : m;
    });
  }
  /** Adds a reaction, or takes it back if they had already made it. */
  async toggleReaction(actorId: Id, messageId: Id, emoji: string) {
    const row = await this.sql.get('select conversation_id from messages where id = ?', messageId);
    const conversation = row && (await this.conversation(String(row.conversation_id)));
    if (!conversation || !(await this.canReadConversation(actorId, conversation)))
      throw new AccessError('Not available.');
    if (!(REACTIONS as readonly string[]).includes(emoji))
      throw new InputError('Unknown reaction.');
    await this.sql.transaction(async (tx) => {
      const taken = await tx.run(
        'delete from reactions where message_id = ? and user_id = ? and emoji = ?',
        messageId,
        actorId,
        emoji,
      );
      if (!taken.changes)
        await tx.run(
          `insert into reactions (message_id, user_id, emoji) values (?, ?, ?)
           on conflict (message_id, user_id, emoji) do nothing`,
          messageId,
          actorId,
          emoji,
        );
    });
    this.changed({ type: 'other', touched: { messages: [messageId] } });
  }
  async markRead(userId: Id, conversationId: Id) {
    const conversation = await this.conversation(conversationId);
    if (!conversation || !(await this.canReadConversation(userId, conversation)))
      throw new AccessError('Not available.');
    await this.sql.run(READ, userId, conversationId, now());
    this.changed({ type: 'other', touched: { reads: [userId] } });
  }

  // ---------- agent work ----------

  async createJob(input: {
    agentId: Id;
    spaceId: Id;
    conversationId: Id | null;
    kind: JobKind;
    request: string;
    targetResourceId?: Id | null;
    runtime: string;
  }) {
    const jobId = id();
    const at = now();
    await this.sql.run(
      'insert into jobs (id, agent_id, space_id, conversation_id, kind, status, request, target_resource_id, runtime, error, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      jobId,
      input.agentId,
      input.spaceId,
      input.conversationId,
      input.kind,
      'queued',
      input.request.slice(0, 2000),
      input.targetResourceId ?? null,
      input.runtime,
      null,
      at,
      at,
    );
    this.changed({ type: 'other', touched: { jobs: [jobId] } });
    return (await this.job(jobId))!;
  }
  async job(jobId: Id) {
    const row = await this.sql.get('select * from jobs where id = ?', jobId);
    return row ? toJob(row) : null;
  }
  async setJob(
    jobId: Id,
    status: JobStatus,
    patch: { error?: string | null; targetResourceId?: Id | null } = {},
  ) {
    const job = (await this.job(jobId))!;
    await this.sql.run(
      'update jobs set status = ?, error = ?, target_resource_id = ?, updated_at = ? where id = ?',
      status,
      patch.error !== undefined ? patch.error : job.error,
      patch.targetResourceId !== undefined ? patch.targetResourceId : job.targetResourceId,
      now(),
      jobId,
    );
    this.changed({ type: 'other', touched: { jobs: [jobId] } });
  }
  /** Stops work in hand: whoever asked can, and anyone in the space for its shared work. */
  async stopJob(actorId: Id, jobId: Id) {
    const job = await this.job(jobId);
    if (!job || (job.status !== 'running' && job.status !== 'queued'))
      throw new InputError('That has already finished.');
    const conversation = job.conversationId ? await this.conversation(job.conversationId) : null;
    const allowed = conversation
      ? await this.canReadConversation(actorId, conversation)
      : await this.isMember(actorId, job.spaceId);
    if (!allowed || (await this.user(actorId))?.kind !== 'human')
      throw new AccessError('Not available.');
    await this.setJob(jobId, 'failed', { error: `Stopped by ${(await this.user(actorId))!.name}` });
  }
  async createAssignment(input: {
    agentId: Id;
    spaceId: Id;
    conversationId: Id;
    instruction: string;
    createdBy: Id;
  }) {
    const assignmentId = id();
    await this.sql.run(
      'insert into assignments (id, agent_id, space_id, conversation_id, instruction, created_by, active, last_run_at, created_at) values (?, ?, ?, ?, ?, ?, 1, null, ?)',
      assignmentId,
      input.agentId,
      input.spaceId,
      input.conversationId,
      input.instruction.slice(0, 1000),
      input.createdBy,
      now(),
    );
    this.changed({ type: 'other', touched: { parts: true } });
    return toAssignment(
      (await this.sql.get('select * from assignments where id = ?', assignmentId))!,
    );
  }
  async activeAssignments(spaceId: Id) {
    const rows = await this.sql.all(
      'select * from assignments where space_id = ? and active = 1',
      spaceId,
    );
    return rows.map(toAssignment);
  }
  async assignment(assignmentId: Id) {
    const row = await this.sql.get('select * from assignments where id = ?', assignmentId);
    return row ? toAssignment(row) : null;
  }
  async touchAssignment(assignmentId: Id) {
    await this.sql.run('update assignments set last_run_at = ? where id = ?', now(), assignmentId);
  }
  async stopAssignment(actorId: Id, assignmentId: Id) {
    const assignment = await this.assignment(assignmentId);
    const conversation = assignment && (await this.conversation(assignment.conversationId));
    if (!assignment || !conversation || !(await this.canReadConversation(actorId, conversation)))
      throw new AccessError('Not available.');
    await this.sql.run('update assignments set active = 0 where id = ?', assignmentId);
    this.changed({ type: 'other', touched: { parts: true } });
  }
  /**
   * A job an agent does on a schedule. Your own agent answers in your conversation with it; a
   * workspace agent posts in the channel chosen, which the person setting it up must be able to read.
   */
  async createRoutine(
    actorId: Id,
    input: {
      agentId: Id;
      instruction: string;
      cadence: string;
      weekday?: number | null;
      time: string;
      tzOffset: number;
      conversationId?: Id | null;
    },
  ) {
    const agent = await this.user(input.agentId);
    if (!agent || agent.kind !== 'agent' || agent.retired) throw new AccessError('Not available.');
    const instruction = input.instruction.trim().slice(0, 1000);
    if (!instruction) throw new InputError('Say what it should do.');
    if (!['daily', 'weekdays', 'weekly'].includes(input.cadence))
      throw new InputError('Choose how often.');
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.time)) throw new InputError('Choose a time.');
    const weekday = input.cadence === 'weekly' ? Number(input.weekday) : null;
    if (weekday !== null && !(Number.isInteger(weekday) && weekday >= 0 && weekday <= 6))
      throw new InputError('Choose a day.');
    const tz = Math.round(Number(input.tzOffset));
    if (!Number.isFinite(tz) || Math.abs(tz) > 840) throw new InputError('Unknown timezone.');
    let conversation: Conversation | null;
    if (agent.role === 'personal') {
      if ((await this.principal(agent.id)) !== actorId) throw new AccessError('Not available.');
      conversation =
        (
          await this.withPeople(
            await this.sql.all(`select * from conversations where kind = 'agent-private'`),
          )
        ).find((c) => c.participantIds.includes(agent.id)) ?? null;
    } else {
      if (!agent.spaceId || !(await this.isMember(actorId, agent.spaceId)))
        throw new AccessError('Not available.');
      conversation = input.conversationId
        ? await this.conversation(input.conversationId)
        : ((
            await this.withPeople(
              await this.sql.all(
                `select * from conversations where kind = 'channel' and space_id = ? order by created_at limit 1`,
                agent.spaceId,
              ),
            )
          )[0] ?? null);
      if (
        conversation &&
        (conversation.spaceId !== agent.spaceId || conversation.kind !== 'channel')
      )
        throw new InputError('Choose a channel in this workspace.');
    }
    if (!conversation || !(await this.canReadConversation(actorId, conversation)))
      throw new AccessError('Not available.');
    const routineId = id();
    await this.sql.run(
      'insert into routines (id, agent_id, space_id, conversation_id, instruction, cadence, weekday, time, tz_offset, created_by, last_run_at, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, ?)',
      routineId,
      agent.id,
      conversation.spaceId,
      conversation.id,
      instruction,
      input.cadence,
      weekday,
      input.time,
      tz,
      actorId,
      now(),
    );
    this.changed({ type: 'other', touched: { parts: true } });
    return toRoutine((await this.sql.get('select * from routines where id = ?', routineId))!);
  }
  async deleteRoutine(actorId: Id, routineId: Id) {
    const row = await this.sql.get('select * from routines where id = ?', routineId);
    const conversation = row && (await this.conversation(row.conversation_id));
    if (!row || !conversation || !(await this.canReadConversation(actorId, conversation)))
      throw new AccessError('Not available.');
    await this.sql.run('delete from routines where id = ?', routineId);
    this.changed({ type: 'other', touched: { parts: true } });
  }
  /** Routines whose time has come since they last ran (or since they were set up). */
  async dueRoutines(at: Date) {
    return keep((await this.sql.all('select * from routines')).map(toRoutine), async (r) => {
      const due = lastOccurrence(r, at);
      if (!due) return false;
      const since = Date.parse(r.lastRunAt ?? r.createdAt);
      return due.getTime() > since && !(await this.user(r.agentId))?.retired;
    });
  }
  /**
   * Marks a due routine as run. False when another check (or another server) got there first, so
   * each occurrence runs once.
   */
  async claimRoutine(routine: Routine, at: Date) {
    const { changes } = routine.lastRunAt
      ? await this.sql.run(
          'update routines set last_run_at = ? where id = ? and last_run_at = ?',
          at.toISOString(),
          routine.id,
          routine.lastRunAt,
        )
      : await this.sql.run(
          'update routines set last_run_at = ? where id = ? and last_run_at is null',
          at.toISOString(),
          routine.id,
        );
    return changes === 1;
  }
  async createApproval(job: Job, proposal: Proposal) {
    const approvalId = id();
    await this.sql.run(
      'insert into approvals (id, job_id, space_id, agent_id, proposal, status, decided_by, result_resource_id, created_at) values (?, ?, ?, ?, ?, ?, null, null, ?)',
      approvalId,
      job.id,
      job.spaceId,
      job.agentId,
      json(proposal),
      'pending',
      now(),
    );
    this.changed({ type: 'other', touched: { jobs: [job.id], approvals: [approvalId] } });
    return (await this.approval(approvalId))!;
  }
  // ---------- pages agents look after ----------
  /** Who may change what an agent does: its owner, or anyone in its workspace. */
  private async mayDirect(actorId: Id, agent: User) {
    return agent.role === 'personal'
      ? agent.ownerId === actorId
      : !!agent.spaceId && (await this.isMember(actorId, agent.spaceId));
  }
  /** An agent looks after a page, saying something in its feed when the rule is met. */
  async setWatch(actorId: Id, agentId: Id, resourceId: Id, rule: string) {
    const agent = await this.user(agentId);
    const page = await this.resource(resourceId);
    if (
      !agent ||
      agent.kind !== 'agent' ||
      agent.retired ||
      !(await this.mayDirect(actorId, agent))
    )
      throw new AccessError('Not available.');
    if (!page || !isPage(page.kind) || !(await this.canReadResource(actorId, page)))
      throw new AccessError('Not available.');
    if (!(await this.canReadResource(agentId, page)))
      throw new InputError(`${agent.name} can't open ${page.title}, so it can't look after it.`);
    await this.sql.run(
      `insert into watches (agent_id, resource_id, rule, set_by, last_state, created_at) values (?, ?, ?, ?, null, ?)
       on conflict (agent_id, resource_id) do update set rule = excluded.rule, set_by = excluded.set_by, last_state = null`,
      agentId,
      resourceId,
      rule.trim().slice(0, 300),
      actorId,
      now(),
    );
    this.changed({ type: 'other', touched: { parts: true } });
    return { ok: true };
  }
  async dropWatch(actorId: Id, agentId: Id, resourceId: Id) {
    const agent = await this.user(agentId);
    if (!agent || agent.kind !== 'agent' || !(await this.mayDirect(actorId, agent)))
      throw new AccessError('Not available.');
    await this.sql.run(
      'delete from watches where agent_id = ? and resource_id = ?',
      agentId,
      resourceId,
    );
    this.changed({ type: 'other', touched: { parts: true } });
  }
  async watchersOf(resourceId: Id) {
    const rows = await this.sql.all('select * from watches where resource_id = ?', resourceId);
    return rows.map((r) => ({
      ...toWatch(r),
      lastState: r.last_state ? String(r.last_state) : null,
    }));
  }
  async markWatch(agentId: Id, resourceId: Id, state: string) {
    await this.sql.run(
      'update watches set last_state = ? where agent_id = ? and resource_id = ?',
      state,
      agentId,
      resourceId,
    );
  }
  /** A change made at once under "small fixes": put back as it was, by a person. */
  async undoApproval(actorId: Id, approvalId: Id) {
    return this.deciding(approvalId, () => this.undo(actorId, approvalId));
  }
  private async undo(actorId: Id, approvalId: Id) {
    const approval = await this.approval(approvalId);
    if (!approval || !(await this.isMember(actorId, approval.spaceId)))
      throw new AccessError('Not available.');
    if (approval.status !== 'approved' || !approval.proposal.undo)
      throw new InputError('This change cannot be undone here.');
    const page = await this.resource(approval.proposal.resourceId ?? '');
    if (!page || !(await this.canReadResource(actorId, page)))
      throw new AccessError('Not available.');
    if (approval.proposal.kind === 'edit-cells') {
      const edits = cellEdits(approval.proposal.undo);
      if (edits) await this.setCells(actorId, page.id, edits);
    } else if (approval.proposal.kind === 'sheet-ops') {
      const before = JSON.parse(approval.proposal.undo) as {
        edits?: { row: number; col: number; value: string }[];
        filter?: unknown;
      };
      if (before.edits?.length) await this.setCells(actorId, page.id, before.edits);
      if ('filter' in before)
        await this.setSheetLayout(actorId, page.id, { filter: before.filter ?? null });
    } else if (approval.proposal.kind === 'edit-doc') {
      const body = replaceText(page, approval.proposal.body, approval.proposal.title);
      if (body === null) throw new InputError('The page has changed since; undo it by hand.');
      await this.updateResource(actorId, page.id, { body });
    }
    await this.sql.run(
      `update approvals set status = 'undone', decided_by = ? where id = ?`,
      actorId,
      approvalId,
    );
    this.changed({ type: 'other', touched: { approvals: [approvalId] } });
    return (await this.approval(approvalId))!;
  }
  /** A newer draft of the same change takes the place of one still waiting. */
  async replaceApproval(approvalId: Id) {
    await this.sql.transaction(async (tx) => {
      await tx.run(
        `update approvals set status = 'replaced' where id = ? and status = 'pending'`,
        approvalId,
      );
      const job = (await tx.get('select job_id from approvals where id = ?', approvalId))?.job_id;
      if (job)
        await tx.run(
          `update jobs set status = 'done' where id = ? and status = 'awaiting_approval'`,
          job,
        );
    });
    this.changed({ type: 'other', touched: { approvals: [approvalId] } });
  }
  async approval(approvalId: Id) {
    const row = await this.sql.get('select * from approvals where id = ?', approvalId);
    return row ? toApproval(row) : null;
  }
  async decideApproval(
    actorId: Id,
    approvalId: Id,
    decision: 'approved' | 'declined',
    /** The change as the person edited it before accepting. */
    edited?: string,
  ) {
    return this.deciding(approvalId, () => this.decide(actorId, approvalId, decision, edited));
  }
  /**
   * One decision (or undo) on an approval at a time: a second press while the first is still
   * being applied is turned away, so a change is never applied twice.
   */
  private decidingNow = new Set<Id>();
  private async deciding<T>(approvalId: Id, work: () => Promise<T>) {
    if (this.decidingNow.has(approvalId)) throw new InputError('Already being decided.');
    this.decidingNow.add(approvalId);
    try {
      return await work();
    } finally {
      this.decidingNow.delete(approvalId);
    }
  }
  private async decide(
    actorId: Id,
    approvalId: Id,
    decision: 'approved' | 'declined',
    edited?: string,
  ) {
    const approval = await this.approval(approvalId);
    if (!approval) throw new AccessError('Not available.');
    const space = await this.requireMember(actorId, approval.spaceId);
    if ((await this.user(actorId))?.kind !== 'human')
      throw new AccessError('People decide approvals.');
    if (approval.status !== 'pending') throw new InputError('Already decided.');
    if (decision === 'approved' && typeof edited === 'string') {
      if (approval.proposal.kind === 'edit-cells' && !cellEdits(edited))
        throw new InputError('Write one change per line, like B3 = 2800.');
      if (approval.proposal.kind === 'sheet-ops' && typeof readOp(edited, null) === 'string')
        throw new InputError('That operation could not be read.');
      if (!edited.trim()) throw new InputError('There is nothing left to apply.');
      approval.proposal = { ...approval.proposal, body: edited.slice(0, 20_000) };
      await this.sql.run(
        'update approvals set proposal = ? where id = ?',
        json(approval.proposal),
        approvalId,
      );
    }
    const job = await this.job(approval.jobId);
    const from = job?.conversationId ? await this.conversation(job.conversationId) : null;
    if (from && !(await this.canReadConversation(actorId, from)))
      throw new AccessError('Not available.');
    // What comes out of a private conversation stays private to the person until they share it.
    const personal = from?.kind === 'agent-private' || from?.kind === 'dm';
    let resultResourceId: Id | null = null;
    if (decision === 'approved' && approval.proposal.kind === 'create-doc') {
      const author = personal ? actorId : approval.agentId;
      const title = approval.proposal.title.slice(0, 120) || 'Untitled';
      const visibility = space.kind === 'personal' || personal ? 'private' : 'space';
      const canvas = await this.resource(approval.proposal.resourceId ?? '');
      // On a canvas, a card for the new page goes under what is there.
      const below =
        canvas?.kind === 'canvas'
          ? (await this.resourcesIn(space.id))
              .filter((r) => r.parentId === canvas.id && r.placement)
              .reduce((y, r) => Math.max(y, r.placement!.y + r.placement!.height), 0)
          : null;
      resultResourceId = await this.sql.transaction(async (tx) => {
        const made = await this.addResource(tx, author, {
          spaceId: space.id,
          kind: 'doc',
          title,
          body: approval.proposal.body.slice(0, 50_000),
          visibility,
        });
        if (canvas && below !== null)
          await this.addResource(tx, author, {
            spaceId: space.id,
            kind: 'embed',
            title,
            body: json({ resourceId: made })!,
            visibility,
            parentId: canvas.id,
            placement: { x: 48, y: below + 24, width: 288, height: 144 },
          });
        return made;
      });
    }
    if (decision === 'approved' && approval.proposal.kind === 'edit-doc') {
      const page = await this.resource(approval.proposal.resourceId ?? '');
      if (!page || !(await this.canReadResource(actorId, page)))
        throw new AccessError('Not available.');
      const { title, whole } = approval.proposal;
      // A whole-page suggestion applies only to the page exactly as it was suggested against.
      const body = whole
        ? page.body === title
          ? approval.proposal.body
          : null
        : replaceText(page, title, approval.proposal.body);
      if (!title || body === null)
        throw new InputError('The page has changed since this was suggested. Ask again.');
      await this.updateResource(approval.agentId, page.id, { body });
      approval.proposal = { ...approval.proposal, undo: approval.proposal.title };
      await this.sql.run(
        'update approvals set proposal = ? where id = ?',
        json(approval.proposal),
        approvalId,
      );
      resultResourceId = page.id;
    }
    if (decision === 'approved' && approval.proposal.kind === 'edit-cells') {
      const sheet = await this.resource(approval.proposal.resourceId ?? '');
      if (!sheet || sheet.kind !== 'sheet' || !(await this.canReadResource(actorId, sheet)))
        throw new AccessError('Not available.');
      const edits = cellEdits(approval.proposal.body);
      if (!edits) throw new InputError('This change could not be read. Ask again.');
      const before = readSheet(sheet.body).rows;
      approval.proposal = {
        ...approval.proposal,
        undo: edits
          .map((e) => `${colName(e.col)}${e.row + 1} = ${before[e.row]?.[e.col] ?? ''}`)
          .join('\n'),
      };
      await this.sql.run(
        'update approvals set proposal = ? where id = ?',
        json(approval.proposal),
        approvalId,
      );
      await this.setCells(actorId, sheet.id, edits);
      resultResourceId = sheet.id;
    }
    if (decision === 'approved' && approval.proposal.kind === 'sheet-ops') {
      // Worked out again on the sheet as it is now, so it is right even if cells changed since.
      const sheet = await this.resource(approval.proposal.resourceId ?? '');
      if (!sheet || sheet.kind !== 'sheet' || !(await this.canReadResource(actorId, sheet)))
        throw new AccessError('Not available.');
      const op = readOp(approval.proposal.body, null);
      if (typeof op === 'string') throw new InputError('This change could not be read. Ask again.');
      const body = readSheet(sheet.body);
      const result = runOp(body.rows, op);
      if (!result.ok) throw new InputError(`The sheet has changed since: ${result.error}`);
      approval.proposal = {
        ...approval.proposal,
        undo: JSON.stringify(
          result.filter !== undefined
            ? { filter: body.filter ?? null }
            : {
                edits: result.edits.map((e) => ({
                  ...e,
                  value: body.rows[e.row]?.[e.col] ?? '',
                })),
              },
        ),
      };
      await this.sql.run(
        'update approvals set proposal = ? where id = ?',
        json(approval.proposal),
        approvalId,
      );
      if (result.filter !== undefined)
        await this.setSheetLayout(actorId, sheet.id, { filter: result.filter });
      else if (result.edits.length) await this.setCells(actorId, sheet.id, result.edits);
      resultResourceId = sheet.id;
    }
    if (decision === 'approved' && approval.proposal.kind === 'edit-canvas')
      resultResourceId = await this.applyCanvasChange(actorId, approval);
    if (decision === 'approved' && approval.proposal.kind === 'add-step')
      await this.createGoal(actorId, { spaceId: space.id, title: approval.proposal.title });
    // A goal an agent suggested for a page: added as the person who accepts it, if they can open the page.
    if (decision === 'approved' && approval.proposal.kind === 'add-goal') {
      if (!approval.proposal.resourceId) throw new InputError('This goal has no page. Ask again.');
      await this.createGoal(actorId, {
        spaceId: space.id,
        resourceId: approval.proposal.resourceId,
        title: approval.proposal.title,
      });
      resultResourceId = approval.proposal.resourceId;
    }
    if (decision === 'approved' && approval.proposal.kind === 'set-goal') {
      const status = approval.proposal.body.trim().toLowerCase();
      if (!approval.proposal.goalId || !(GOAL_STATUSES as readonly string[]).includes(status))
        throw new InputError('This change could not be read. Ask again.');
      const goal = await this.updateGoal(actorId, approval.proposal.goalId, {
        status: status as GoalStatus,
      });
      resultResourceId = goal.resourceId;
    }
    if (decision === 'approved' && approval.proposal.kind === 'create-skill') {
      // A skill an agent wrote for itself: saved where the work happened and given to that agent.
      const author = await this.user(approval.agentId);
      const home =
        author?.role === 'personal'
          ? await this.personalSpace(await this.principal(approval.agentId))
          : space.id;
      const skill = await this.createSkill(actorId, {
        spaceId: home ?? space.id,
        name: approval.proposal.title,
        body: approval.proposal.body,
      });
      await this.sql.run(
        'insert into agent_skills (agent_id, skill_id) values (?, ?) on conflict do nothing',
        approval.agentId,
        skill.id,
      );
    }
    // An agent asked for by conversation joins the roster only once a person approves it.
    if (decision === 'approved' && approval.proposal.kind === 'create-agent')
      await this.newAgent(actorId, {
        name: approval.proposal.title,
        purpose: approval.proposal.body,
        spaceId: space.kind === 'project' ? space.id : null,
      });
    await this.sql.run(
      'update approvals set status = ?, decided_by = ?, result_resource_id = ? where id = ?',
      decision,
      actorId,
      resultResourceId,
      approvalId,
    );
    await this.setJob(approval.jobId, decision === 'approved' ? 'done' : 'failed', {
      error: decision === 'declined' ? 'Declined' : null,
      targetResourceId: resultResourceId,
    });
    return (await this.approval(approvalId))!;
  }
  /**
   * An agent's accepted change to a canvas: words changed on pieces, new pieces placed tidily
   * where there is room, and arrows between them. Made by the agent, as an accepted edit is.
   */
  private async applyCanvasChange(actorId: Id, approval: Approval) {
    const canvas = await this.resource(approval.proposal.resourceId ?? '');
    if (!canvas || canvas.kind !== 'canvas' || !(await this.canReadResource(actorId, canvas)))
      throw new AccessError('Not available.');
    const op = storedCanvasOp(approval.proposal.body);
    if (!op) throw new InputError('This change could not be read. Ask again.');
    const on = (await this.resourcesIn(canvas.spaceId)).filter((r) => r.parentId === canvas.id);
    const here = new Set(on.map((r) => r.id));
    const named = [
      ...op.change.map((c) => c.piece),
      ...op.add.flatMap((a) => (a.in && !a.in.startsWith('+') ? [a.in] : [])),
      ...op.connect.flatMap((c) => [c.from, c.to]).filter((end) => !end.startsWith('+')),
    ];
    if (named.some((id) => !here.has(id)))
      throw new InputError(
        'Something this changes has been taken off the canvas since. Ask again.',
      );
    const agent = approval.agentId;
    for (const c of op.change)
      await this.updateResource(agent, c.piece, {
        ...(c.text ? { body: c.text } : {}),
        ...(c.color ? { style: c.color } : {}),
      });
    const { placements, grow } = layoutAdds(on, op.add);
    for (const [id, placement] of grow) await this.updateResource(agent, id, { placement });
    const made: Id[] = [];
    for (const [i, a] of op.add.entries())
      made.push(
        (
          await this.createResource(agent, {
            spaceId: canvas.spaceId,
            kind: a.kind,
            body: a.text,
            parentId: canvas.id,
            placement: placements[i],
            style: a.kind === 'sticky' ? a.color : a.kind === 'shape' ? a.shape : undefined,
            visibility: canvas.visibility,
          })
        ).id,
      );
    const end = (e: string) => (e.startsWith('+') ? made[Number(e.slice(1)) - 1] : e);
    for (const c of op.connect)
      await this.createResource(agent, {
        spaceId: canvas.spaceId,
        kind: 'arrow',
        body: json({ from: end(c.from), to: end(c.to) })!,
        parentId: canvas.id,
        visibility: canvas.visibility,
      });
    return canvas.id;
  }
  /** Agent-side resource write: routine context upkeep (orientation) needs no approval. */
  async agentWriteOrientation(agentId: Id, spaceId: Id, body: string) {
    const orientation = (await this.resourcesIn(spaceId)).find((r) => r.role === 'orientation');
    if (!orientation || !(await this.isMember(agentId, spaceId)))
      throw new AccessError('Not available.');
    return this.updateResource(agentId, orientation.id, { body });
  }
  // ---------- skills ----------

  private toSkill(r: Row): Skill {
    return {
      id: r.id,
      spaceId: r.space_id,
      ownerId: r.owner_id,
      name: r.name,
      description: r.description,
      body: r.body,
      updatedAt: r.updated_at,
    };
  }
  async skill(skillId: Id) {
    const row = await this.sql.get('select * from skills where id = ? and deleted = 0', skillId);
    return row ? this.toSkill(row) : null;
  }
  async skillsIn(spaceId: Id) {
    return (
      await this.sql.all(
        'select * from skills where space_id = ? and deleted = 0 order by lower(name)',
        spaceId,
      )
    ).map((r) => this.toSkill(r));
  }
  /** A skill written in a shared space is shared with it; one written in your own space is yours. */
  async createSkill(
    actorId: Id,
    input: { spaceId: Id; name: string; description?: string; body?: string },
  ) {
    const space = await this.requireMember(actorId, input.spaceId);
    const name = String(input.name ?? '')
      .trim()
      .slice(0, 60);
    if (!name) throw new InputError('Name the skill.');
    const skillId = id();
    await this.sql.run(
      'insert into skills (id, space_id, owner_id, name, description, body, updated_at) values (?, ?, ?, ?, ?, ?, ?)',
      skillId,
      space.id,
      await this.principal(actorId),
      name,
      String(input.description ?? '').slice(0, 300),
      String(input.body ?? '').slice(0, 8000),
      now(),
    );
    this.changed({ type: 'other', touched: { parts: true } });
    return (await this.skill(skillId))!;
  }
  async updateSkill(
    actorId: Id,
    skillId: Id,
    patch: { name?: string; description?: string; body?: string },
  ) {
    const skill = await this.skill(skillId);
    if (!skill || !(await this.isMember(actorId, skill.spaceId)))
      throw new AccessError('Not available.');
    const name = patch.name === undefined ? skill.name : patch.name.trim().slice(0, 60);
    if (!name) throw new InputError('Name the skill.');
    await this.sql.run(
      'update skills set name = ?, description = ?, body = ?, updated_at = ? where id = ?',
      name,
      (patch.description ?? skill.description).slice(0, 300),
      (patch.body ?? skill.body).slice(0, 8000),
      now(),
      skillId,
    );
    this.changed({ type: 'other', touched: { parts: true } });
    return (await this.skill(skillId))!;
  }
  async deleteSkill(actorId: Id, skillId: Id) {
    const skill = await this.skill(skillId);
    if (!skill || !(await this.isMember(actorId, skill.spaceId)))
      throw new AccessError('Not available.');
    await this.sql.transaction(async (tx) => {
      await tx.run('update skills set deleted = 1 where id = ?', skillId);
      await tx.run('delete from agent_skills where skill_id = ?', skillId);
    });
    this.changed({ type: 'other', touched: { parts: true } });
  }
  /** Gives an agent a skill, or takes it away. A shared agent can only carry shared skills. */
  async setAgentSkill(actorId: Id, agentId: Id, skillId: Id, on: boolean) {
    const agent = await this.manageableAgent(actorId, agentId);
    const skill = await this.skill(skillId);
    if (!skill || !(await this.isMember(actorId, skill.spaceId)))
      throw new AccessError('Not available.');
    if (on && agent.role === 'project' && skill.spaceId !== agent.spaceId)
      throw new InputError('A shared agent can only use skills shared with its space.');
    if (on)
      await this.sql.run(
        'insert into agent_skills (agent_id, skill_id) values (?, ?) on conflict do nothing',
        agentId,
        skillId,
      );
    else
      await this.sql.run(
        'delete from agent_skills where agent_id = ? and skill_id = ?',
        agentId,
        skillId,
      );
    this.changed({ type: 'other', touched: { parts: true } });
  }
  async skillsOf(agentId: Id) {
    const rows = await this.sql.all(
      'select s.* from agent_skills a join skills s on s.id = a.skill_id where a.agent_id = ? and s.deleted = 0 order by lower(s.name)',
      agentId,
    );
    return rows.map((r) => this.toSkill(r));
  }

  // ---------- goals ----------

  private toGoal(r: Record<string, any>): Goal {
    const status: GoalStatus = (GOAL_STATUSES as readonly string[]).includes(r.status)
      ? r.status
      : r.done
        ? 'done'
        : 'todo';
    return {
      id: r.id,
      spaceId: r.space_id,
      resourceId: r.resource_id ?? null,
      initiativeId: r.initiative_id ?? null,
      linkId: r.link_id ?? null,
      title: r.title,
      ownerId: r.owner_id,
      agentId: r.agent_id,
      due: r.due,
      status,
      done: status === 'done',
      position: Number(r.position),
      sourceMessageId: r.source_message_id,
      createdBy: r.created_by,
    };
  }
  /** Every goal in a space, the plan's steps and every page's goals, with no access check. */
  async goals(spaceId: Id): Promise<Goal[]> {
    return (
      await this.sql.all('select * from goals where space_id = ? order by position, rowid', spaceId)
    ).map((r) => this.toGoal(r));
  }
  /** The space's plan: its goals that belong to no page. */
  async planOf(spaceId: Id): Promise<Goal[]> {
    return (await this.goals(spaceId)).filter((g) => !g.resourceId);
  }
  /** The goals on one page, in order. Callers check that the page can be opened. */
  async goalsOn(resourceId: Id): Promise<Goal[]> {
    return (
      await this.sql.all(
        'select * from goals where resource_id = ? order by position, rowid',
        resourceId,
      )
    ).map((r) => this.toGoal(r));
  }
  /** The goals in a space someone may see: the plan, and the goals of pages they can open. */
  async goalsFor(userId: Id, spaceId: Id): Promise<Goal[]> {
    const all = await this.goals(spaceId);
    const pages = new Map<Id, boolean>();
    const out: Goal[] = [];
    for (const goal of all) {
      if (!goal.resourceId) {
        out.push(goal);
        continue;
      }
      if (!pages.has(goal.resourceId)) {
        const page = await this.resource(goal.resourceId);
        pages.set(goal.resourceId, !!page && (await this.canReadResource(userId, page)));
      }
      if (pages.get(goal.resourceId)) out.push(goal);
    }
    return out;
  }
  /**
   * Checks that someone may change a goal: a member of its space, and for a page's goal, someone
   * who can open that page. Returns the goal's row.
   */
  private async requireGoal(actorId: Id, goalId: Id) {
    const row = await this.sql.get('select * from goals where id = ?', goalId);
    if (!row) throw new AccessError('Not available.');
    await this.requireMember(actorId, row.space_id);
    if (row.resource_id) {
      const page = await this.resource(row.resource_id);
      if (!page || !(await this.canReadResource(actorId, page)))
        throw new AccessError('Not available.');
    }
    return row;
  }
  /** A date as YYYY-MM-DD, or null. */
  private static day(value: string | null | undefined) {
    return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
  }
  /** An initiative of this space, or null. */
  private async initiativeIn(spaceId: Id, initiativeId: Id | null | undefined) {
    if (!initiativeId) return null;
    const row = await this.sql.get(
      'select id from initiatives where id = ? and space_id = ?',
      initiativeId,
      spaceId,
    );
    return row ? (row.id as Id) : null;
  }
  async createGoal(
    actorId: Id,
    input: {
      spaceId: Id;
      title: string;
      sourceMessageId?: Id | null;
      /** The page the goal belongs to; none for a step in the space's plan. */
      resourceId?: Id | null;
      initiativeId?: Id | null;
      /** Filled in at once, so a card added in a board column lands in that column. */
      status?: GoalStatus;
      ownerId?: Id | null;
      agentId?: Id | null;
      due?: string | null;
      linkId?: Id | null;
    },
  ) {
    let spaceId = input.spaceId;
    let resourceId: Id | null = null;
    if (input.resourceId) {
      const page = await this.resource(input.resourceId);
      if (!page || !isPage(page.kind) || !(await this.canReadResource(actorId, page)))
        throw new AccessError('Not available.');
      spaceId = page.spaceId;
      resourceId = page.id;
    }
    const space = await this.requireMember(actorId, spaceId);
    const title = String(input.title ?? '')
      .trim()
      .slice(0, 200);
    if (!title)
      throw new InputError(resourceId ? 'Write the goal first.' : 'Write the step first.');
    let source: Id | null = null;
    if (input.sourceMessageId && !resourceId) {
      // Only a message everyone in this space can read may be linked from its shared plan.
      const row = await this.sql.get(
        'select conversation_id from messages where id = ?',
        input.sourceMessageId,
      );
      const conversation = row && (await this.conversation(row.conversation_id));
      if (
        conversation &&
        (await this.canReadConversation(actorId, conversation)) &&
        (space.kind === 'personal' ||
          (conversation.kind === 'channel' && conversation.spaceId === space.id))
      )
        source = input.sourceMessageId;
    }
    const goalId = id();
    const position = Number(
      (resourceId
        ? await this.sql.get(
            'select coalesce(max(position), 0) + 1 n from goals where resource_id = ?',
            resourceId,
          )
        : await this.sql.get(
            'select coalesce(max(position), 0) + 1 n from goals where space_id = ? and resource_id is null',
            space.id,
          ))!.n,
    );
    await this.sql.run(
      'insert into goals (id, space_id, title, owner_id, agent_id, due, done, position, source_message_id, created_by, created_at, resource_id, initiative_id, status) values (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)',
      goalId,
      space.id,
      title,
      space.kind === 'personal' ? actorId : null,
      null,
      null,
      position,
      source,
      actorId,
      now(),
      resourceId,
      await this.initiativeIn(space.id, input.initiativeId),
      'todo',
    );
    const rest = {
      ...(input.status ? { status: input.status } : {}),
      ...(input.ownerId ? { ownerId: input.ownerId } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
      ...(input.due ? { due: input.due } : {}),
      ...(input.linkId ? { linkId: input.linkId } : {}),
    };
    // The rest goes through updateGoal's own checks (members only, a page they can open).
    if (Object.keys(rest).length) return this.updateGoal(actorId, goalId, rest);
    this.changed({ type: 'other', touched: { partsIn: [space.id] } });
    return this.toGoal((await this.sql.get('select * from goals where id = ?', goalId))!);
  }
  /**
   * A page a goal can point at: a page (not a canvas piece) in the goal's space that the actor can
   * open. Anything else is dropped rather than refused, like an owner who is not a member.
   */
  private async linkIn(actorId: Id, spaceId: Id, linkId: Id | null | undefined) {
    if (!linkId) return null;
    const page = await this.resource(linkId);
    return page &&
      page.spaceId === spaceId &&
      isPage(page.kind) &&
      (await this.canReadResource(actorId, page))
      ? page.id
      : null;
  }
  async updateGoal(
    actorId: Id,
    goalId: Id,
    patch: {
      title?: string;
      ownerId?: Id | null;
      agentId?: Id | null;
      due?: string | null;
      done?: boolean;
      status?: GoalStatus;
      initiativeId?: Id | null;
      /** A page in the same space this goal is about (a brief, a design), or null to clear it. */
      linkId?: Id | null;
      /**
       * Where it goes among its page's goals (or the plan's steps): just before this goal, or at
       * the end for null. Left out, it stays where it is. A board drop sends it with the column.
       */
      beforeId?: Id | null;
    },
  ) {
    const row = await this.requireGoal(actorId, goalId);
    const memberOf = async (userId: Id | null | undefined, kind: 'human' | 'agent') => {
      if (!userId) return null;
      const u = await this.user(userId);
      return u && u.kind === kind && (await this.isMember(userId, row.space_id)) ? userId : null;
    };
    const title =
      patch.title === undefined ? row.title : patch.title.trim().slice(0, 200) || row.title;
    const was = this.toGoal(row).status;
    const status: GoalStatus =
      patch.status && (GOAL_STATUSES as readonly string[]).includes(patch.status)
        ? patch.status
        : patch.done === undefined
          ? was
          : patch.done
            ? 'done'
            : was === 'done'
              ? 'todo'
              : was;
    const order =
      patch.beforeId === undefined
        ? null
        : (row.resource_id
            ? await this.goalsOn(row.resource_id)
            : await this.planOf(row.space_id)
          ).filter((g) => g.id !== goalId);
    if (order) {
      const at = order.findIndex((g) => g.id === patch.beforeId);
      order.splice(at < 0 ? order.length : at, 0, this.toGoal(row));
    }
    const values = [
      title,
      patch.ownerId === undefined ? row.owner_id : await memberOf(patch.ownerId, 'human'),
      patch.agentId === undefined ? row.agent_id : await memberOf(patch.agentId, 'agent'),
      patch.due === undefined ? row.due : Store.day(patch.due),
      status === 'done' ? 1 : 0,
      status,
      patch.initiativeId === undefined
        ? row.initiative_id
        : await this.initiativeIn(row.space_id, patch.initiativeId),
      patch.linkId === undefined
        ? (row.link_id ?? null)
        : await this.linkIn(actorId, row.space_id, patch.linkId),
      goalId,
    ];
    await this.sql.transaction(async (tx) => {
      // Renumbered whole, so the order stays clean however many drops come in.
      if (order)
        for (const [index, goal] of order.entries())
          if (goal.position !== index + 1)
            await tx.run('update goals set position = ? where id = ?', index + 1, goal.id);
      await tx.run(
        'update goals set title = ?, owner_id = ?, agent_id = ?, due = ?, done = ?, status = ?, initiative_id = ?, link_id = ? where id = ?',
        ...values,
      );
    });
    this.changed({ type: 'other', touched: { partsIn: [row.space_id as Id] } });
    return this.toGoal((await this.sql.get('select * from goals where id = ?', goalId))!);
  }
  /** Moves a goal one place earlier or later among its page's goals, or in the plan. */
  async moveGoal(actorId: Id, goalId: Id, direction: 'up' | 'down') {
    const row = await this.requireGoal(actorId, goalId);
    const order = row.resource_id
      ? await this.goalsOn(row.resource_id)
      : await this.planOf(row.space_id);
    const index = order.findIndex((g) => g.id === goalId);
    const other = order[index + (direction === 'up' ? -1 : 1)];
    if (!other) return;
    await this.sql.transaction(async (tx) => {
      await tx.run('update goals set position = ? where id = ?', other.position, goalId);
      await tx.run('update goals set position = ? where id = ?', order[index].position, other.id);
    });
    this.changed({ type: 'other', touched: { partsIn: [row.space_id as Id] } });
  }
  async deleteGoal(actorId: Id, goalId: Id) {
    const row = await this.sql.get('select id from goals where id = ?', goalId);
    if (!row) return;
    const goal = await this.requireGoal(actorId, goalId);
    await this.sql.run('delete from goals where id = ?', goalId);
    this.changed({ type: 'other', touched: { partsIn: [goal.space_id as Id] } });
  }

  // ---------- initiatives ----------

  private toInitiative(r: Record<string, any>): Initiative {
    return {
      id: r.id,
      spaceId: r.space_id,
      title: r.title,
      detail: r.detail ?? '',
      ownerId: r.owner_id ?? null,
      due: r.due ?? null,
      status: (INITIATIVE_STATUSES as readonly string[]).includes(r.status) ? r.status : 'active',
      position: Number(r.position),
      createdBy: r.created_by,
      createdAt: r.created_at,
    };
  }
  /** A space's initiatives, in order. Everyone in the space sees them all. */
  async initiatives(spaceId: Id): Promise<Initiative[]> {
    return (
      await this.sql.all(
        'select * from initiatives where space_id = ? order by position, rowid',
        spaceId,
      )
    ).map((r) => this.toInitiative(r));
  }
  private async requireInitiative(actorId: Id, initiativeId: Id) {
    const row = await this.sql.get('select * from initiatives where id = ?', initiativeId);
    if (!row) throw new AccessError('Not available.');
    await this.requireMember(actorId, row.space_id);
    return row;
  }
  async createInitiative(
    actorId: Id,
    input: { spaceId: Id; title: string; detail?: string; due?: string | null },
  ) {
    const space = await this.requireMember(actorId, input.spaceId);
    const actor = await this.user(actorId);
    if (actor?.kind !== 'human') throw new AccessError('Only people set initiatives.');
    const title = String(input.title ?? '')
      .trim()
      .slice(0, 200);
    if (!title) throw new InputError('Name the initiative first.');
    const initiativeId = id();
    const position = Number(
      (await this.sql.get(
        'select coalesce(max(position), 0) + 1 n from initiatives where space_id = ?',
        space.id,
      ))!.n,
    );
    await this.sql.run(
      'insert into initiatives (id, space_id, title, detail, owner_id, due, status, position, created_by, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      initiativeId,
      space.id,
      title,
      String(input.detail ?? '')
        .trim()
        .slice(0, 1000),
      actorId,
      Store.day(input.due),
      'active',
      position,
      actorId,
      now(),
    );
    this.changed({ type: 'other', touched: { partsIn: [space.id] } });
    return this.toInitiative(
      (await this.sql.get('select * from initiatives where id = ?', initiativeId))!,
    );
  }
  async updateInitiative(
    actorId: Id,
    initiativeId: Id,
    patch: {
      title?: string;
      detail?: string;
      ownerId?: Id | null;
      due?: string | null;
      status?: InitiativeStatus;
    },
  ) {
    const row = await this.requireInitiative(actorId, initiativeId);
    const owner = async (userId: Id | null | undefined) => {
      if (!userId) return null;
      const u = await this.user(userId);
      return u?.kind === 'human' && (await this.isMember(userId, row.space_id)) ? userId : null;
    };
    await this.sql.run(
      'update initiatives set title = ?, detail = ?, owner_id = ?, due = ?, status = ? where id = ?',
      patch.title === undefined ? row.title : patch.title.trim().slice(0, 200) || row.title,
      patch.detail === undefined ? row.detail : patch.detail.trim().slice(0, 1000),
      patch.ownerId === undefined ? row.owner_id : await owner(patch.ownerId),
      patch.due === undefined ? row.due : Store.day(patch.due),
      patch.status && (INITIATIVE_STATUSES as readonly string[]).includes(patch.status)
        ? patch.status
        : row.status,
      initiativeId,
    );
    this.changed({ type: 'other', touched: { partsIn: [row.space_id as Id] } });
    return this.toInitiative(
      (await this.sql.get('select * from initiatives where id = ?', initiativeId))!,
    );
  }
  async moveInitiative(actorId: Id, initiativeId: Id, direction: 'up' | 'down') {
    const row = await this.requireInitiative(actorId, initiativeId);
    const order = await this.initiatives(row.space_id);
    const index = order.findIndex((i) => i.id === initiativeId);
    const other = order[index + (direction === 'up' ? -1 : 1)];
    if (!other) return;
    await this.sql.transaction(async (tx) => {
      await tx.run(
        'update initiatives set position = ? where id = ?',
        other.position,
        initiativeId,
      );
      await tx.run(
        'update initiatives set position = ? where id = ?',
        order[index].position,
        other.id,
      );
    });
    this.changed({ type: 'other', touched: { partsIn: [row.space_id as Id] } });
  }
  /** Removes an initiative. Goals that served it stay, no longer tied to it. */
  async deleteInitiative(actorId: Id, initiativeId: Id) {
    const row = await this.sql.get('select id from initiatives where id = ?', initiativeId);
    if (!row) return;
    const initiative = await this.requireInitiative(actorId, initiativeId);
    await this.sql.transaction(async (tx) => {
      await tx.run('update goals set initiative_id = null where initiative_id = ?', initiativeId);
      await tx.run('delete from initiatives where id = ?', initiativeId);
    });
    this.changed({ type: 'other', touched: { partsIn: [initiative.space_id as Id] } });
  }

  async usageToday() {
    const day = now().slice(0, 10);
    return Number((await this.sql.get('select tokens from usage where day = ?', day))?.tokens ?? 0);
  }
  async addUsage(tokens: number) {
    await this.sql.run(
      'insert into usage (day, tokens) values (?, ?) on conflict (day) do update set tokens = usage.tokens + excluded.tokens',
      now().slice(0, 10),
      Math.max(0, Math.round(tokens)),
    );
  }

  /** What a provider other than OpenAI (the fallback) used, per UTC day: tokens and dollars. */
  async addProviderUsage(provider: string, tokens: number, dollars: number) {
    await this.sql.run(
      'insert into provider_usage (day, provider, tokens, dollars) values (?, ?, ?, ?) on conflict (day, provider) do update set tokens = provider_usage.tokens + excluded.tokens, dollars = provider_usage.dollars + excluded.dollars',
      now().slice(0, 10),
      provider,
      Math.max(0, Math.round(tokens)),
      Math.max(0, dollars),
    );
  }
  /** Everything a provider has used since this database began. */
  async providerUsage(provider: string) {
    const row = await this.sql.get(
      'select coalesce(sum(tokens), 0) as tokens, coalesce(sum(dollars), 0) as dollars from provider_usage where provider = ?',
      provider,
    );
    return { tokens: Number(row?.tokens ?? 0), dollars: Number(row?.dollars ?? 0) };
  }

  /** Tokens agents used today for one space or on behalf of one person. */
  async agentUsageToday(scope: 'space' | 'person', key: Id) {
    const row = await this.sql.get(
      'select tokens from agent_usage where day = ? and scope = ? and key = ?',
      now().slice(0, 10),
      scope,
      key,
    );
    return Number(row?.tokens ?? 0);
  }
  async addAgentUsage(spaceId: Id, personId: Id | null, tokens: number) {
    const add = (scope: string, key: Id) =>
      this.sql.run(
        'insert into agent_usage (day, scope, key, tokens) values (?, ?, ?, ?) on conflict (day, scope, key) do update set tokens = agent_usage.tokens + excluded.tokens',
        now().slice(0, 10),
        scope,
        key,
        Math.max(0, Math.round(tokens)),
      );
    await add('space', spaceId);
    if (personId) await add('person', personId);
  }

  /**
   * Agents at work now, as much as this person may know: by the spaces they are in, and the pages
   * and conversations they can open (the snapshot passes sets; live updates pass checks).
   */
  async activityFor(
    spaceIds: ReadonlySet<Id>,
    resourceIds: { has(id: Id): boolean | Promise<boolean> },
    conversationIds: { has(id: Id): boolean | Promise<boolean> },
  ): Promise<Snapshot['activity']> {
    const working = (
      await this.sql.all(
        `select * from jobs where status in ('queued', 'running', 'awaiting_approval') and kind != 'maintenance' order by created_at desc limit 100`,
      )
    )
      .map(toJob)
      .filter((j) => spaceIds.has(j.spaceId));
    const activity: Snapshot['activity'] = [];
    for (const j of working) {
      const a = {
        agentId: j.agentId,
        spaceId: j.spaceId,
        resourceId:
          j.targetResourceId && (await resourceIds.has(j.targetResourceId))
            ? j.targetResourceId
            : null,
        conversationId:
          j.conversationId && (await conversationIds.has(j.conversationId))
            ? j.conversationId
            : null,
        status: j.status === 'awaiting_approval' ? ('waiting' as const) : ('working' as const),
        since: j.createdAt,
      };
      // Someone else's agent waiting on its owner is not this person's business.
      if (a.status === 'working' || a.conversationId !== null) activity.push(a);
    }
    return activity;
  }

  // ---------- snapshot ----------

  async snapshot(
    userId: Id,
    presence: Presence[],
    runtime: Snapshot['runtime'],
  ): Promise<Snapshot> {
    // The version before anything is read: changes after it are sent again, never missed.
    const version = this.version;
    const me = (await this.user(userId))!;
    const spaces: Space[] = [];
    for (const r of await this.sql.all(
      'select s.*, m.visited_at from spaces s join members m on m.space_id = s.id where m.user_id = ? order by s.kind desc, s.created_at',
      userId,
    )) {
      const agent = r.kind === 'project' ? await this.projectAgent(r.id) : null;
      spaces.push({
        id: r.id,
        kind: r.kind,
        name: r.name,
        ownerId: r.owner_id,
        ...(agent ? { agentId: agent.id } : {}),
        ...(r.visited_at ? { visitedAt: String(r.visited_at) } : {}),
      } as Space);
    }
    const spaceIds = new Set(spaces.map((s) => s.id));
    const members = (await this.sql.all('select * from members'))
      .filter((m) => spaceIds.has(m.space_id))
      .map((m) => ({ spaceId: m.space_id, userId: m.user_id, role: m.role }) as Member);
    const grants = new Map<Id, Id[]>();
    for (const g of await this.sql.all('select resource_id, user_id from grants'))
      grants.set(g.resource_id, [...(grants.get(g.resource_id) ?? []), g.user_id]);
    const resources = (
      await this.readableIn(
        userId,
        spaces.map((s) => s.id),
      )
    ).map((r) => (grants.has(r.id) ? { ...r, grants: grants.get(r.id) } : r));
    const everyConversation = await this.allConversations();
    const conversations = await keep(everyConversation, (c) => this.canReadConversation(userId, c));
    const conversationIds = new Set(conversations.map((c) => c.id));
    const messages: Message[] = [];
    for (const c of conversations) messages.push(...(await this.messages(c.id)));
    const visibleUserIds = new Set<Id>([
      ...members.map((m) => m.userId),
      ...conversations.flatMap((c) => c.participantIds),
    ]);
    const given = new Map<Id, Id[]>();
    for (const row of await this.sql.all(
      'select a.agent_id, a.skill_id from agent_skills a join skills s on s.id = a.skill_id where s.deleted = 0',
    ))
      given.set(row.agent_id, [...(given.get(row.agent_id) ?? []), row.skill_id]);
    // Everyone's own agent is known to the people they share a space with: its name and look, never
    // its purpose or instructions.
    const teammates = new Set(members.map((m) => m.userId));
    // Each person's prime agent: the first personal agent they made that is still working.
    const primeAgent = new Map<Id, Id>();
    for (const row of await this.sql.all(
      `select id, owner_id from users where kind = 'agent' and role = 'personal' and retired = 0 order by created_at, rowid`,
    ))
      if (!primeAgent.has(row.owner_id)) primeAgent.set(row.owner_id, row.id);
    const users = (await this.sql.all('select * from users'))
      .map(toUser)
      .filter(
        (u) =>
          (u.kind === 'human' && (!this.closed || u.id === userId || visibleUserIds.has(u.id))) ||
          visibleUserIds.has(u.id) ||
          // Only each person's prime agent; any other private agents they make stay unseen.
          (u.role === 'personal' &&
            !!u.ownerId &&
            teammates.has(u.ownerId) &&
            primeAgent.get(u.ownerId) === u.id),
      )
      .map((u) =>
        u.kind !== 'agent'
          ? u
          : visibleUserIds.has(u.id)
            ? { ...u, skillIds: given.get(u.id) ?? [] }
            : { ...u, purpose: '', instructions: '', skillIds: [] },
      );
    const jobs = (
      await this.sql.all('select * from jobs order by created_at desc, rowid desc limit 500')
    )
      .map(toJob)
      .filter(
        (j) =>
          spaceIds.has(j.spaceId) && (!j.conversationId || conversationIds.has(j.conversationId)),
      );
    const resourceIds = new Set(resources.map((r) => r.id));
    const activity = await this.activityFor(spaceIds, resourceIds, conversationIds);
    for (const job of jobs)
      if (job.targetResourceId && !resourceIds.has(job.targetResourceId))
        job.targetResourceId = null;
    const assignments = (await this.sql.all('select * from assignments'))
      .map(toAssignment)
      .filter((a) => conversationIds.has(a.conversationId));
    const routines = (await this.sql.all('select * from routines order by created_at'))
      .map(toRoutine)
      .filter((r) => conversationIds.has(r.conversationId));
    const recentApprovals = (
      await this.sql.all('select * from approvals order by created_at desc, rowid desc limit 200')
    ).map(toApproval);
    const each = oneOf(this.sql.dialect);
    const jobConversation = new Map(
      (
        await this.sql.all(
          `select id, conversation_id from jobs where id in ${each}`,
          list(this.sql.dialect, [...new Set(recentApprovals.map((a) => a.jobId))]),
        )
      ).map((r) => [r.id, r.conversation_id as Id | null]),
    );
    // A suggestion made in a private conversation is seen only by the people in it.
    const approvals = recentApprovals.filter((a) => {
      const from = jobConversation.get(a.jobId);
      return spaceIds.has(a.spaceId) && (!from || conversationIds.has(from));
    });
    const goals: Goal[] = [];
    const initiatives: Initiative[] = [];
    const skills: Skill[] = [];
    for (const space of spaces) {
      // A page's goals go only to people who can open the page.
      goals.push(
        ...(await this.goals(space.id)).filter(
          (g) => !g.resourceId || resourceIds.has(g.resourceId),
        ),
      );
      initiatives.push(...(await this.initiatives(space.id)));
      skills.push(...(await this.skillsIn(space.id)));
    }
    const lastRead = Object.fromEntries(
      (
        await this.sql.all(
          'select conversation_id, last_read_at from reads where user_id = ?',
          userId,
        )
      ).map((r) => [r.conversation_id, r.last_read_at]),
    );
    const visiblePresence = presence
      .filter((p) => p.userId !== userId && (!p.spaceId || spaceIds.has(p.spaceId)))
      .map((p) => ({
        ...p,
        spaceId: p.spaceId && spaceIds.has(p.spaceId) ? p.spaceId : null,
        resourceId: p.resourceId && resourceIds.has(p.resourceId) ? p.resourceId : null,
        conversationId:
          p.conversationId && conversationIds.has(p.conversationId) ? p.conversationId : null,
      }));
    return {
      version,
      me,
      users,
      spaces,
      members,
      resources,
      conversations,
      messages,
      jobs,
      assignments,
      routines,
      approvals,
      agentRequests: await this.agentRequestsFor(userId),
      watches: (await this.sql.all('select * from watches order by created_at'))
        .map(toWatch)
        .filter(
          (w) =>
            users.some((u) => u.id === w.agentId) &&
            resources.some((r: Resource) => r.id === w.resourceId),
        ),
      goals,
      initiatives,
      skills,
      activity,
      presence: visiblePresence,
      lastRead,
      runtime,
    };
  }
}
