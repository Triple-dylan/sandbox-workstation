import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { Change, Parts } from '../shared/live.ts';
import type { Id, Snapshot } from '../shared/types.ts';
import { touchedBy, type Store, type Touched } from './store.ts';

/** How many changes are kept to send again to a browser that reconnects. */
const KEPT = 5000;
/** Changes are gathered this long, then sent together. */
const BATCH_MS = 40;

type Seen = {
  resources: Set<Id>;
  messages: Set<Id>;
  conversations: Set<Id>;
  jobs: Set<Id>;
  approvals: Set<Id>;
};
const KINDS = ['resources', 'messages', 'conversations', 'jobs', 'approvals'] as const;
/** `from`: the version this stream's browser already has; older changes are not sent to it again. */
type Stream = { userId: Id; legacy: boolean; from: number };

/**
 * Live updates. Each change says what it touched (`Touched`); every open browser is sent those
 * records as its person may see them, checked by the same access rules as the snapshot
 * (`canReadResource`, `canReadConversation`). Nobody is sent a record they cannot open. A record
 * that someone saw and may no longer see goes out as a bare id under `gone`, and only to them.
 *
 * Every event carries `id: <epoch>:<version>`. A browser that reconnects sends it back
 * (`Last-Event-ID`) and is sent what it missed, or told to fetch its snapshot again (`resync`) when
 * that is no longer known: the server restarted, or too much happened meanwhile. A change that
 * says nothing about what it touched also makes everyone fetch again.
 */
export class Live {
  /** Changes from before a restart can't be sent again: a browser from then starts over. */
  readonly epoch = randomUUID().slice(0, 8);
  private readonly store: Store;
  private readonly kept: { v: number; touched: Touched }[] = [];
  private pending: { v: number; touched: Touched }[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Everything goes out in order: one batch, reconnect or ping at a time. */
  private chain: Promise<void> = Promise.resolve();
  /** The version everyone has been sent up to. */
  private sentUpTo: number;
  private readonly streams = new Map<ServerResponse, Stream>();
  /** What each person has been sent, so a record they lose sight of is taken back from them only. */
  private readonly seen = new Map<Id, Seen>();
  private readonly off: () => void;
  /** A person's small lists as their snapshot has them (`PART_KEYS`), from the app's snapshot. */
  private readonly parts: ((userId: Id) => Promise<Parts>) | null;

  constructor(store: Store, options: { parts?: (userId: Id) => Promise<Parts> } = {}) {
    this.store = store;
    this.parts = options.parts ?? null;
    this.sentUpTo = store.version;
    this.off = store.onChange((event) => {
      const touched = touchedBy(event);
      this.kept.push({ v: store.version, touched });
      if (this.kept.length > KEPT) this.kept.splice(0, this.kept.length - KEPT);
      this.pending.push({ v: store.version, touched });
      this.timer ??= setTimeout(() => {
        this.timer = null;
        this.enqueue(() => this.flush());
      }, BATCH_MS);
    });
  }

  /** The tag a browser compares with what it has applied: `<epoch>:<version>`. */
  tag() {
    return `${this.epoch}:${this.store.version}`;
  }

  /** A snapshot went to this person: what it holds is theirs to be told about. */
  saw(userId: Id, snapshot: Snapshot) {
    const seen = this.seenBy(userId);
    for (const r of snapshot.resources) seen.resources.add(r.id);
    for (const m of snapshot.messages) seen.messages.add(m.id);
    for (const c of snapshot.conversations) seen.conversations.add(c.id);
    for (const j of snapshot.jobs) seen.jobs.add(j.id);
    for (const a of snapshot.approvals) seen.approvals.add(a.id);
  }

  /**
   * A browser's live stream. `since` is the tag it has applied (`Last-Event-ID`, or the snapshot's
   * on first connect). With no tag at all it is a page from before changes were sent: it is told
   * only the version, as before, and fetches its snapshot again each time.
   */
  connect(res: ServerResponse, userId: Id, since: string | null) {
    this.enqueue(async () => {
      if (res.destroyed || res.writableEnded) return;
      const legacy = since === null;
      const at = Number(since?.split(':')[1]);
      // A snapshot taken before the next batch goes out already holds what that batch has up to it.
      const from = Math.max(this.sentUpTo, Number.isInteger(at) && !legacy ? at : 0);
      if (legacy) res.write(`data: ${this.sentUpTo}\n\n`);
      else {
        const missed = this.missedSince(since);
        if (missed === 'resync') this.write(res, 'resync', String(this.sentUpTo));
        else {
          const change = missed ? await this.project(userId, missed) : null;
          if (change === 'resync') this.write(res, 'resync', String(this.sentUpTo));
          else if (change) this.write(res, 'change', JSON.stringify(change));
          else this.write(res, 'v', String(this.sentUpTo));
        }
      }
      this.streams.set(res, { userId, legacy, from });
    });
    res.on('close', () => this.streams.delete(res));
  }

  /** Tells every browser the line is alive, and the version it is up to. */
  ping() {
    this.enqueue(async () => {
      for (const [res, stream] of this.streams)
        if (stream.legacy) res.write(': keepalive\n\n');
        else this.write(res, 'ping', String(this.sentUpTo));
    });
  }

  /** Waits for everything gathered so far to go out (tests). */
  async settled() {
    while (this.timer || this.pending.length) {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
        this.enqueue(() => this.flush());
      }
      await this.chain;
    }
    await this.chain;
  }

