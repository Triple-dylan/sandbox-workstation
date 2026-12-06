import { colIndex, colName, evaluate, sheetText, toNumber } from '../../shared/formula.ts';
import { isFileBody } from '../../shared/files.ts';
import { rangeTable, readSheet } from '../../shared/sheet.ts';
import { readOp, writeOp } from '../../shared/sheetOps.ts';
import {
  describeCanvas,
  pieceRefs,
  readCanvasOp,
  type CanvasPiece,
} from '../../shared/canvasOps.ts';
import { exactOnPage } from '../../shared/markdownQuote.ts';
import { isPage } from '../../shared/types.ts';
import { each, keep } from '../async.ts';
import type { ChangeEvent, Store } from '../store.ts';
import type {
  BrowserBody,
  Conversation,
  Goal,
  Id,
  Initiative,
  Job,
  JobKind,
  Message,
  Resource,
  User,
} from '../../shared/types.ts';
import {
  BudgetExceeded,
  TooManyRequests,
  type AgentLimits,
  type AgentRuntime,
  type AgentTask,
  type GoalView,
} from './runtime.ts';
import { AnswerCache, Retriever } from './retrieve.ts';
import { VectorIndex, type Embedder } from './embed.ts';
import { fitToPage, keepOnlyValid, problemsWith, type CheckContext } from './checks.ts';
import type { AgentResult, ToolBox } from './runtime.ts';
import { createOwnRuntime } from './own.ts';
import { ownRuntime } from '../../shared/aiProviders.ts';
import type { OwnAi, Paid } from '../ai/index.ts';

const PROACTIVE_COOLDOWN_MS = 120_000;
const MAINTENANCE_DELAY_MS = 2_500;

/**
 * Turns conversation and workspace events into agent jobs and applies their results
 * through the same access-checked store operations people use.
 */
export class AgentEngine {
  private pending = new Set<Promise<void>>();
  private timers = new Map<Id, ReturnType<typeof setTimeout>>();
  private lastProactive = new Map<Id, number>();
  readonly retriever = new Retriever();
  readonly answers = new AnswerCache<AgentResult>();
  private clock: ReturnType<typeof setInterval>;
  /** Set by stop(): no new work starts, so the database can be closed under what is left. */
  private stopped = false;
  /** How many answers needed a second try; reported for tests and tuning. */
  retries = 0;
  private store: Store;
  readonly runtime: AgentRuntime;
  private options: { maintenanceDelayMs?: number; limits?: AgentLimits; embedder?: Embedder };
  /** Meaning-based search, when an embedder is available. */
  readonly vectors: VectorIndex | null;
  /** The pages each task may search, kept beside the task rather than sent to the model. */
  private searchable = new WeakMap<
    AgentTask,
    { id: string; stamp: string; title: string; kind: string; text: string }[]
  >();
  /** Each canvas's pieces by the names a task's agent read them by ("#3"), kept beside the task. */
  private canvasNames = new WeakMap<AgentTask, Map<Id, Map<string, CanvasPiece>>>();
  /** The tools each task's agent may call, kept beside the task rather than sent to the model. */
  private toolboxes = new WeakMap<AgentTask, ToolBox>();
  /**
   * Tools from the MCP servers added to a workspace, set by the app. Only ones their server says
   * change nothing; null when there are none.
   */
  toolsFor: ((spaceId: Id) => Promise<ToolBox | null>) | null = null;
  /**
   * People's and workspaces' own AI, set by the app: who pays for each agent's calls. Without it,
   * every call is on the site's key, as before.
   */
  ownAi: OwnAi | null = null;
  /** How calls on people's own keys reach their providers; tests pass a stand-in. */
  aiFetch: typeof fetch | undefined = undefined;
  /** The runtime and payer for each task, kept beside the task rather than sent to the model. */
  private paying = new WeakMap<AgentTask, { runtime: AgentRuntime; paid: Paid }>();
  /** When each person last had a model answer, for the per-minute limit. */
  private recentAsks = new Map<Id, number[]>();
  constructor(
    store: Store,
    runtime: AgentRuntime,
    options: { maintenanceDelayMs?: number; limits?: AgentLimits; embedder?: Embedder } = {},
  ) {
    this.vectors = options.embedder ? new VectorIndex(store, options.embedder) : null;
    // Routines are checked twice a minute; the clock never keeps the process alive on its own.
    this.clock = setInterval(() => {
      if (!this.stopped)
        this.track(this.runDueRoutines().catch((error) => console.error('routines', error)));
    }, 30_000);
    this.clock.unref?.();
    this.store = store;
    this.runtime = runtime;
    this.options = options;
    store.onChange((event) => this.onChange(event));
  }

  /**
   * Checks the spend guardrails before a model is called. Over a daily allowance, or asking too fast,
   * the agent says so and answers nothing.
   */
  private async guard(spaceName: string, spaceId: Id, personId: Id | null, paid?: Paid) {
    const own = paid && 'apiKey' in paid ? paid : null;
    // A key's owner may cap what it spends a day; the site's allowances don't apply to it.
    if (own?.dailyTokens && this.ownAi)
      if ((await this.ownAi.keyUsedToday(own.payer.keyId)) >= own.dailyTokens)
        throw new BudgetExceeded(
          `${own.whose} key has reached the daily limit its owner set. It resets at 00:00 UTC.`,
        );
    const limits = this.options.limits;
    // The tests' scripted runtime costs nothing, so it is never metered or checked.
    if (!limits || (!own && this.runtime.id === 'scripted')) return;
    if (personId) {
      const cutoff = Date.now() - 60_000;
      const times = (this.recentAsks.get(personId) ?? []).filter((t) => t > cutoff);
      if (times.length >= limits.requestsPerMinute)
        throw new TooManyRequests(
          `you've asked agents ${times.length} times in the last minute. Try again in a moment.`,
        );
      times.push(Date.now());
      this.recentAsks.set(personId, times);
      if (own) return;
      if ((await this.store.agentUsageToday('person', personId)) >= limits.personTokensPerDay)
        throw new BudgetExceeded("You've used today's agent allowance. It resets at 00:00 UTC.");
    }
    if (own) return;
    if ((await this.store.agentUsageToday('space', spaceId)) >= limits.spaceTokensPerDay)
      throw new BudgetExceeded(
        `${spaceName} has used today's agent allowance. It resets at 00:00 UTC.`,
      );
  }

  /** Resolves once queued agent work has finished (tests, shutdown). */
  async idle() {
    while (this.pending.size || this.timers.size) {
      if (this.pending.size) await Promise.all([...this.pending]);
      else await new Promise((r) => setTimeout(r, 20));
    }
  }
  /** Starts every routine whose time has come. Marked as run first, so a slow answer never repeats. */
  async runDueRoutines(at = new Date()) {
    for (const routine of await this.store.dueRoutines(at)) {
      if (!(await this.store.claimRoutine(routine, at))) continue;
      const agent = await this.store.user(routine.agentId);
      const conversation = await this.store.conversation(routine.conversationId);
      if (!agent || !conversation) continue;
      this.track(
        this.runJob(
          agent,
          conversation,
          'instruction',
          routine.instruction,
          null,
          null,
          routine.spaceId,
        ).catch((error) => console.error('routine failed', error)),
      );
    }
  }
  /**
   * Starts nothing new and waits for the work under way (up to `drainMs`), so closing the database
   * afterwards never pulls it out from under a job.
   */
  async stop(drainMs = 10_000) {
    this.stopped = true;
    clearInterval(this.clock);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    const deadline = Date.now() + drainMs;
    while (this.pending.size && Date.now() < deadline) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...this.pending]),
        new Promise((r) => (timer = setTimeout(r, deadline - Date.now()))),
      ]);
      clearTimeout(timer);
    }
  }

  private track(work: Promise<void>) {
    this.pending.add(work);
    work.finally(() => this.pending.delete(work));
  }

  private onChange(event: ChangeEvent) {
    if (this.stopped) return;
    this.track(this.onEvent(event).catch((error) => console.error('agent event failed', error)));
  }
  private async onEvent(event: ChangeEvent) {
    if (event.type === 'message') {
      const author = await this.store.user(event.message.authorId);
      // An agent seat may ask a workspace's own agent by name (the API checks its allowance first).
      const to = event.message.addressedTo
        ? await this.store.user(event.message.addressedTo)
        : null;
      const seatAsks = author?.role === 'outside' && to?.role === 'project';
      if (author?.kind !== 'human' && !seatAsks) return;
      this.track(
        this.handleMessage(event.message).catch((error) =>
          console.error('agent message handling failed', error),
        ),
      );
      const conversation = await this.store.conversation(event.message.conversationId);
      if (conversation?.spaceId) this.scheduleMaintenance(conversation.spaceId);
    }
    if (event.type === 'decided') this.scheduleMaintenance(event.spaceId);
    if (event.type === 'resource' && (await this.store.user(event.actorId))?.kind === 'human') {
      this.scheduleMaintenance(event.resource.spaceId);
      this.track(
        this.consolidateSource(event.resource, event.actorId).catch((error) =>
          console.error('reading a source failed', error),
        ),
      );
    }
    if (event.type === 'resource')
      this.track(
        this.scheduleWatch(event.resource.id, event.actorId).catch((error) =>
          console.error('watch failed', error),
        ),
      );
  }

  private consolidated = new Set<Id>();
  /**
   * A file or import brought into your private space is raw material. Your agent reads it once and,
   * if it holds something worth keeping, offers a page that organises it, in your private chat.
   */
  private async consolidateSource(resource: Resource, actorId: Id) {
    const space = await this.store.space(resource.spaceId);
    if (space?.kind !== 'personal' || space.ownerId !== actorId) return;
    const raw = !!resource.source || (resource.kind === 'asset' && !isFileBody(resource.body));
    if (!raw || resource.role || this.consolidated.has(resource.id)) return;
    this.consolidated.add(resource.id);
    const agent = await this.store.personalAgent(actorId);
    const chat = await this.store.privateChat(actorId);
    if (!agent || !chat) return;
    this.track(
      this.runJob(
        agent,
        chat,
        'proactive',
        `${resource.title} was just brought into your owner's private space${resource.source ? ` from ${resource.source.name}` : ''}. It is raw material for their context. If it holds something worth keeping, propose one "create-doc" page that organises it: what it is, the facts and decisions in it, and which existing pages it relates to (by exact title). Say in one line what you made. If it is not worth a page, skip.`,
        null,
        null,
        space.id,
        false,
        [resource.id],
      ).catch((error) => console.error('consolidating a source failed', error)),
    );
  }

  /** A watched page changed: its agents check their line once the edits settle. */
  private async scheduleWatch(resourceId: Id, actorId: Id) {
    const watchers = (await this.store.watchersOf(resourceId)).filter((w) => w.agentId !== actorId);
    if (!watchers.length) return;
    const key = `watch:${resourceId}`;
    if (this.stopped) return;
    clearTimeout(this.timers.get(key));
    this.timers.set(
      key,
      setTimeout(
        () => {
          this.timers.delete(key);
          this.track(
            this.checkWatches(resourceId).catch((error) => console.error('watch failed', error)),
          );
        },
        Math.min(this.options.maintenanceDelayMs ?? 4000, 4000),
      ),
    );
  }

  /**
   * Each agent looking after the page checks its line. A line about a cell ("B5 above 5000") is
   * checked exactly and said once when crossed and once when back. Any other instruction is put to
   * the model, at most every ten minutes. A personal agent tells its owner privately.
   */
  private async checkWatches(resourceId: Id) {
    const page = await this.store.resource(resourceId);
    if (!page) return;
    for (const w of await this.store.watchersOf(resourceId)) {
      const agent = await this.store.user(w.agentId);
      if (!agent || agent.retired || !(await this.store.canReadResource(agent.id, page))) continue;
      const where =
        agent.role === 'personal' && agent.ownerId
          ? await this.store.privateChat(agent.ownerId)
          : await this.store.openDiscussion(agent.id, page.id);
      if (!where) continue;
      const line = cellLine(w.rule);
      if (line && page.kind === 'sheet') {
        const rows = readSheet(page.body).rows;
        const shown = evaluate(rows, line.row, line.col);
        const n = toNumber(shown);
        if (n === null) continue;
        const met = line.above
          ? line.orEqual
            ? n >= line.value
            : n > line.value
          : line.orEqual
            ? n <= line.value
            : n < line.value;
        const state = met ? 'met' : 'clear';
        if (state === (w.lastState ?? 'clear')) {
          if (!w.lastState) await this.store.markWatch(agent.id, page.id, state);
          continue;
        }
        await this.store.markWatch(agent.id, page.id, state);
        const ref = `${colName(line.col)}${line.row + 1}`;
        const label = rows[line.row]?.[0]?.trim();
        const name = label && label !== shown ? `${label} (${ref})` : ref;
        const limit = line.value.toLocaleString('en-US');
        await this.store.postMessage(
          agent.id,
          {
            conversationId: where.id,
            text: met
              ? `Heads up on ${page.title}: ${name} is now ${shown}, ${line.above ? 'above' : 'below'} ${limit}.`
              : `${page.title}: ${name} is back to ${shown}, within ${limit}.`,
          },
          { relay: agent.role === 'personal' },
        );
        continue;
      }
      if (!w.rule.trim()) continue;
      const key = `${w.agentId}:${resourceId}`;
      if (Date.now() - (this.watchAsked.get(key) ?? 0) < 600_000) continue;
      this.watchAsked.set(key, Date.now());
      await this.runJob(
        agent,
        where,
        'proactive',
        `${page.title} just changed. You look after it and were told: "${w.rule}". If the page now calls for that, say so in one or two sentences, naming what changed. Otherwise skip.`,
        null,
        null,
        page.spaceId,
        agent.role === 'personal',
      );
    }
  }
  private watchAsked = new Map<string, number>();

  private async handleMessage(message: Message) {
    const conversation = (await this.store.conversation(message.conversationId))!;
    // Your own agent's chat, or a one-to-one chat with a workspace agent: it answers without a tag.
    const agentInPrivate =
      conversation.kind === 'agent-private' || conversation.kind === 'dm'
        ? (await each(conversation.participantIds, (id) => this.store.user(id))).find(
            (u) => u?.kind === 'agent',
          )
        : undefined;
    const addressed = message.addressedTo
      ? await this.store.user(message.addressedTo)
      : agentInPrivate;
    const delegate = message.delegated;
    const request = message.text;
    // An agent seat answers from wherever it runs; Sandbox's own model never speaks for it.
    if (addressed?.kind === 'agent' && (addressed.retired || addressed.role === 'outside')) return;
    if (addressed?.kind === 'agent') {
      const looking = (await this.store.messageContext(message.id))?.spaceId;
      const spaceId =
        addressed.role === 'personal' &&
        looking &&
        (await this.store.isMember(addressed.id, looking))
          ? looking
          : await this.spaceFor(addressed);
      if (!spaceId) return;
      // Asked from the bar to put this to one of the space's agents: it answers here, privately,
      // without your own agent in between and without seeing the rest of this conversation.
      const chosen = (await this.store.messageContext(message.id))?.handTo;
      const colleague =
        chosen && conversation.kind === 'agent-private'
          ? (await this.store.projectAgents(spaceId)).find((a) => a.id === chosen)
          : undefined;
      // Picked a teammate's own agent: that is a request to the teammate, and your agent says so.
      const theirs =
        chosen && conversation.kind === 'agent-private' ? await this.store.user(chosen) : null;
      if (
        theirs?.kind === 'agent' &&
        theirs.role === 'personal' &&
        theirs.ownerId &&
        theirs.ownerId !== message.authorId &&
        addressed.role === 'personal'
      ) {
        const who = (await this.store.user(theirs.ownerId))?.name ?? 'They';
        try {
          await this.store.createAgentRequest(addressed.id, {
            toUserId: theirs.ownerId,
            spaceId,
            // The tag was how you picked them; the request is the rest.
            request:
              request
                .replace(
                  new RegExp(`@${theirs.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*`, 'i'),
                  '',
                )
                .trim() || request,
          });
          await this.store.postMessage(addressed.id, {
            conversationId: conversation.id,
            text: `I've asked ${theirs.name}. ${who} sees it first and decides what to send back; it will show up here.`,
          });
        } catch (error) {
          await this.store.postMessage(addressed.id, {
            conversationId: conversation.id,
            text: `I couldn't ask ${theirs.name}: ${(error as Error).message}`,
          });
        }
        return;
      }
      if (colleague && (await this.store.isMember(message.authorId, spaceId))) {
        await this.runJob(
          colleague,
          conversation,
          'instruction',
          request,
          message,
          null,
          spaceId,
          true,
        );
        return;
      }
      if (delegate) {
        const assignment = await this.store.createAssignment({
          agentId: addressed.id,
          spaceId,
          conversationId: conversation.id,
          instruction: request,
          createdBy: message.authorId,
        });
        await this.runJob(
          addressed,
          conversation,
          'delegation',
          request,
          message,
          assignment.id,
          spaceId,
        );
        return;
      }
      await this.runJob(
        addressed,
        conversation,
        message.addressedTo ? 'instruction' : 'ask',
        request,
        message,
        null,
        spaceId,
      );
      return;
    }
    // Unsolicited contributions: shared conversations only, throttled per conversation.
    if (
      (conversation.kind === 'channel' || conversation.kind === 'discussion') &&
      conversation.spaceId
    ) {
      const agent = await this.store.projectAgent(conversation.spaceId);
      const last = this.lastProactive.get(conversation.id) ?? 0;
      if (!agent || Date.now() - last < PROACTIVE_COOLDOWN_MS) return;
      if (!/\?\s*$/.test(message.text) || message.text.length < 12) return;
      this.lastProactive.set(conversation.id, Date.now());
      await this.runJob(agent, conversation, 'proactive', message.text, message);
    }
  }

  /**
   * A page's content as plain text an agent can read, whatever its kind. A canvas is read as its
   * pieces, by name, from `pieces`: the ones on it that the agent may read. A project page is
   * read as what it is for, then its tasks.
   */
  private async readable(
    r: { id?: Id; kind: string; title: string; body: string },
    pieces?: CanvasPiece[],
    selected: Set<Id> = new Set(),
  ): Promise<string> {
    try {
      if (r.kind === 'canvas' && pieces) return describeCanvas(pieces, selected);
      // A project page: what it is for, then its tasks (the page's own goals).
      if (r.kind === 'project' && r.id) {
        const tasks = await this.goalViews(await this.store.goalsOn(r.id));
        return `${r.body}\n\nTasks:\n${
          tasks.length
            ? tasks
                .map(
                  (t) =>
                    `- [${t.status}] ${t.goal}${[
                      t.owner,
                      t.agent,
                      t.due,
                      t.initiative && `for ${t.initiative}`,
                    ]
                      .filter(Boolean)
                      .map((x) => ` · ${x}`)
                      .join('')}`,
                )
                .join('\n')
            : '(none yet)'
        }`;
      }
      if (r.kind === 'embed') {
        const target = await this.store.resource(JSON.parse(r.body).resourceId);
        return target ? `${target.title}\n${await this.readable(target)}` : r.title;
      }
      if (r.kind === 'arrow' || r.kind === 'plan' || r.kind === 'image') return r.title;
      if (r.kind === 'asset' && isFileBody(r.body)) return r.title;
      if (r.kind === 'sheet') return sheetText(JSON.parse(r.body).rows as string[][]);
      if (r.kind === 'browser') {
        const b = JSON.parse(r.body) as BrowserBody;
        const open = b.tabs[b.active];
        return open
          ? `The team's shared browser. Open tab: ${open.title || open.url} (${open.url})\nOther tabs: ${b.tabs
              .filter((_, i) => i !== b.active)
              .map((t) => t.title || t.url)
              .join('; ')}\n\n${b.text}`
          : "The team's shared browser, with nothing open.";
      }
      if (r.kind === 'deck')
        return (JSON.parse(r.body).slides as { title: string; body: string }[])
          .map((s, i) => `Slide ${i + 1}: ${s.title}\n${s.body}`)
          .join('\n\n');
    } catch {
      return r.title;
    }
    return r.kind === 'pin' || r.kind === 'canvas' ? r.title : r.body;
  }

  /** Goals as an agent reads them: names, not ids. */
  private async goalViews(goals: Goal[], initiatives?: Initiative[]): Promise<GoalView[]> {
    const named = new Map<Id, string>();
    const name = async (userId: Id | null) => {
      if (!userId) return null;
      if (!named.has(userId)) named.set(userId, (await this.store.user(userId))?.name ?? '');
      return named.get(userId) || null;
    };
    const spaces = [...new Set(goals.map((g) => g.spaceId))];
    const all = initiatives ?? (await each(spaces, (id) => this.store.initiatives(id))).flat();
    return each(goals, async (g) => ({
      goal: g.title,
      status: g.status,
      owner: await name(g.ownerId),
      agent: await name(g.agentId),
      due: g.due,
      initiative: all.find((i) => i.id === g.initiativeId)?.title ?? null,
    }));
  }

  private async spaceFor(agent: User) {
    if (agent.role === 'project') return agent.spaceId ?? null;
    return agent.ownerId ? await this.store.personalSpace(agent.ownerId) : null;
  }

  scheduleMaintenance(spaceId: Id) {
    if (this.stopped) return;
    clearTimeout(this.timers.get(spaceId));
    this.timers.set(
      spaceId,
      setTimeout(() => {
        this.timers.delete(spaceId);
        this.track(
          this.maintain(spaceId).catch((error) => console.error('maintenance failed', error)),
        );
      }, this.options.maintenanceDelayMs ?? MAINTENANCE_DELAY_MS),
    );
  }

  /**
   * Routine context upkeep: keep the orientation current, and run active delegations. In a
   * workspace its own agent keeps "About <workspace>"; in a private space the owner's agent keeps
   * "About you" from the pages there and the owner's private chats.
   */
  private async maintain(spaceId: Id) {
    const space = await this.store.space(spaceId);
    if (!space) return;
    if (space.kind === 'personal') {
      const agent = await this.store.personalAgent(space.ownerId);
      if (!agent || !(await this.store.ensureAboutYou(space.ownerId))) return;
      await this.runJob(
        agent,
        null,
        'maintenance',
        'Keep "About you" current from what is in your private space and your private chats',
        null,
        null,
        spaceId,
        false,
        // Your private space is small and all of it is your context: read its pages in full,
        // newest first, rather than the one-line directory a workspace's upkeep works from.
        (await this.store.resourcesIn(spaceId))
          .filter((r) => isPage(r.kind) && !r.archived && !r.role)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .map((r) => r.id),
      );
      return;
    }
    const agent = await this.store.projectAgent(spaceId);
    if (!agent) return;
    await this.runJob(
      agent,
      null,
      'maintenance',
      'Keep the project orientation current',
      null,
      null,
      spaceId,
    );
    for (const assignment of await this.store.activeAssignments(spaceId)) {
      if (/orientation|context|up to date/i.test(assignment.instruction)) continue;
      const conversation = await this.store.conversation(assignment.conversationId);
      const assignee = await this.store.user(assignment.agentId);
      if (!conversation || !assignee) continue;
      await this.store.touchAssignment(assignment.id);
      await this.runJob(
        assignee,
        conversation,
        'delegation',
        assignment.instruction,
        null,
        assignment.id,
      );
    }
  }

  async buildTask(
    agent: User,
    kind: JobKind,
    request: string,
    conversation: Conversation | null,
    spaceId: Id,
    trigger: Message | null,
    relay = false,
    focusOn: Id[] = [],
  ): Promise<AgentTask> {
    const space = (await this.store.space(spaceId))!;
    // Your agent answers from every space you're in, but keeps "About you" from your private space only.
    const spaces =
      agent.role === 'personal' && !(kind === 'maintenance' && space.kind === 'personal')
        ? await this.store.memberSpaces(await this.store.principal(agent.id))
        : [spaceId];
    const everything = await this.store.readableIn(agent.id, spaces);
    // What is on each canvas, as far as this agent may see, and the names it reads them by.
    const piecesOf = (canvasId: Id) =>
      everything.filter((r) => r.parentId === canvasId && !isPage(r.kind));
    const names = new Map<Id, Map<string, CanvasPiece>>();
    const read = (r: Resource, selected?: Set<Id>) => {
      if (r.kind !== 'canvas') return this.readable(r);
      const pieces = piecesOf(r.id);
      names.set(r.id, pieceRefs(pieces));
      return this.readable(r, pieces, selected);
    };
    const resources = everything.filter(
      (r) =>
        ['doc', 'sheet', 'deck', 'canvas', 'asset', 'note', 'sticky', 'pin'].includes(r.kind) &&
        // Archived pages are out of the working context until someone brings them back.
        !r.archived &&
        r.role !== 'orientation',
    );
    const orientation = (await this.store.resourcesIn(spaceId)).find(
      (r) => r.role === 'orientation',
    );
    const pages = await each(resources, async (r) => ({
      id: r.id,
      stamp: r.updatedAt,
      title: r.title,
      kind: r.kind,
      text: await read(r),
    }));
    const shared =
      kind === 'maintenance' || (kind === 'delegation' && !conversation)
        ? (await this.store.snapshot(agent.id, [], { id: '', label: '' })).conversations.filter(
            (c) =>
              c.spaceId === spaceId &&
              (c.kind === 'channel' ||
                c.kind === 'discussion' ||
                // In a private space, what you told your agent is part of the raw material.
                (space.kind === 'personal' && c.kind === 'agent-private')),
          )
        : conversation && !relay
          ? [
              conversation,
              // Its owner's agent also hears the conversations in view, with its owner's access.
              ...(agent.role === 'personal' && trigger
                ? await keep(
                    (
                      await this.store.conversationsIn(
                        (await this.store.messageContext(trigger.id))?.conversationIds ?? [],
                      )
                    ).filter((c) => c.id !== conversation.id),
                    (c) => this.store.canReadConversation(agent.id, c),
                  )
                : []),
            ]
          : [];
    const said: Message[] = [];
    for (const c of shared) said.push(...(await this.store.messages(c.id, 40)));
    const recent = await each(
      (
        await keep(
          said,
          async (m) =>
            kind !== 'maintenance' ||
            (await this.store.user(m.authorId))?.kind === 'human' ||
            // What your agent answered you is part of your context too.
            (space.kind === 'personal' && m.authorId === agent.id),
        )
      )
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .slice(-30),
      async (m) => ({
        author: (await this.store.user(m.authorId))?.name ?? 'Someone',
        // Marked decided by someone in a channel: agents treat it as settled.
        text: m.resolved && !m.anchor ? `[decided] ${m.text}` : m.text,
        at: m.createdAt,
        where: shared.find((c) => c.id === m.conversationId)?.title || 'private',
      }),
    );
    const anchorResource = trigger?.anchor
      ? await this.store.resource(trigger.anchor.resourceId)
      : null;
    const looking = trigger ? await this.store.messageContext(trigger.id) : null;
    const focusIds = [
      ...(anchorResource ? [anchorResource.id] : []),
      ...(conversation?.kind === 'discussion' && conversation.resourceId
        ? [conversation.resourceId]
        : []),
      ...(looking?.resourceIds ?? []),
      ...focusOn,
    ];
    const inFocus = await keep(await this.store.resourcesById([...new Set(focusIds)]), (r) =>
      this.store.canReadResource(agent.id, r),
    );
    // Pieces chosen on a canvas are read as part of their canvas, marked as selected, so the
    // agent sees them in place and by the names it can change them by.
    const chosenPieces = new Set(
      inFocus.filter((r) => !isPage(r.kind) && r.parentId).map((r) => r.id),
    );
    const boards = await keep(
      await this.store.resourcesById([
        ...new Set(inFocus.filter((r) => chosenPieces.has(r.id)).map((r) => r.parentId!)),
      ]),
      async (r) => r.kind === 'canvas' && (await this.store.canReadResource(agent.id, r)),
    );
    const initiatives = await this.store.initiatives(spaceId);
    const seenGoals = await this.store.goalsFor(agent.id, spaceId);
    const focus = await each(
      [...boards, ...inFocus.filter((r) => !boards.some((b) => b.id === r.id))]
        .filter(
          (r) => !chosenPieces.has(r.id) && !['image', 'folder', 'arrow', 'plan'].includes(r.kind),
        )
        .slice(0, 8),
      async (r) => {
        const goals = r.kind === 'project' ? [] : await this.store.goalsOn(r.id);
        return {
          title: r.title,
          kind: r.kind,
          // The page in question is read whole, so the agent can restructure or rewrite all of it.
          body: (await read(r, chosenPieces)).slice(0, r.id === focusIds[0] ? 40_000 : 6000),
          ...(goals.length
            ? {
                goals: await this.goalViews(goals, r.spaceId === spaceId ? initiatives : undefined),
              }
            : {}),
        };
      },
    );
    // Your agent brings what it keeps about you into your private chats in every workspace.
    const aboutYou =
      agent.role === 'personal' && agent.ownerId && space.kind !== 'personal'
        ? await this.store.ensureAboutYou(agent.ownerId)
        : null;
    const colleagueSpace = looking?.spaceId ?? spaceId;
    const inColleagueSpace = await this.store.isMember(agent.id, colleagueSpace);
    const colleagues = (await this.store.projectAgents(colleagueSpace))
      .filter((a) => a.id !== agent.id && inColleagueSpace)
      .map((a) => ({ name: a.name, purpose: a.purpose ?? '' }))
      .concat(
        agent.role === 'personal'
          ? await each(await this.teammateAgents(agent, colleagueSpace), async (a) => {
              const who = (await this.store.user(a.ownerId!))?.name ?? 'Their owner';
              return {
                name: a.name,
                purpose: `${who}'s own agent. Asking it sends ${who} a request; ${who} decides what it shares, so the answer comes later.`,
              };
            })
          : [],
      );
    const task: AgentTask = {
      kind,
      agent: {
        name: agent.name,
        role: agent.role === 'personal' ? 'personal' : 'project',
        front:
          agent.role === 'project' && (await this.store.projectAgent(spaceId))?.id === agent.id,
        purpose: agent.purpose ?? '',
        approvals: agent.approvals ?? 'ask',
        instructions: agent.instructions ?? '',
        skills: (await this.store.skillsOf(agent.id)).map((s) => ({
          name: s.name,
          when: s.description,
          steps: s.body,
        })),
      },
      spaceName: space.name,
      requester: trigger ? ((await this.store.user(trigger.authorId))?.name ?? null) : null,
      request,
      conversation: relay
        ? { kind: 'handoff', title: '' }
        : { kind: conversation?.kind ?? 'none', title: conversation?.title ?? '' },
      anchor:
        anchorResource && trigger?.anchor
          ? {
              title: anchorResource.title,
              quote: trigger.anchor.quote,
              // Selected words on a document, as they are written in its Markdown.
              ...(anchorResource.kind === 'doc' &&
              (await this.store.canReadResource(agent.id, anchorResource))
                ? (() => {
                    const exact = exactOnPage(anchorResource.body, trigger.anchor!.quote);
                    return exact && exact !== trigger.anchor!.quote ? { onPage: exact } : {};
                  })()
                : {}),
              // Cells chosen on a sheet go as a table read fresh from the sheet, not as the quote.
              ...(anchorResource.kind === 'sheet' &&
              trigger.anchor.range &&
              (await this.store.canReadResource(agent.id, anchorResource))
                ? rangeTable(readSheet(anchorResource.body).rows, trigger.anchor.range)
                : {}),
            }
          : null,
      context: {
        orientation:
          orientation && (await this.store.canReadResource(agent.id, orientation))
            ? orientation.body
            : null,
        aboutYou:
          aboutYou && !relay && (await this.store.canReadResource(agent.id, aboutYou))
            ? aboutYou.body.slice(0, 8000)
            : null,
        resources: await each(resources, async (r) => ({
          title: r.title,
          kind: r.kind,
          excerpt: (await read(r)).replace(/\s+/g, ' ').slice(0, 140),
        })),
        passages:
          kind === 'maintenance'
            ? []
            : this.retriever.search(`${request} ${trigger?.anchor?.quote ?? ''}`, pages),
        recent,
        plan: await each(await this.store.planOf(spaceId), async (g) => ({
          step: g.title,
          owner: g.ownerId ? ((await this.store.user(g.ownerId))?.name ?? null) : null,
          agent: g.agentId ? ((await this.store.user(g.agentId))?.name ?? null) : null,
          due: g.due,
          done: g.done,
        })),
        initiatives: await each(initiatives, async (i) => {
          const serving = seenGoals.filter((g) => g.initiativeId === i.id);
          return {
            name: i.title,
            detail: i.detail,
            owner: i.ownerId ? ((await this.store.user(i.ownerId))?.name ?? null) : null,
            due: i.due,
            status: i.status,
            goals: `${serving.filter((g) => g.done).length}/${serving.length}`,
          };
        }),
        members: await this.store.membersOf(spaceId),
        pinned: await each(
          resources.filter((r) => r.pinned && r.spaceId === spaceId).slice(0, 6),
          async (r) => ({
            title: r.title,
            kind: r.kind,
            body: (await read(r)).slice(0, 4000),
          }),
        ),
        focus,
        colleagues,
        pendingProposal: await (async () => {
          const waiting = await this.waitingApproval(agent, conversation);
          return waiting
            ? {
                kind: waiting.proposal.kind,
                title: waiting.proposal.title,
                body: waiting.proposal.body,
              }
            : null;
        })(),
      },
    };
    this.searchable.set(task, pages);
    this.canvasNames.set(task, names);
    return task;
  }

  private async runJob(
    agent: User,
    conversation: Conversation | null,
    kind: JobKind,
    request: string,
    trigger: Message | null,
    _assignmentId: Id | null = null,
    explicitSpaceId?: Id,
    relay: boolean | { askedBy: Id } = false,
    focusOn: Id[] = [],
  ) {
    if (agent.role === 'outside') return;
    const spaceId = explicitSpaceId ?? (await this.spaceFor(agent));
    if (!spaceId) return;
    if (conversation && !relay && !(await this.store.canReadConversation(agent.id, conversation)))
      return;
    const job = await this.store.createJob({
      agentId: agent.id,
      spaceId,
      conversationId: conversation?.id ?? null,
      kind,
      request,
      targetResourceId:
        trigger?.anchor?.resourceId ??
        focusOn[0] ??
        (conversation?.kind === 'discussion' ? conversation.resourceId : null) ??
        // What the person was looking at when they asked: the page the agent is working on.
        (
          await keep(
            (
              await this.store.resourcesById(
                trigger ? ((await this.store.messageContext(trigger.id))?.resourceIds ?? []) : [],
              )
            ).filter((r) => r.spaceId === spaceId),
            (r) => this.store.canReadResource(agent.id, r),
          )
        )[0]?.id ??
        (kind === 'maintenance'
          ? ((await this.store.resourcesIn(spaceId)).find((r) => r.role === 'orientation')?.id ??
            null)
          : null),
      runtime: this.runtime.id,
    });
    await this.store.setJob(job.id, 'running');
    const task = await this.buildTask(
      agent,
      kind,
      request,
      conversation,
      spaceId,
      trigger,
      !!relay,
      focusOn,
    );
    // Live services added to this workspace, for answers to people (not upkeep or check-ins).
    if (this.toolsFor && (kind === 'ask' || kind === 'instruction' || kind === 'delegation')) {
      const tools = await this.toolsFor(spaceId).catch(() => null);
      if (tools?.tools.length) {
        this.toolboxes.set(task, tools);
        task.context.services = [...new Set(tools.tools.map((t) => t.server))];
      }
    }
    // Meaning-based search alongside keywords. Pages without vectors yet are embedded in the
    // background and still found by keyword this time; any embedding failure leaves keywords alone.
    const pages = this.searchable.get(task);
    if (this.vectors && pages && kind !== 'maintenance') {
      this.track(
        this.vectors.refresh(pages).catch((error) => console.error('embedding failed', error)),
      );
      try {
        task.context.passages = await this.vectors.search(
          `${request} ${trigger?.anchor?.quote ?? ''}`,
          pages,
          task.context.passages,
        );
      } catch (error) {
        console.error('meaning search failed', error);
      }
    }
    let result;
    let runtime = this.runtime;
    try {
      // Whoever owns this agent pays for it: its owner's AI, its workspace's, or the site's.
      const paid: Paid = this.ownAi
        ? await this.ownAi.payerFor(agent, spaceId)
        : { payer: { kind: 'site' } };
      if ('none' in paid) throw new Error(paid.none);
      if ('apiKey' in paid)
        runtime = createOwnRuntime({
          id: ownRuntime(paid.payer),
          provider: paid.payer.provider,
          model: paid.payer.model,
          apiKey: paid.apiKey,
          whose: paid.whose,
          fetch: this.aiFetch,
        });
      this.paying.set(task, { runtime, paid });
      // The same request about unchanged pages was answered a moment ago: reuse it.
      const cacheable = kind === 'ask' || kind === 'instruction';
      // Something marked decided since makes it a new question; ordinary chatter does not.
      const { recent, ...settled } = task.context;
      const key = AnswerCache.key([
        runtime.id,
        agent.id,
        kind,
        task.request,
        task.anchor,
        settled,
        recent.filter((m) => m.text.startsWith('[decided]')).map((m) => m.at),
      ]);
      const remembered = cacheable ? this.answers.get(key) : undefined;
      // A seat that asked is metered like a person, so its own allowance can be checked.
      const asker = trigger ? await this.store.user(trigger.authorId) : null;
      const requester =
        asker && (asker.kind === 'human' || asker.role === 'outside') ? asker.id : null;
      if (!remembered) await this.guard(task.spaceName, spaceId, requester, paid);
      result = remembered ?? (await runtime.run(task, this.toolboxes.get(task)));
      if (!remembered) {
        await this.spent(task, agent.id, spaceId, requester, result);
        result = await this.checked(result, task, agent, conversation, trigger, spaceId, requester);
      }
      // An answer from a live service is never reused: the service may have changed since.
      if (
        cacheable &&
        !remembered &&
        !result.proposal &&
        !result.handoff &&
        !result.used?.length &&
        result.reply
      )
        this.answers.set(key, result);
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Unknown error';
      await this.store.setJob(job.id, 'failed', { error: reason });
      // A source you brought in counts as asked: say it could not be read rather than go quiet.
      if (conversation && kind !== 'maintenance' && (kind !== 'proactive' || focusOn.length))
        await this.reply(
          agent,
          conversation,
          trigger,
          `I couldn't finish that: ${reason}`,
          job,
          runtime.id,
          undefined,
          [],
          relay,
        );
      return;
    }
    // Someone stopped it while it was thinking: say nothing, change nothing.
    if ((await this.store.job(job.id))?.status === 'failed') return;
    if (result.orientation)
      await this.store.agentWriteOrientation(agent.id, spaceId, result.orientation);
    if (result.skip || (!result.reply && !result.proposal)) {
      await this.store.setJob(job.id, 'done');
      return;
    }
    let approvalId: Id | undefined;
    // A follow-up that revises a waiting draft replaces it, rather than leaving two to choose from.
    const waiting = result.proposal ? await this.waitingApproval(agent, conversation) : null;
    if (result.proposal) {
      const looking = trigger ? await this.store.messageContext(trigger.id) : null;
      const anchored = await this.pageInQuestion(conversation, trigger);
      // An edit targets the page in question; a new page lands on the canvas being looked at.
      const canvas = (await this.store.resourcesById(looking?.resourceIds ?? [])).find(
        (r) => r.kind === 'canvas',
      );
      const target =
        result.proposal.kind === 'edit-doc'
          ? anchored
          : result.proposal.kind === 'edit-cells' || result.proposal.kind === 'sheet-ops'
            ? this.sheetNamed(await this.readableSheets(agent), result.proposal.title, anchored)
            : result.proposal.kind === 'edit-canvas'
              ? ((await this.canvasNamed(task, result.proposal.title, trigger))?.id ?? null)
              : result.proposal.kind === 'create-doc'
                ? canvas?.id
                : result.proposal.kind === 'add-goal'
                  ? await this.goalPage(agent, spaceId, result.proposal.body, anchored)
                  : null;
      const goalId =
        result.proposal.kind === 'set-goal'
          ? await this.goalNamed(agent, spaceId, result.proposal.title, anchored)
          : null;
      if (result.proposal.kind === 'set-goal')
        result.proposal = { ...result.proposal, body: result.proposal.body.trim().toLowerCase() };
      const needsTarget =
        result.proposal.kind === 'add-goal' ||
        result.proposal.kind === 'edit-doc' ||
        result.proposal.kind === 'edit-cells' ||
        result.proposal.kind === 'sheet-ops' ||
        result.proposal.kind === 'edit-canvas';
      // A canvas change is stored with its pieces named by id, so it reads the same when decided.
      let usable = true;
      if (result.proposal.kind === 'edit-canvas' && target) {
        const named = (await this.canvasNamed(task, result.proposal.title, trigger))!;
        const op = readCanvasOp(result.proposal.body, named.names);
        if (typeof op === 'string') usable = false;
        else result.proposal = { ...result.proposal, title: named.title, body: JSON.stringify(op) };
      }
      // An operation is stored with its cells named, so it reads the same when decided later.
      if (result.proposal.kind === 'sheet-ops' && target) {
        const chosen = await this.chosenCells(agent, trigger);
        const op = readOp(
          result.proposal.body,
          chosen &&
            (await this.store.resource(target))?.title.toLowerCase() === chosen.title.toLowerCase()
            ? chosen.range
            : null,
        );
        if (typeof op !== 'string') result.proposal = { ...result.proposal, body: writeOp(op) };
      }
      if (usable && (!needsTarget || target) && (result.proposal.kind !== 'set-goal' || goalId)) {
        approvalId = (
          await this.store.createApproval(job, {
            ...result.proposal,
            ...(target ? { resourceId: target } : {}),
            ...(goalId ? { goalId } : {}),
          })
        ).id;
        if (waiting && waiting.proposal.kind === result.proposal.kind)
          await this.store.replaceApproval(waiting.id);
        // "Small fixes without asking": a few cells or a short line are changed at once, with Undo.
        const requester =
          trigger && (await this.store.user(trigger.authorId))?.kind === 'human'
            ? trigger.authorId
            : null;
        if (agent.approvals === 'small' && requester && isSmall(result.proposal))
          try {
            await this.store.decideApproval(requester, approvalId, 'approved');
          } catch (error) {
            console.error('small fix not applied', error);
          }
      }
    }
    const titles = new Map(
      (await this.store.readableIn(agent.id, await this.store.memberSpaces(agent.id))).map(
        (r) => [r.title.toLowerCase(), r.id] as const,
      ),
    );
    const sourceIds = (result.sources ?? [])
      .map((title) => titles.get(title.toLowerCase()))
      .filter((id): id is Id => !!id);
    if (conversation && (result.reply || result.proposal))
      await this.reply(
        agent,
        conversation,
        trigger,
        result.reply || 'I drafted a proposal for review.',
        job,
        result.runtime ?? runtime.id,
        approvalId,
        sourceIds,
        relay,
        {
          replies: (result.replies ?? [])
            .map((r) => String(r).trim().slice(0, 60))
            .filter(Boolean)
            .slice(0, 3),
          read: await this.readList(task, conversation, trigger),
          used: result.used,
        },
      );
    // Passing part of the job to a colleague: it answers in the same conversation, visibly as itself.
    if (result.handoff && conversation && trigger && !relay) {
      const looking = await this.store.messageContext(trigger.id);
      const where = looking?.spaceId ?? spaceId;
      const name = result.handoff.to.toLowerCase();
      const colleague = (await this.store.projectAgents(where)).find(
        (a) => a.name.toLowerCase() === name && a.id !== agent.id,
      );
      // A teammate's own agent is reached through the teammate: it becomes a request to them.
      const teammate =
        agent.role === 'personal'
          ? (await this.teammateAgents(agent, where)).find((a) => a.name.toLowerCase() === name)
          : undefined;
      if (teammate?.ownerId)
        await this.store.createAgentRequest(agent.id, {
          toUserId: teammate.ownerId,
          spaceId: where,
          request: result.handoff.request,
        });
      else if (colleague && (await this.store.isMember(trigger.authorId, colleague.spaceId ?? '')))
        await this.runJob(
          colleague,
          conversation,
          'instruction',
          result.handoff.request,
          trigger,
          null,
          colleague.spaceId,
          { askedBy: agent.id },
        );
    }
    await this.store.setJob(
      job.id,
      approvalId && (await this.store.approval(approvalId))?.status === 'pending'
        ? 'awaiting_approval'
        : 'done',
    );
  }

  /** The sheet a proposed change names, by title, among those the agent can read; the one in question first. */
  /** The cells the person chose on a sheet, when the request was anchored to them. */
  private async chosenCells(agent: User, trigger: Message | null) {
    const anchor = trigger?.anchor;
    const sheet = anchor?.range ? await this.store.resource(anchor.resourceId) : null;
    if (!anchor?.range || !sheet || sheet.kind !== 'sheet') return null;
    if (!(await this.store.canReadResource(agent.id, sheet))) return null;
    return { title: sheet.title, range: anchor.range };
  }

  /** The sheets this agent can read in every space it is in. */
  private async readableSheets(agent: User) {
    return (await this.store.readableIn(agent.id, await this.store.memberSpaces(agent.id))).filter(
      (r) => r.kind === 'sheet' && !r.archived,
    );
  }
  /** The page a suggested goal is for: the one it names, or else the page in question. */
  private async goalPage(agent: User, spaceId: Id, title: string, inQuestion: Id | null) {
    const pages = (await this.store.readableIn(agent.id, [spaceId])).filter(
      (r) => isPage(r.kind) && !r.archived,
    );
    const wanted = title.trim().toLowerCase();
    if (!wanted) return pages.find((r) => r.id === inQuestion)?.id ?? null;
    const named = pages.filter((r) => r.title.toLowerCase() === wanted);
    return (named.find((r) => r.id === inQuestion) ?? named[0])?.id ?? null;
  }
  /** A goal the agent may see, by its exact text; one on the page in question first. */
  private async goalNamed(agent: User, spaceId: Id, title: string, inQuestion: Id | null) {
    const wanted = title.trim().toLowerCase();
    const named = (await this.store.goalsFor(agent.id, spaceId)).filter(
      (g) => g.title.toLowerCase() === wanted,
    );
    return (named.find((g) => g.resourceId === inQuestion) ?? named[0])?.id ?? null;
  }
  private sheetNamed(sheets: Resource[], title: string, inQuestion: Id | null): Id | null {
    const named = sheets.filter((r) => r.title.toLowerCase() === title.trim().toLowerCase());
    return (named.find((r) => r.id === inQuestion) ?? named[0])?.id ?? null;
  }

  /**
   * The canvas an "edit-canvas" names, among those the task read, with its pieces by name. The one
   * in question (being looked at, or holding the selected pieces) wins a tie, and stands in when
   * the title given matches none.
   */
  private async canvasNamed(task: AgentTask, title: string, trigger: Message | null) {
    const names = this.canvasNames.get(task) ?? new Map<Id, Map<string, CanvasPiece>>();
    const canvases = await this.store.resourcesById([...names.keys()]);
    const looking = [
      ...(trigger?.anchor ? [trigger.anchor.resourceId] : []),
      ...((trigger ? await this.store.messageContext(trigger.id) : null)?.resourceIds ?? []),
    ];
    const here = (await this.store.resourcesById(looking))
      .map((r) => (r.kind === 'canvas' ? r.id : r.parentId))
      .find((id) => !!id && names.has(id));
    const named = canvases.filter((r) => r.title.toLowerCase() === title.trim().toLowerCase());
    const canvas =
      named.find((r) => r.id === here) ?? named[0] ?? canvases.find((r) => r.id === here);
    return canvas ? { id: canvas.id, title: canvas.title, names: names.get(canvas.id)! } : null;
  }

  /** The change this agent suggested in this conversation that is still waiting for a person. */
  private async waitingApproval(agent: User, conversation: Conversation | null) {
    if (!conversation) return null;
    const mine = (await this.store.messages(conversation.id, 20))
      .filter((m) => m.authorId === agent.id && m.approvalId)
      .at(-1);
    const approval = mine?.approvalId ? await this.store.approval(mine.approvalId) : null;
    return approval?.status === 'pending' ? approval : null;
  }

  /** What an answer read, in words a person recognises: pages, conversations, pinned pages. */
  private async readList(
    task: AgentTask,
    conversation: Conversation | null,
    trigger: Message | null,
  ) {
    const looking = trigger ? await this.store.messageContext(trigger.id) : null;
    const chats = (await this.store.conversationsIn(looking?.conversationIds ?? []))
      .filter((c) => c.id !== conversation?.id)
      .map((c) => (c.kind === 'channel' ? `#${c.title}` : c.title || 'a conversation'));
    return [
      ...new Set([
        ...(task.anchor ? [task.anchor.title] : []),
        ...task.context.focus.map((f) => f.title),
        ...chats,
        ...task.context.pinned.map((p) => `${p.title} (pinned)`),
        ...(task.context.aboutYou ? ['About you'] : []),
      ]),
    ].slice(0, 8);
  }

  /** Teammates' own agents in a workspace: reachable from your agent, through the teammate. */
  private async teammateAgents(agent: User, spaceId: Id): Promise<User[]> {
    const owner = await this.store.principal(agent.id);
    const agents: User[] = [];
    for (const u of await this.store.people(spaceId)) {
      const theirs = u.id === owner ? null : await this.store.personalAgent(u.id);
      if (theirs) agents.push(theirs);
    }
    return agents;
  }

  /** The page a request is about: the anchored text's page, the discussed page, or the one in view. */
  private async pageInQuestion(
    conversation: Conversation | null,
    trigger: Message | null,
  ): Promise<Id | null> {
    return (
      trigger?.anchor?.resourceId ??
      (conversation?.kind === 'discussion' ? conversation.resourceId : null) ??
      (trigger ? (await this.store.messageContext(trigger.id))?.resourceIds[0] : null) ??
      null
    );
  }

  /**
   * Checks an answer against what the agent was actually given. If something is fixable, the model
   * gets one retry with the problems spelled out; whatever is still wrong is left out and said so.
   */
  private async checked(
    first: AgentResult,
    task: AgentTask,
    agent: User,
    conversation: Conversation | null,
    trigger: Message | null,
    spaceId: Id,
    requester: Id | null,
  ): Promise<AgentResult> {
    const runtime = this.paying.get(task)?.runtime ?? this.runtime;
    if (runtime.id === 'scripted') return first;
    const targetId = await this.pageInQuestion(conversation, trigger);
    const target = targetId ? await this.store.resource(targetId) : null;
    const readable = await this.store.readableIn(agent.id, await this.store.memberSpaces(agent.id));
    const sheets = readable.filter((r) => r.kind === 'sheet' && !r.archived);
    const ctx: CheckContext = {
      kind: task.kind,
      titles: new Set(readable.map((r) => r.title.toLowerCase())),
      editTarget:
        target && (await this.store.canReadResource(agent.id, target))
          ? { title: target.title, body: target.body }
          : null,
      sheets: new Set(sheets.map((r) => r.title.toLowerCase())),
      colleagues: task.context.colleagues.map((c) => c.name),
      sheetRows: (title) => {
        const id = this.sheetNamed(sheets, title, targetId);
        return id ? readSheet(sheets.find((r) => r.id === id)?.body).rows : null;
      },
      chosen: await this.chosenCells(agent, trigger),
      goals: new Set(
        (await this.store.goalsFor(agent.id, spaceId)).map((g) => g.title.toLowerCase()),
      ),
    };
    const named = new Map<string, Awaited<ReturnType<AgentEngine['canvasNamed']>>>();
    for (const p of [first.proposal])
      if (p?.kind === 'edit-canvas')
        named.set(p.title, await this.canvasNamed(task, p.title, trigger));
    ctx.canvas = (title) => named.get(title) ?? null;
    first = fitToPage(first, ctx);
    const problems = problemsWith(first, ctx);
    if (!problems.length) return first;
    let answer = first;
    try {
      answer = await runtime.run(
        { ...task, feedback: problems.map((p) => `- ${p}`).join('\n') },
        this.toolboxes.get(task),
      );
      if (answer.proposal?.kind === 'edit-canvas' && !named.has(answer.proposal.title))
        named.set(
          answer.proposal.title,
          await this.canvasNamed(task, answer.proposal.title, trigger),
        );
      answer = fitToPage(answer, ctx);
      await this.spent(task, agent.id, spaceId, requester, answer);
      this.retries++;
      // A retry that came back worse (unreadable) keeps the first answer's usable parts.
      if (answer.malformed && !first.malformed) answer = first;
    } catch (error) {
      console.error('agent retry failed', error);
    }
    return keepOnlyValid(answer, ctx);
  }

  /**
   * Records what one answer used against whoever paid. Only calls on the site's key count toward
   * the site's allowances; a person's or workspace's own key is recorded as theirs.
   */
  private async spent(
    task: AgentTask,
    agentId: Id,
    spaceId: Id,
    askerId: Id | null,
    result: AgentResult & { dollars?: number },
  ) {
    const tokens = result.tokens ?? 0;
    const paying = this.paying.get(task);
    const own = paying && 'apiKey' in paying.paid ? paying.paid : null;
    if (!own && tokens) await this.store.addAgentUsage(spaceId, askerId, tokens);
    if (!this.ownAi || (!tokens && !own) || (this.runtime.id === 'scripted' && !own)) return;
    await this.ownAi.record(own ? own.payer : { kind: 'site' }, {
      agentId,
      spaceId,
      askerId,
      provider: own ? own.payer.provider : result.runtime === 'nous' ? 'nous' : this.runtime.id,
      model: own ? own.payer.model : (this.runtime.model ?? this.runtime.id),
      tokens,
      dollars: result.dollars,
    });
  }

  private async reply(
    agent: User,
    conversation: Conversation,
    trigger: Message | null,
    text: string,
    job: Job,
    runtime: string,
    approvalId?: Id,
    sourceIds: Id[] = [],
    relay: boolean | { askedBy: Id } = false,
    more: { replies?: string[]; read?: string[]; used?: string[] } = {},
  ) {
    await this.store.postMessage(
      agent.id,
      {
        conversationId: conversation.id,
        text,
        replyTo:
          trigger && conversation.kind !== 'agent-private' && conversation.kind !== 'dm'
            ? (trigger.replyTo ?? trigger.id)
            : null,
      },
      {
        jobId: job.id,
        approvalId,
        runtime,
        sourceIds,
        relay: !!relay,
        replies: more.replies,
        read: more.read,
        used: more.used,
        ...(typeof relay === 'object'
          ? { asked: { agentId: relay.askedBy, request: job.request } }
          : {}),
      },
    );
  }
}

/** A change small and undoable enough to make without asking first. */
function isSmall(p: { kind: string; title: string; body: string }) {
  if (p.kind === 'edit-cells') return p.body.trim().split('\n').length <= 3;
  if (p.kind === 'edit-doc') return p.title.length <= 240 && p.body.length <= 240;
  return false;
}

/** A watch line about one cell: "B5 above 5000", "total in B5 goes over $5,000", "C3 < 0". */
export function cellLine(rule: string) {
  const m =
    /\b([A-Za-z]{1,2})(\d{1,3})\b[^<>\d]*?(>=|<=|>|<|at least|at most|above|over|more than|exceeds|below|under|less than)\s*\$?\s*(-?[\d,]+(?:\.\d+)?)/i.exec(
      rule,
    );
  if (!m) return null;
  const op = m[3].toLowerCase();
  return {
    row: Number(m[2]) - 1,
    col: colIndex(m[1]),
    above: ['>=', '>', 'at least', 'above', 'over', 'more than', 'exceeds'].includes(op),
    orEqual: ['>=', '<=', 'at least', 'at most'].includes(op),
    value: Number(m[4].replace(/,/g, '')),
  };
}