  close() {
    this.off();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private enqueue(work: () => Promise<void>) {
    this.chain = this.chain
      .then(work)
      .catch((error) => console.error('Live update failed:', error));
  }

  private write(res: ServerResponse, event: string, data: string) {
    if (res.destroyed || res.writableEnded) return;
    res.write(`id: ${this.epoch}:${this.sentUpTo}\nevent: ${event}\ndata: ${data}\n\n`);
  }

  private seenBy(userId: Id) {
    let seen = this.seen.get(userId);
    if (!seen) {
      seen = {
        resources: new Set(),
        messages: new Set(),
        conversations: new Set(),
        jobs: new Set(),
        approvals: new Set(),
      };
      this.seen.set(userId, seen);
    }
    return seen;
  }

  /** What was touched after `since`, `null` for nothing, or `resync` when that can't be known. */
  private missedSince(since: string): Touched | null | 'resync' {
    const [epoch, raw] = since.split(':');
    const v = Number(raw);
    if (epoch !== this.epoch || !Number.isInteger(v) || v > this.store.version) return 'resync';
    // Up to date, or ahead of what has gone out (a snapshot taken before the next batch): that
    // batch reaches this stream too.
    if (v >= this.sentUpTo) return null;
    const oldest = this.kept[0]?.v ?? Infinity;
    if (v < oldest - 1) return 'resync';
    return merge(this.kept.filter((k) => k.v > v && k.v <= this.sentUpTo).map((k) => k.touched));
  }

  private async flush() {
    const batch = this.pending.splice(0);
    this.sentUpTo = this.store.version;
    // Worked out once for each person (and starting point), however many tabs they have open.
    const groups = new Map<string, { userId: Id; from: number; open: ServerResponse[] }>();
    for (const [res, stream] of this.streams) {
      if (stream.legacy) res.write(`data: ${this.sentUpTo}\n\n`);
      else {
        const key = `${stream.userId}:${stream.from}`;
        const group = groups.get(key) ?? { userId: stream.userId, from: stream.from, open: [] };
        group.open.push(res);
        groups.set(key, group);
      }
      stream.from = this.sentUpTo;
    }
    for (const { userId, from, open } of groups.values()) {
      const touched = merge(batch.filter((b) => b.v > from).map((b) => b.touched));
      const change = await this.project(userId, touched);
      for (const res of open)
        if (change === 'resync') this.write(res, 'resync', String(this.sentUpTo));
        // Nothing they may see changed: only the version, so they know they are up to date.
        else if (!change) this.write(res, 'v', String(this.sentUpTo));
        else this.write(res, 'change', JSON.stringify(change));
    }
  }

  /** What this person may see of what was touched: a change, nothing, or fetch it all again. */
  private async project(userId: Id, touched: Touched): Promise<Change | null | 'resync'> {
    const store = this.store;
    if (touched.resync || touched.users?.includes(userId)) return 'resync';
    for (const spaceId of touched.spaces ?? [])
      if (await store.isMember(userId, spaceId)) return 'resync';
    // The snapshot's rules, asked one record at a time.
    let spaces: Set<Id> | null = null;
    const inSpace = async (spaceId: Id) => {
      spaces ??= new Set(
        (await store.sql.all('select space_id from members where user_id = ?', userId)).map(
          (r) => r.space_id as Id,
        ),
      );
      return spaces.has(spaceId);
    };
    const canOpenPage = async (id: Id) => {
      const page = await store.resource(id);
      return !!page && (await store.canReadResource(userId, page));
    };
    const canOpenChat = async (id: Id) => {
      const chat = await store.conversation(id);
      return !!chat && (await store.canReadConversation(userId, chat));
    };
    const seen = this.seenBy(userId);
    const change: Change = { v: this.sentUpTo };
    const gone: NonNullable<Change['gone']> = {};
    const take = (kind: keyof Seen, id: Id) => {
      if (!seen[kind].delete(id)) return;
      gone[kind] = [...(gone[kind] ?? []), id];
    };
    for (const id of touched.resources ?? []) {
      const resource = await store.resource(id);
      if (!resource || !(await store.canReadResource(userId, resource))) {
        take('resources', id);
        continue;
      }
      const grants = (
        await store.sql.all('select user_id from grants where resource_id = ?', id)
      ).map((r) => r.user_id as Id);
      (change.resources ??= []).push(grants.length ? { ...resource, grants } : resource);
      seen.resources.add(id);
    }
    const conversationIds = new Set(touched.conversations ?? []);
    for (const id of touched.messages ?? []) {
      const message = await store.message(id);
      const conversation = message && (await store.conversation(message.conversationId));
      if (!conversation || !(await store.canReadConversation(userId, conversation))) {
        take('messages', id);
        continue;
      }
      // A conversation they have not been sent yet comes with it.
      if (!seen.conversations.has(conversation.id)) conversationIds.add(conversation.id);
      (change.messages ??= []).push(message);
      seen.messages.add(id);
    }
    for (const id of conversationIds) {
      const conversation = await store.conversation(id);
      if (!conversation || !(await store.canReadConversation(userId, conversation))) {
        take('conversations', id);
        continue;
      }
      // Newly theirs to see: with what has been said in it so far.
      if (!seen.conversations.has(id)) {
        const said = await store.messages(id);
        const sent = new Set((change.messages ?? []).map((m) => m.id));
        for (const m of said) seen.messages.add(m.id);
        change.messages = [...said.filter((m) => !sent.has(m.id)), ...(change.messages ?? [])];
        if (!change.messages.length) delete change.messages;
      }
      (change.conversations ??= []).push(conversation);
      seen.conversations.add(id);
    }
    // A suggestion and the job that made it change together (a decision updates both).
    const jobIds = new Set(touched.jobs ?? []);
    const approvalIds = new Set(touched.approvals ?? []);
    for (const id of touched.jobs ?? [])
      for (const r of await store.sql.all('select id from approvals where job_id = ?', id))
        approvalIds.add(r.id as Id);
    for (const id of touched.approvals ?? []) {
      const row = await store.sql.get('select job_id from approvals where id = ?', id);
      if (row) jobIds.add(row.job_id as Id);
    }
    const jobs = [];
    // Agents at work are shown to the people of the job's space only.
    let atWork = false;
    for (const id of jobIds) {
      const job = await store.job(id);
      if (job && (await inSpace(job.spaceId))) atWork = true;
      if (
        !job ||
        !(await inSpace(job.spaceId)) ||
        (job.conversationId && !(await canOpenChat(job.conversationId)))
      ) {
        take('jobs', id);
        continue;
      }
      if (job.targetResourceId && !(await canOpenPage(job.targetResourceId)))
        job.targetResourceId = null;
      jobs.push(job);
      seen.jobs.add(id);
    }
    // Oldest first, so the newest ends up first in the list, as in the snapshot.
    if (jobs.length) change.jobs = jobs.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const approvals = [];
    for (const id of approvalIds) {
      const approval = await store.approval(id);
      const from = approval
        ? ((await store.sql.get('select conversation_id from jobs where id = ?', approval.jobId))
            ?.conversation_id as Id | null | undefined)
        : null;
      if (!approval || !(await inSpace(approval.spaceId)) || (from && !(await canOpenChat(from)))) {
        take('approvals', id);
        continue;
      }
      approvals.push(approval);
      seen.approvals.add(id);
    }
    if (approvals.length)
      change.approvals = approvals.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    if (atWork)
      change.activity = await store.activityFor(
        new Set(
          (await store.sql.all('select space_id from members where user_id = ?', userId)).map(
            (r) => r.space_id as Id,
          ),
        ),
        { has: canOpenPage },
        { has: canOpenChat },
      );
    if (touched.reads?.includes(userId))
      change.lastRead = Object.fromEntries(
        (
          await store.sql.all(
            'select conversation_id, last_read_at from reads where user_id = ?',
            userId,
          )
        ).map((r) => [r.conversation_id, r.last_read_at]),
      );
    let partsIn = false;
    for (const spaceId of touched.partsIn ?? []) partsIn ||= await inSpace(spaceId);
    if (this.parts && (touched.parts || partsIn || touched.partsFor?.includes(userId)))
      change.parts = await this.parts(userId);
    if (Object.keys(gone).length) change.gone = gone;
    return Object.keys(change).length > 1 ? change : null;
  }
}

function merge(all: Touched[]): Touched {
  const out: Touched = {};
  for (const t of all) {
    if (t.resync) out.resync = true;
    if (t.parts) out.parts = true;
    for (const kind of [...KINDS, 'spaces', 'users', 'partsFor', 'partsIn', 'reads'] as const)
      if (t[kind]?.length) out[kind] = [...new Set([...(out[kind] ?? []), ...t[kind]!])];
  }
  return out;
}
