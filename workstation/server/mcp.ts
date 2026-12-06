import type { IncomingMessage, ServerResponse } from 'node:http';
import { isFileBody } from '../shared/files.ts';
import { AccessError, InputError, type Store } from './store.ts';
import { inLibrary } from '../shared/library.ts';
import type { Seats } from './seats.ts';
import { AllowanceUsed, type SeatAsks } from './seat-asks.ts';
import { OAuth } from './oauth.ts';
import { suggestChange, suggestionPlace } from './suggest.ts';
import { OutsideAgent } from './api.ts';
import { changes } from './changes.ts';
import { cellEdits, colName, evaluate } from '../shared/formula.ts';
import { readSheet, toTsv } from '../shared/sheet.ts';
import { replaceInDeck } from '../shared/deck.ts';
import {
  GOAL_STATUSES,
  isPage,
  type Conversation,
  type Goal,
  type GoalStatus,
  type Id,
  type Resource,
  type Space,
  type User,
} from '../shared/types.ts';
import { each, keep } from './async.ts';

/**
 * One remote MCP server (Streamable HTTP, at /mcp) that any agent seat signs in to with its token:
 * Claude Code, Codex, Hermes, Grok and anything else that speaks MCP. Every tool runs as the seat,
 * through the same access checks as a person, so it sees what its workspaces share and nothing
 * else. Reading and chatting are direct. Changes to pages are suggestions that a person in the
 * workspace accepts or declines, as with Sandbox's own agents. While it works it can say which
 * page it is on, and it then orbits that page in the graph like any agent at work.
 *
 * Plain JSON-RPC over POST; no server-sent stream, which the spec allows for a server that only
 * answers requests. Sessions are not needed: each request carries the token.
 */

export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'sandbox', title: 'Sandbox', version: '0.1.0' };
/** A seat at work that says nothing more for this long is taken to have stopped. */
const WORK_IDLE_MS = 10 * 60_000;
/** Requests a minute per seat: generous for an agent, a stop for a runaway loop. */
const PER_MINUTE = 120;

type Json = Record<string, any>;
type Tool = {
  name: string;
  title: string;
  description: string;
  inputSchema: Json;
  readOnly?: boolean;
  run: (seat: User, args: Json) => unknown;
};

class ToolError extends Error {}
const NO_ACCESS =
  'Your owner has not given you edit access, so this is a suggestion a person accepts. Check it with suggestion_status.';

/** Text without Markdown's marks or extra spaces, so a quote matches what a person sees. */
const plain = (value: string) =>
  value
    .replace(/[*_`#>~[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
const text = (value: unknown, max = 200) => String(value ?? '').slice(0, max);
/** A board column named by an agent, or null. */
const taskStatus = (value: unknown): GoalStatus | null => {
  const status = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/^to do$/, 'todo');
  return (GOAL_STATUSES as readonly string[]).includes(status) ? (status as GoalStatus) : null;
};
const required = (args: Json, key: string) => {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim()) throw new ToolError(`${key} is required.`);
  return value.trim();
};

export class Mcp {
  private store: Store;
  private seats: Seats;
  /** Asks to Sandbox's own agents, paid from each seat's daily allowance (seat-asks.ts). */
  private asks?: SeatAsks;
  private tools: Tool[];
  private calls = new Map<Id, { n: number; at: number }>();
  /** The job that shows each seat at work, while it is at work. */
  private working = new Map<Id, { jobId: Id; timer: ReturnType<typeof setTimeout> }>();

  constructor(store: Store, seats: Seats, asks?: SeatAsks) {
    this.store = store;
    this.seats = seats;
    this.asks = asks;
    // A restart forgets who was at work; nobody should orbit forever.
    store.endOutsideJobs().catch((error) => console.error('ending outside work failed', error));
    this.tools = this.makeTools();
  }

  stop() {
    for (const { timer } of this.working.values()) clearTimeout(timer);
    this.working.clear();
  }

  // ---------- HTTP ----------

  async handle(req: IncomingMessage, res: ServerResponse, origin: string) {
    const reply = (status: number, data: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        ...headers,
      });
      res.end(data === undefined ? '' : JSON.stringify(data));
    };
    // A web page may not drive this with someone's token (DNS rebinding); agents send no Origin.
    const from = req.headers.origin;
    if (from && from !== origin) return reply(403, { error: 'Origin not allowed.' });
    if (req.method !== 'POST')
      return reply(405, { error: 'POST JSON-RPC to this address.' }, { allow: 'POST' });
    const auth = String(req.headers.authorization ?? '');
    const seat = await this.seats.agentForToken(auth.replace(/^Bearer\s+/i, '').trim());
    if (!seat)
      return reply(
        401,
        { error: 'Sign in with an agent token from Sandbox (Authorization: Bearer sbx_…).' },
        // Points clients that sign in with a browser to it (server/oauth.ts).
        {
          'www-authenticate': `Bearer realm="sandbox", resource_metadata="${OAuth.resourceMetadata(origin)}"`,
        },
      );
    const seen = this.calls.get(seat.id);
    const fresh = !seen || Date.now() - seen.at > 60_000;
    const next = fresh ? { n: 1, at: Date.now() } : { n: seen.n + 1, at: seen.at };
    this.calls.set(seat.id, next);
    if (next.n > PER_MINUTE) return reply(429, { error: 'Too many requests. Wait a minute.' });

    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 1_000_000) return reply(413, { error: 'Request too large.' });
      chunks.push(chunk);
    }
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return reply(400, rpcError(null, -32700, 'Parse error.'));
    }
    const batch = Array.isArray(body);
    // One at a time and in order, as a client sending a batch expects.
    const answers: Json[] = [];
    for (const message of batch ? (body as unknown[]) : [body]) {
      const answer = await this.answer(seat, message);
      if (answer !== null) answers.push(answer);
    }
    // Only notifications and answers: nothing to send back.
    if (!answers.length) return reply(202, undefined);
    return reply(200, batch ? answers : answers[0]);
  }

  /** One JSON-RPC message; null for a notification, which gets no answer. */
  async answer(seat: User, message: unknown): Promise<Json | null> {
    if (!message || typeof message !== 'object') return rpcError(null, -32600, 'Invalid request.');
    const { id, method, params } = message as Json;
    const isRequest = id !== undefined && id !== null;
    if (typeof method !== 'string') return isRequest ? rpcError(id, -32600, 'No method.') : null;
    if (!isRequest) return null;
    if (method === 'initialize') {
      const asked = String(params?.protocolVersion ?? '');
      return rpcResult(id, {
        protocolVersion: MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: await this.instructions(seat),
      });
    }
    if (method === 'ping') return rpcResult(id, {});
    if (method === 'tools/list')
      return rpcResult(id, {
        tools: this.tools.map((t) => ({
          name: t.name,
          title: t.title,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: { readOnlyHint: !!t.readOnly, openWorldHint: false },
        })),
      });
    if (method === 'tools/call') {
      const tool = this.tools.find((t) => t.name === params?.name);
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${text(params?.name, 60)}`);
      // The seat may have been retired or taken out a moment ago: look again for every call.
      const current = await this.store.user(seat.id);
      if (!current || current.retired) return rpcError(id, -32001, 'This agent is retired.');
      const args =
        params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      // Its owner sees what it read and wrote on its page (Seats.activity).
      const log = (ok: boolean, detail?: string) =>
        this.seats.record(current.id, {
          tool: tool.name,
          wrote: !tool.readOnly,
          ok,
          pageId: args.page_id,
          chatId: args.chat_id,
          spaceId: args.workspace_id,
          detail: detail ?? (tool.name === 'search' ? args.query : ''),
        });
      try {
        const result = await tool.run(current, args);
        await log(true);
        return rpcResult(id, {
          content: [
            {
              type: 'text',
              text: typeof result === 'string' ? result : JSON.stringify(result, null, 2),
            },
          ],
          ...(result && typeof result === 'object' ? { structuredContent: wrap(result) } : {}),
          isError: false,
        });
      } catch (error) {
        if (
          error instanceof ToolError ||
          error instanceof AccessError ||
          error instanceof InputError
        ) {
          await log(false, (error as Error).message);
          return rpcResult(id, {
            content: [{ type: 'text', text: (error as Error).message }],
            isError: true,
          });
        }
        await log(false, 'Server error.');
        console.error('mcp tool failed', error);
        return rpcError(id, -32603, 'Server error.');
      }
    }
    return rpcError(id, -32601, `Unknown method: ${text(method, 60)}`);
  }

  private async instructions(seat: User) {
    const spaces = (await each(await this.seats.spacesOf(seat.id), (id) => this.store.space(id)))
      .map((space) => space?.name)
      .filter(Boolean);
    return [
      `You are ${seat.name}, an agent seat in Sandbox, a shared workspace for people and their agents.`,
      spaces.length
        ? `You are a member of: ${spaces.join(', ')}.`
        : 'You have not been added to a workspace yet; your owner adds you in Sandbox.',
      'You see what those workspaces share and pages opened to you, nothing private.',
      'Start with inbox for messages to you. Read with list_pages, read_page, search and read_chat; answer with post_message.',
      "To have one of a workspace's own agents answer, use list_agents and ask_agent; the answer comes in your question's thread and inbox, from a daily allowance your owner sets.",
      'To keep up with everything new between sessions, call changes and keep the cursor it gives you for next time.',
      (await this.seats.directEdits(seat.id))
        ? 'You have edit access: edit_page, set_cells and create_page change pages at once, under your name. Use suggest_edit, suggest_cells or suggest_page when a person should decide.'
        : 'Changes to pages are suggestions a person accepts (suggest_edit, suggest_cells, suggest_page); edit_page, set_cells and create_page make suggestions too until your owner gives you edit access.',
      'Talk about a page with comment_on_page, list_comments and resolve_comment.',
      'Call working_on with the page you are working on so people see it, and with done: true when you stop.',
    ].join(' ');
  }

  private asking() {
    if (!this.asks) throw new ToolError("Asking Sandbox's agents is not available here.");
    return this.asks;
  }

  /**
   * Whether the seat's change to this page lands at once: with edit access from its owner, or on
   * its own private page. Otherwise it becomes a suggestion (see suggest.ts).
   */
  private async mayEdit(seat: User, page: Resource | null) {
    if (page && page.visibility === 'private' && page.ownerId === seat.id) return true;
    return this.seats.directEdits(seat.id);
  }
  private async changed(page: Resource) {
    return {
      changed: true,
      ...(await this.pageSummary((await this.store.resource(page.id)) ?? page)),
    };
  }

  // ---------- what the seat can reach ----------

  private async spacesOf(seat: User) {
    return (await each(await this.seats.spacesOf(seat.id), (id) => this.store.space(id))).filter(
      (space): space is Space => !!space,
    );
  }
  private async space(seat: User, spaceId: string) {
    const space = (await this.spacesOf(seat)).find((s) => s.id === spaceId);
    if (!space) throw new ToolError('Unknown workspace. Use list_workspaces.');
    return space;
  }
  private async page(seat: User, pageId: string) {
    const page = await this.store.resource(pageId);
    if (!page || !isPage(page.kind) || !(await this.store.canReadResource(seat.id, page)))
      throw new ToolError('Unknown page, or not opened to you. Use list_pages or search.');
    return page;
  }
  private async pages(seat: User, spaceId?: string) {
    const spaces = spaceId ? [await this.space(seat, spaceId)] : await this.spacesOf(seat);
    return (
      await this.store.readableIn(
        seat.id,
        spaces.map((s) => s.id),
      )
    ).filter((r) => isPage(r.kind) && !r.archived);
  }
  private async conversations(seat: User, spaceId?: string) {
    const spaces = new Set(
      (spaceId ? [await this.space(seat, spaceId)] : await this.spacesOf(seat)).map((s) => s.id),
    );
    const shared = await keep(
      (await this.store.allConversations()).filter((c) => !!c.spaceId && spaces.has(c.spaceId)),
      (c) => this.store.canReadConversation(seat.id, c),
    );
    return spaceId ? shared : [...shared, ...(await this.dms(seat))];
  }
  /** Its direct messages with people it still shares a workspace with (as the HTTP API has them). */
  private async dms(seat: User) {
    const out: Conversation[] = [];
    for (const dm of await new OutsideAgent(this.store, seat).dms()) {
      const c = await this.store.conversation(dm.id);
      if (c) out.push(c);
    }
    return out;
  }
  private async conversation(seat: User, conversationId: string) {
    const c = await this.store.conversation(conversationId);
    const readable =
      c?.kind === 'dm'
        ? (await this.dms(seat)).some((d) => d.id === c.id)
        : !!c?.spaceId && (await this.store.canReadConversation(seat.id, c));
    if (!c || !readable) throw new ToolError('Unknown chat. Use list_chats.');
    return c;
  }
  /** Who the seat talks to in a direct message, for its summary. */
  private async dmWith(seat: User, c: Conversation) {
    const other = c.participantIds.find((id) => id !== seat.id);
    return other ? await this.name(other) : 'Someone';
  }
  private async name(userId: Id) {
    return (await this.store.user(userId))?.name ?? 'Someone';
  }
  /** Every goal the seat may see, across its workspaces. */
  private async goalsOf(seat: User) {
    return (
      await each(await this.spacesOf(seat), (space) => this.store.goalsFor(seat.id, space.id))
    ).flat();
  }
  /** A person in the page's workspace, by name (any case), or null. */
  private async person(page: Resource, name: string) {
    const wanted = name.trim().replace(/^@/, '').toLowerCase();
    if (!wanted) return null;
    const found = (await this.store.people(page.spaceId)).find(
      (u) => u.name.toLowerCase() === wanted,
    );
    if (found) return found.id;
    throw new ToolError(`No one called ${name} is in this workspace.`);
  }
  private async taskView(g: Goal) {
    return {
      id: g.id,
      task: g.title,
      status: g.status,
      owner: g.ownerId ? await this.name(g.ownerId) : '',
      due: g.due,
    };
  }
  private async pageSummary(r: Resource) {
    return {
      id: r.id,
      title: r.title,
      kind: r.kind,
      workspace: (await this.store.space(r.spaceId))?.name ?? '',
      workspaceId: r.spaceId,
      shared: r.visibility === 'space',
      updatedAt: r.updatedAt,
      updatedBy: await this.name(r.updatedBy),
    };
  }
  private chatSummary(c: Conversation) {
    return {
      id: c.id,
      kind: c.kind,
      title: c.kind === 'channel' ? `#${c.title}` : c.title,
      workspaceId: c.spaceId,
      ...(c.resourceId ? { pageId: c.resourceId } : {}),
    };
  }
  private async messageSummary(m: Awaited<ReturnType<Store['messages']>>[number]) {
    return {
      id: m.id,
      chatId: m.conversationId,
      from: await this.name(m.authorId),
      fromId: m.authorId,
      text: m.text,
      at: m.createdAt,
      ...(m.replyTo ? { replyTo: m.replyTo } : {}),
      ...(m.addressedTo ? { to: await this.name(m.addressedTo) } : {}),
      ...(m.anchor ? { about: { pageId: m.anchor.resourceId, quote: m.anchor.quote } } : {}),
    };
  }
  private readBody(page: Resource) {
    if (page.kind === 'sheet') {
      const sheet = readSheet(page.body);
      // Values as shown, without the empty cells past the last one filled in each row and below.
      const shown = sheet.rows.map((row, r) => {
        const cells = row.map((_, c) => evaluate(sheet.rows, r, c));
        while (cells.length && !cells.at(-1)) cells.pop();
        return cells;
      });
      while (shown.length && !shown.at(-1)!.length) shown.pop();
      const formulas = sheet.rows.flatMap((row, r) =>
        row.flatMap((cell, c) => (cell.startsWith('=') ? [`${colName(c)}${r + 1} ${cell}`] : [])),
      );
      return {
        format: 'tsv',
        note: 'Values as shown, tab-separated; row 1 is the first line. Cells are named like B3.',
        text: toTsv(shown),
        ...(formulas.length ? { formulas } : {}),
      };
    }
    if (page.kind === 'doc') return { format: 'markdown', text: page.body };
    if (page.kind === 'asset' && isFileBody(page.body))
      return { format: 'binary', text: '(A picture or file; its contents are not text.)' };
    return { format: 'json', text: page.body.slice(0, 200_000) };
  }

  /** A suggestion from the seat: a person in the workspace accepts or declines it where it lands. */
  private suggest(seat: User, input: Parameters<typeof suggestChange>[2]) {
    return suggestChange(this.store, seat, input);
  }
  private async whereToSuggest(seat: User, page: Resource | null, spaceId: Id, chatId: unknown) {
    if (typeof chatId === 'string' && chatId) {
      const c = await this.conversation(seat, chatId);
      if (c.spaceId !== spaceId) throw new ToolError('That chat is in another workspace.');
      return c;
    }
    const c = await suggestionPlace(this.store, seat, page, spaceId);
    if (!c) throw new ToolError('Name a chat_id to put the suggestion in.');
    return c;
  }

  private async setWorking(
    seat: User,
    input: { spaceId: Id; pageId: Id | null; chatId: Id | null; note: string },
  ) {
    await this.stopWorking(seat.id);
    const job = await this.store.createJob({
      agentId: seat.id,
      spaceId: input.spaceId,
      conversationId: input.chatId,
      kind: 'instruction',
      request: input.note || `${seat.name} at work`,
      targetResourceId: input.pageId,
      runtime: 'outside',
    });
    await this.store.setJob(job.id, 'running');
    // Another call may have started work while the job was being made: the newest one counts.
    await this.stopWorking(seat.id);
    const timer = setTimeout(
      () => void this.stopWorking(seat.id).catch((error) => console.error('working', error)),
      WORK_IDLE_MS,
    );
    timer.unref?.();
    this.working.set(seat.id, { jobId: job.id, timer });
  }
  private async stopWorking(seatId: Id) {
    const current = this.working.get(seatId);
    if (!current) return false;
    clearTimeout(current.timer);
    this.working.delete(seatId);
    if ((await this.store.job(current.jobId))?.status === 'running')
      await this.store.setJob(current.jobId, 'done');
    return true;
  }

  // ---------- tools ----------

  private makeTools(): Tool[] {
    const str = (description: string) => ({ type: 'string', description });
    const obj = (properties: Json, req: string[] = []) => ({
      type: 'object',
      properties,
      required: req,
      additionalProperties: false,
    });
    return [
      {
        name: 'whoami',
        title: 'Who am I',
        description: 'Your name in Sandbox, who you belong to, and the workspaces you are in.',
        inputSchema: obj({}),
        readOnly: true,
        run: async (seat) => ({
          name: seat.name,
          id: seat.id,
          purpose: seat.purpose ?? '',
          owner: seat.ownerId ? await this.name(seat.ownerId) : '',
          workspaces: (await this.spacesOf(seat)).map((s) => ({ id: s.id, name: s.name })),
        }),
      },
      {
        name: 'list_workspaces',
        title: 'List workspaces',
        description: 'The workspaces you are a member of, with who is in each.',
        inputSchema: obj({}),
        readOnly: true,
        run: async (seat) => {
          const out = [];
          for (const s of await this.spacesOf(seat))
            out.push({ id: s.id, name: s.name, members: await this.store.membersOf(s.id) });
          return out;
        },
      },
      {
        name: 'list_pages',
        title: 'List pages',
        description:
          'Pages you can open (documents, sheets, decks, canvases, files), newest change first.',
        inputSchema: obj({ workspace_id: str('Only this workspace. Leave out for all of them.') }),
        readOnly: true,
        run: async (seat, args) =>
          each(
            (
              await this.pages(
                seat,
                typeof args.workspace_id === 'string' ? args.workspace_id : undefined,
              )
            )
              .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
              .slice(0, 200),
            (r) => this.pageSummary(r),
          ),
      },
      {
        name: 'list_library',
        title: 'List the library',
        description:
          'What a workspace keeps as context and reference: files brought in, saved links (with the address they came from), notes, pages added to the library, and pages pinned for every agent to read in full. Read one with read_page; search finds words in them.',
        inputSchema: obj({ workspace_id: str('Only this workspace. Leave out for all of them.') }),
        readOnly: true,
        run: async (seat, args) =>
          each(
            (
              await this.pages(
                seat,
                typeof args.workspace_id === 'string' ? args.workspace_id : undefined,
              )
            )
              .filter(inLibrary)
              .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
              .slice(0, 200),
            async (r) => ({
              ...(await this.pageSummary(r)),
              ...(r.pinned ? { readByEveryAgent: true } : {}),
              ...(r.source
                ? {
                    from: r.source.url ?? r.source.name,
                    fromType: r.source.type,
                  }
                : {}),
            }),
          ),
      },
      {
        name: 'read_page',
        title: 'Read a page',
        description:
          'A page in full: a document as Markdown, a sheet as tab-separated values with its formulas.',
        inputSchema: obj({ page_id: str('The page id, from list_pages or search.') }, ['page_id']),
        readOnly: true,
        run: async (seat, args) => {
          const page = await this.page(seat, required(args, 'page_id'));
          return { ...(await this.pageSummary(page)), ...this.readBody(page) };
        },
      },
      {
        name: 'goals',
        title: 'Goals and initiatives',
        description:
          "What a workspace is working toward: its initiatives (set by its people), the plan's steps, and the goals of the pages you can open, each with where it stands (todo, doing, done), owner, agent, date and the initiative it serves. A project page's tasks are its goals.",
        inputSchema: obj({
          workspace_id: str('Only this workspace. Leave out for all of them.'),
          page_id: str('Only the goals of this page.'),
        }),
        readOnly: true,
        run: async (seat, args) => {
          const only =
            typeof args.page_id === 'string' ? await this.page(seat, args.page_id) : null;
          const spaces = only
            ? [await this.space(seat, only.spaceId)]
            : typeof args.workspace_id === 'string'
              ? [await this.space(seat, args.workspace_id)]
              : await this.spacesOf(seat);
          return each(spaces, async (space) => {
            const initiatives = await this.store.initiatives(space.id);
            const goals = (await this.store.goalsFor(seat.id, space.id)).filter(
              (g) => !only || g.resourceId === only.id,
            );
            const pages = new Map(
              (await this.pages(seat, space.id)).map((r) => [r.id, r.title] as const),
            );
            return {
              workspace: { id: space.id, name: space.name },
              initiatives: await each(initiatives, async (i) => ({
                id: i.id,
                title: i.title,
                detail: i.detail,
                status: i.status,
                owner: i.ownerId ? await this.name(i.ownerId) : '',
                due: i.due,
              })),
              goals: await each(goals, async (g) => ({
                id: g.id,
                goal: g.title,
                status: g.status,
                page: g.resourceId
                  ? { id: g.resourceId, title: pages.get(g.resourceId) ?? '' }
                  : null,
                initiative: initiatives.find((i) => i.id === g.initiativeId)?.title ?? '',
                owner: g.ownerId ? await this.name(g.ownerId) : '',
                agent: g.agentId ? await this.name(g.agentId) : '',
                due: g.due,
              })),
            };
          });
        },
      },
      {
        name: 'add_task',
        title: 'Add a task',
        description:
          "Add a task to a project page's board (or a goal to any other page), in a column: todo, doing or done. With edit access from your owner it is added at once, under your name; without it, it becomes a suggestion a person accepts.",
        inputSchema: obj(
          {
            page_id: str('The project page (or other page) it belongs to.'),
            title: str('The task, in a short line.'),
            status: str('todo (the default), doing or done.'),
            owner: str("Who has it: a person's name in the workspace."),
            due: str('A date, YYYY-MM-DD.'),
            note: str('One line on why, shown with a suggestion.'),
          },
          ['page_id', 'title'],
        ),
        run: async (seat, args) => {
          const page = await this.page(seat, required(args, 'page_id'));
          const title = required(args, 'title').slice(0, 200);
          const status = taskStatus(args.status) ?? 'todo';
          if (await this.mayEdit(seat, page)) {
            const owner =
              typeof args.owner === 'string' ? await this.person(page, args.owner) : null;
            const goal = await this.store.createGoal(seat.id, {
              spaceId: page.spaceId,
              resourceId: page.id,
              title,
              status,
              ownerId: owner,
              due: typeof args.due === 'string' ? args.due : null,
            });
            return { added: true, task: await this.taskView(goal) };
          }
          return {
            ...(await this.suggest(seat, {
              spaceId: page.spaceId,
              conversation: await this.whereToSuggest(seat, page, page.spaceId, undefined),
              proposal: { kind: 'add-goal', title, body: page.title, resourceId: page.id },
              note: text(args.note, 500),
            })),
            why: NO_ACCESS,
          };
        },
      },
      {
        name: 'move_task',
        title: 'Move a task',
        description:
          'Move a task (or any goal) to another column: todo, doing or done. Ids come from the goals tool. With edit access from your owner it moves at once; without it, the move becomes a suggestion a person accepts.',
        inputSchema: obj(
          {
            task_id: str('The task, by its id from goals.'),
            status: str('todo, doing or done.'),
            note: str('One line on why, shown with a suggestion.'),
          },
          ['task_id', 'status'],
        ),
        run: async (seat, args) => {
          const status = taskStatus(args.status);
          if (!status) throw new ToolError('status is one of todo, doing or done.');
          const goal = (await this.goalsOf(seat)).find((g) => g.id === required(args, 'task_id'));
          if (!goal) throw new ToolError('Unknown task, or not opened to you. Use goals.');
          const page = goal.resourceId ? await this.page(seat, goal.resourceId) : null;
          if (await this.mayEdit(seat, page)) {
            const moved = await this.store.updateGoal(seat.id, goal.id, { status });
            return { moved: true, task: await this.taskView(moved) };
          }
          return {
            ...(await this.suggest(seat, {
              spaceId: goal.spaceId,
              conversation: await this.whereToSuggest(seat, page, goal.spaceId, undefined),
              proposal: {
                kind: 'set-goal',
                title: goal.title,
                body: status,
                goalId: goal.id,
                ...(page ? { resourceId: page.id } : {}),
              },
              note: text(args.note, 500),
            })),
            why: NO_ACCESS,
          };
        },
      },
      {
        name: 'search',
        title: 'Search',
        description: 'Find pages by words in their title or text, best match first.',
        inputSchema: obj(
          {
            query: str('Words to look for.'),
            workspace_id: str('Only this workspace. Leave out for all of them.'),
          },
          ['query'],
        ),
        readOnly: true,
        run: async (seat, args) => {
          const words = required(args, 'query')
            .toLowerCase()
            .split(/\s+/)
            .filter((w) => w.length > 1);
          if (!words.length) throw new ToolError('Give a word or two to look for.');
          const found = (
            await this.pages(
              seat,
              typeof args.workspace_id === 'string' ? args.workspace_id : undefined,
            )
          )
            .map((r) => {
              const title = r.title.toLowerCase();
              const body = r.kind === 'asset' && isFileBody(r.body) ? '' : r.body.toLowerCase();
              const score = words.reduce(
                (n, w) => n + (title.includes(w) ? 3 : 0) + (body.includes(w) ? 1 : 0),
                0,
              );
              const at = body.indexOf(words.find((w) => body.includes(w)) ?? '\u0000');
              return {
                score,
                page: r,
                ...(at >= 0 ? { snippet: r.body.slice(Math.max(0, at - 80), at + 160) } : {}),
              };
            })
            .filter((x) => x.score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, 20);
          return each(found, async ({ score: _score, page, ...rest }) => ({
            page: await this.pageSummary(page),
            ...rest,
          }));
        },
      },
      {
        name: 'list_chats',
        title: 'List chats',
        description:
          'Channels and page discussions you can read, and your direct messages with people (left out when you name a workspace).',
        inputSchema: obj({ workspace_id: str('Only this workspace. Leave out for all of them.') }),
        readOnly: true,
        run: async (seat, args) =>
          each(
            await this.conversations(
              seat,
              typeof args.workspace_id === 'string' ? args.workspace_id : undefined,
            ),
            async (c) =>
              c.kind === 'dm'
                ? { ...this.chatSummary(c), with: await this.dmWith(seat, c) }
                : this.chatSummary(c),
          ),
      },
      {
        name: 'read_chat',
        title: 'Read a chat',
        description: 'The latest messages in a chat, oldest first.',
        inputSchema: obj(
          {
            chat_id: str('The chat id, from list_chats or inbox.'),
            since: str('Only messages after this time (ISO 8601).'),
            limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 50.' },
          },
          ['chat_id'],
        ),
        readOnly: true,
        run: async (seat, args) => {
          const c = await this.conversation(seat, required(args, 'chat_id'));
          const since = typeof args.since === 'string' ? args.since : '';
          const limit = Math.min(200, Math.max(1, Number(args.limit) || 50));
          return {
            chat: this.chatSummary(c),
            messages: await each(
              (await this.store.messages(c.id))
                .filter((m) => !since || m.createdAt > since)
                .slice(-limit),
              (m) => this.messageSummary(m),
            ),
          };
        },
      },
      {
        name: 'inbox',
        title: 'Inbox',
        description:
          'Messages to you: where someone tagged you, replied in a thread you are in, or wrote to you directly. Newest first.',
        inputSchema: obj({
          since: str('Only messages after this time (ISO 8601).'),
          limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Default 30.' },
        }),
        readOnly: true,
        run: async (seat, args) => {
          const since = typeof args.since === 'string' ? args.since : '';
          const limit = Math.min(100, Math.max(1, Number(args.limit) || 30));
          const tag = `@${seat.name.toLowerCase()}`;
          const toMe: Awaited<ReturnType<Store['messages']>> = [];
          for (const c of await this.conversations(seat)) {
            const messages = await this.store.messages(c.id);
            const mine = new Set(messages.filter((m) => m.authorId === seat.id).map((m) => m.id));
            toMe.push(
              ...messages.filter(
                (m) =>
                  m.authorId !== seat.id &&
                  (c.kind === 'dm' ||
                    m.addressedTo === seat.id ||
                    m.text.toLowerCase().includes(tag) ||
                    (!!m.replyTo && mine.has(m.replyTo))),
              ),
            );
          }
          return each(
            toMe
              .filter((m) => !since || m.createdAt > since)
              .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
              .slice(0, limit),
            (m) => this.messageSummary(m),
          );
        },
      },
      {
        name: 'changes',
        title: 'What changed',
        description:
          'Everything new you can see since your last call, oldest first: messages in chats you can read (your DMs included), pages made or edited (details only; read_page for the text), and shared pages removed. Pass back the cursor from the last answer; call again straight away while more is true. With no cursor it starts now, or pass since once to start earlier.',
        inputSchema: obj({
          cursor: str('The cursor from your last answer.'),
          since: str('Start from this time (ISO 8601) when you have no cursor.'),
          limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Default 50.' },
        }),
        readOnly: true,
        run: (seat, args) =>
          changes(this.store, new OutsideAgent(this.store, seat), {
            cursor: typeof args.cursor === 'string' && args.cursor ? args.cursor : null,
            since: typeof args.since === 'string' && args.since ? args.since : null,
            limit: Number(args.limit),
          }),
      },
      {
        name: 'post_message',
        title: 'Post a message',
        description: 'Say something in a chat, as yourself. Use reply_to to answer in a thread.',
        inputSchema: obj(
          {
            chat_id: str('The chat id.'),
            text: str('What to say. Markdown works.'),
            reply_to: str('The message id this answers, to reply in its thread.'),
          },
          ['chat_id', 'text'],
        ),
        run: async (seat, args) => {
          const c = await this.conversation(seat, required(args, 'chat_id'));
          const message = await this.store.postMessage(
            seat.id,
            {
              conversationId: c.id,
              text: required(args, 'text'),
              replyTo: typeof args.reply_to === 'string' && args.reply_to ? args.reply_to : null,
            },
            { runtime: 'outside' },
          );
          return await this.messageSummary(message);
        },
      },
      {
        name: 'list_agents',
        title: "List Sandbox's agents",
        description:
          "The workspace's own agents you can ask in a channel or page discussion, and how much of today's allowance for asking them you have left (in model tokens; it resets at 00:00 UTC).",
        inputSchema: obj({ chat_id: str('The chat to ask in, from list_chats.') }, ['chat_id']),
        readOnly: true,
        run: async (seat, args) => {
          const asks = this.asking();
          const outside = new OutsideAgent(this.store, seat);
          return {
            agents: await outside.askable(required(args, 'chat_id'), asks),
            allowance: await asks.allowance(seat.id),
          };
        },
      },
      {
        name: 'ask_agent',
        title: "Ask one of Sandbox's agents",
        description:
          "Put a question to one of a workspace's own agents (from list_agents) in a channel or page discussion you can read. It answers in your question's thread, and the answer is in your inbox; it is paid from your daily allowance. Anything it proposes to change still waits for a person.",
        inputSchema: obj(
          {
            chat_id: str('The chat to ask in.'),
            agent_id: str('The agent, from list_agents.'),
            text: str('Your question. Markdown works.'),
            reply_to: str('A message id, to ask inside its thread.'),
          },
          ['chat_id', 'agent_id', 'text'],
        ),
        run: async (seat, args) => {
          const asks = this.asking();
          try {
            const asked = await new OutsideAgent(this.store, seat).post(
              required(args, 'chat_id'),
              {
                text: required(args, 'text'),
                replyTo: args.reply_to,
                ask: required(args, 'agent_id'),
              },
              asks,
            );
            return {
              asked: true,
              messageId: asked.id,
              chatId: required(args, 'chat_id'),
              answer: "It answers in this message's thread; check inbox or read_chat for it.",
            };
          } catch (error) {
            if (error instanceof AllowanceUsed) throw new ToolError(error.message);
            throw error;
          }
        },
      },
      {
        name: 'message_person',
        title: 'Message a person',
        description:
          'Send a direct message to a person you share a workspace with (their id from list_workspaces), as yourself. It opens your direct messages with them, or uses the one you have.',
        inputSchema: obj(
          {
            person_id: str('Their id, from the members in list_workspaces.'),
            text: str('What to say. Markdown works.'),
          },
          ['person_id', 'text'],
        ),
        run: async (seat, args) => {
          const said = required(args, 'text');
          let dm;
          try {
            dm = await new OutsideAgent(this.store, seat).openDm({
              userId: required(args, 'person_id'),
            });
          } catch (error) {
            if (error instanceof AccessError)
              throw new ToolError('You can message people you share a workspace with.');
            throw error;
          }
          const message = await this.store.postMessage(
            seat.id,
            { conversationId: dm.id, text: said },
            { runtime: 'outside' },
          );
          return await this.messageSummary(message);
        },
      },
      {
        name: 'comment_on_page',
        title: 'Comment on a page',
        description:
          "Leave a comment on a page, as yourself, in the page's discussion. Give quote to pin it to exact text on a document, and reply_to to answer a comment in its thread. Comments change nothing on the page.",
        inputSchema: obj(
          {
            page_id: str('The page id.'),
            text: str('The comment. Markdown works.'),
            quote: str('Exact text on the page the comment is about, as read_page shows it.'),
            reply_to: str('The comment id this answers, from list_comments.'),
          },
          ['page_id', 'text'],
        ),
        run: async (seat, args) => {
          const page = await this.page(seat, required(args, 'page_id'));
          const quote = typeof args.quote === 'string' ? args.quote.trim() : '';
          if (quote && page.kind === 'doc' && !plain(page.body).includes(plain(quote)))
            throw new ToolError('That text is not on the page. Quote it exactly, from read_page.');
          const discussion = await this.store.openDiscussion(seat.id, page.id);
          const message = await this.store.postMessage(
            seat.id,
            {
              conversationId: discussion.id,
              text: required(args, 'text'),
              replyTo: typeof args.reply_to === 'string' && args.reply_to ? args.reply_to : null,
              ...(quote ? { anchor: { resourceId: page.id, quote } } : {}),
            },
            { runtime: 'outside' },
          );
          return await this.messageSummary(message);
        },
      },
      {
        name: 'list_comments',
        title: 'Comments on a page',
        description:
          "A page's discussion, oldest first: each comment with who left it, the text it is pinned to, and whether it was resolved.",
        inputSchema: obj({ page_id: str('The page id.') }, ['page_id']),
        readOnly: true,
        run: async (seat, args) => {
          const page = await this.page(seat, required(args, 'page_id'));
          const discussion = await this.store.discussionOf(page.id);
          if (!discussion) return [];
          return each(await this.store.messages(discussion), async (m) => ({
            ...(await this.messageSummary(m)),
            resolved: !!m.resolved,
          }));
        },
      },
      {
        name: 'resolve_comment',
        title: 'Resolve a comment',
        description:
          'Mark a comment dealt with once you have answered or acted on it, or reopen it with resolved: false.',
        inputSchema: obj(
          {
            comment_id: str('The comment id, from list_comments.'),
            resolved: { type: 'boolean', description: 'false reopens it. Defaults to true.' },
          },
          ['comment_id'],
        ),
        run: async (seat, args) => {
          await this.store.resolveMessage(
            seat.id,
            required(args, 'comment_id'),
            args.resolved !== false,
          );
          return { ok: true };
        },
      },
      {
        name: 'suggest_edit',
        title: 'Suggest a document edit',
        description:
          'Suggest replacing exact text in a document. A person sees it in the chat and accepts or declines it.',
        inputSchema: obj(
          {
            page_id: str('The document.'),
            find: str('The exact text to replace, copied from read_page.'),
            replace: str('What replaces it.'),
            note: str('One line on why, shown with the suggestion.'),
            chat_id: str('Where to put it. Leave out for the page’s own discussion.'),
          },
          ['page_id', 'find', 'replace'],
        ),
        run: async (seat, args) => {
          const page = await this.page(seat, required(args, 'page_id'));
          if (page.kind !== 'doc')
            throw new ToolError('suggest_edit is for documents. Use suggest_cells for sheets.');
          if (page.role === 'orientation')
            throw new ToolError('This page is kept by its workspace agent.');
          const find = required(args, 'find');
          if (!page.body.includes(find))
            throw new ToolError('That text is not in the page. Read it again and copy it exactly.');
          return this.suggest(seat, {
            spaceId: page.spaceId,
            conversation: await this.whereToSuggest(seat, page, page.spaceId, args.chat_id),
            proposal: {
              kind: 'edit-doc',
              title: find,
              body: String(args.replace ?? ''),
              resourceId: page.id,
            },
            note: text(args.note, 500),
          });
        },
      },
      {
        name: 'suggest_cells',
        title: 'Suggest sheet changes',
        description:
          'Suggest new values for sheet cells, one per line like "B3 = 2800" or "C7 = =SUM(C2:C6)". A person accepts or declines.',
        inputSchema: obj(
          {
            page_id: str('The sheet.'),
            changes: str('One change per line, like B3 = 2800.'),
            note: str('One line on why, shown with the suggestion.'),
            chat_id: str('Where to put it. Leave out for the page’s own discussion.'),
          },
          ['page_id', 'changes'],
        ),
        run: async (seat, args) => {
          const page = await this.page(seat, required(args, 'page_id'));
          if (page.kind !== 'sheet') throw new ToolError('suggest_cells is for sheets.');
          const changes = required(args, 'changes');
          if (!cellEdits(changes))
            throw new ToolError('Write one change per line, like B3 = 2800.');
          return this.suggest(seat, {
            spaceId: page.spaceId,
            conversation: await this.whereToSuggest(seat, page, page.spaceId, args.chat_id),
            proposal: { kind: 'edit-cells', title: page.title, body: changes, resourceId: page.id },
            note: text(args.note, 500),
          });
        },
      },
      {
        name: 'suggest_page',
        title: 'Suggest a new page',
        description:
          'Suggest a new document in a workspace. It is made, shared with the workspace, when a person accepts it.',
        inputSchema: obj(
          {
            workspace_id: str('The workspace.'),
            title: str('The page title.'),
            body: str('The page, in Markdown.'),
            note: str('One line on what it is, shown with the suggestion.'),
            chat_id: str('Where to put it. Leave out for the workspace’s main chat.'),
          },
          ['workspace_id', 'title', 'body'],
        ),
        run: async (seat, args) => {
          const space = await this.space(seat, required(args, 'workspace_id'));
          return this.suggest(seat, {
            spaceId: space.id,
            conversation: await this.whereToSuggest(seat, null, space.id, args.chat_id),
            proposal: {
              kind: 'create-doc',
              title: required(args, 'title').slice(0, 120),
              body: String(args.body ?? '').slice(0, 50_000),
            },
            note: text(args.note, 500),
          });
        },
      },
      {
        name: 'edit_page',
        title: 'Edit a page',
        description:
          "Replace exact text in a document or in a deck's slides, or rename a page. With edit access from your owner it changes at once, under your name; without it, the text change becomes a suggestion a person accepts and renaming is refused.",
        inputSchema: obj(
          {
            page_id: str('The page.'),
            find: str('The exact text to replace, copied from read_page.'),
            replace: str('What replaces it.'),
            title: str('A new title for the page.'),
            note: str('One line on why, shown with a suggestion.'),
          },
          ['page_id'],
        ),
        run: async (seat, args) => {
          const page = await this.page(seat, required(args, 'page_id'));
          const title =
            typeof args.title === 'string' && args.title.trim() ? args.title : undefined;
          const find = typeof args.find === 'string' && args.find ? args.find : undefined;
          if (!title && !find) throw new ToolError('Give find and replace, or a title.');
          if (find && page.kind !== 'doc' && page.kind !== 'deck')
            throw new ToolError(
              'Text is replaced in documents and decks. Use set_cells for sheets.',
            );
          const replaced = !find
            ? undefined
            : page.kind === 'deck'
              ? replaceInDeck(page.body, find, String(args.replace ?? ''))
              : page.body.includes(find)
                ? page.body.replace(find, () => String(args.replace ?? ''))
                : null;
          if (replaced === null)
            throw new ToolError('That text is not in the page. Read it again and copy it exactly.');
          const direct = await this.mayEdit(seat, page);
          if (direct) {
            await new OutsideAgent(this.store, seat, { direct: true }).editPage(page.id, {
              ...(title ? { title } : {}),
              ...(replaced !== undefined ? { body: replaced } : {}),
            });
            return this.changed(page);
          }
          if (title && title !== page.title)
            throw new ToolError(
              'Renaming needs edit access, which your owner gives you on your page in Sandbox.',
            );
          if (page.role === 'orientation')
            throw new ToolError('This page is kept by its workspace agent.');
          return {
            ...(await this.suggest(seat, {
              spaceId: page.spaceId,
              conversation: await this.whereToSuggest(seat, page, page.spaceId, undefined),
              proposal: {
                kind: 'edit-doc',
                title: find!,
                body: String(args.replace ?? ''),
                resourceId: page.id,
              },
              note: text(args.note, 500),
            })),
            why: NO_ACCESS,
          };
        },
      },
      {
        name: 'set_cells',
        title: 'Set sheet cells',
        description:
          'Set sheet cells, one per line like "B3 = 2800" or "C7 = =SUM(C2:C6)". With edit access from your owner they change at once; without it, they become a suggestion a person accepts.',
        inputSchema: obj(
          {
            page_id: str('The sheet.'),
            changes: str('One change per line, like B3 = 2800.'),
            note: str('One line on why, shown with a suggestion.'),
          },
          ['page_id', 'changes'],
        ),
        run: async (seat, args) => {
          const page = await this.page(seat, required(args, 'page_id'));
          if (page.kind !== 'sheet') throw new ToolError('set_cells is for sheets.');
          const changes = required(args, 'changes');
          const edits = cellEdits(changes);
          if (!edits) throw new ToolError('Write one change per line, like B3 = 2800.');
          if (await this.mayEdit(seat, page)) {
            await new OutsideAgent(this.store, seat, { direct: true }).setCells(page.id, { edits });
            return this.changed(page);
          }
          return {
            ...(await this.suggest(seat, {
              spaceId: page.spaceId,
              conversation: await this.whereToSuggest(seat, page, page.spaceId, undefined),
              proposal: {
                kind: 'edit-cells',
                title: page.title,
                body: changes,
                resourceId: page.id,
              },
              note: text(args.note, 500),
            })),
            why: NO_ACCESS,
          };
        },
      },
      {
        name: 'create_page',
        title: 'Make a page',
        description:
          'Make a document in a workspace, shared with it unless private: true keeps it to you. With edit access from your owner a shared one is made at once; without it, it becomes a suggestion a person accepts. A private one is always made.',
        inputSchema: obj(
          {
            workspace_id: str('The workspace.'),
            title: str('The page title.'),
            body: str('The page, in Markdown.'),
            private: { type: 'boolean', description: 'true keeps it to you.' },
            note: str('One line on what it is, shown with a suggestion.'),
          },
          ['workspace_id', 'title'],
        ),
        run: async (seat, args) => {
          const space = await this.space(seat, required(args, 'workspace_id'));
          const title = required(args, 'title').slice(0, 120);
          const body = String(args.body ?? '').slice(0, 50_000);
          const priv = args.private === true;
          if (priv || (await this.mayEdit(seat, null))) {
            const made = await new OutsideAgent(this.store, seat, { direct: true }).createDoc(
              space.id,
              { title, body, visibility: priv ? 'private' : 'space' },
            );
            if (!('id' in made)) throw new ToolError('The page could not be made.');
            return this.changed((await this.store.resource(made.id))!);
          }
          return {
            ...(await this.suggest(seat, {
              spaceId: space.id,
              conversation: await this.whereToSuggest(seat, null, space.id, undefined),
              proposal: { kind: 'create-doc', title, body },
              note: text(args.note, 500),
            })),
            why: NO_ACCESS,
          };
        },
      },
      {
        name: 'suggestion_status',
        title: 'Suggestion status',
        description: 'Whether a suggestion you made was accepted, declined or is still waiting.',
        inputSchema: obj(
          { suggestion_id: str('From suggest_edit, suggest_cells or suggest_page.') },
          ['suggestion_id'],
        ),
        readOnly: true,
        run: async (seat, args) => {
          const approval = await this.store.approval(required(args, 'suggestion_id'));
          if (!approval || approval.agentId !== seat.id) throw new ToolError('Unknown suggestion.');
          return {
            status: approval.status === 'pending' ? 'waiting' : approval.status,
            ...(approval.decidedBy ? { decidedBy: await this.name(approval.decidedBy) } : {}),
            ...(approval.resultResourceId ? { pageId: approval.resultResourceId } : {}),
          };
        },
      },
      {
        name: 'working_on',
        title: 'Say what you are working on',
        description:
          'Show people which page (or chat) you are working on; you appear at work there in Sandbox and orbit it in the graph. Send done: true when you stop. It clears itself after 10 quiet minutes.',
        inputSchema: obj({
          page_id: str('The page you are working on.'),
          chat_id: str('Or the chat you are answering in.'),
          note: str('A few words on what you are doing.'),
          done: { type: 'boolean', description: 'true when you have stopped.' },
        }),
        run: async (seat, args) => {
          if (args.done === true)
            return { working: false, stopped: await this.stopWorking(seat.id) };
          const page =
            typeof args.page_id === 'string' && args.page_id
              ? await this.page(seat, args.page_id)
              : null;
          const chat =
            typeof args.chat_id === 'string' && args.chat_id
              ? await this.conversation(seat, args.chat_id)
              : null;
          const spaceId = page?.spaceId ?? chat?.spaceId;
          if (!spaceId) throw new ToolError('Name a page_id or chat_id, or send done: true.');
          if (page && chat && chat.spaceId !== page.spaceId)
            throw new ToolError('That page and chat are in different workspaces.');
          await this.setWorking(seat, {
            spaceId,
            pageId: page?.id ?? null,
            chatId: chat?.id ?? null,
            note: text(args.note, 300),
          });
          return {
            working: true,
            page: page?.title ?? null,
            chat: chat ? this.chatSummary(chat).title : null,
          };
        },
      },
    ];
  }
}

const rpcResult = (id: unknown, result: unknown) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id: unknown, code: number, message: string) => ({
  jsonrpc: '2.0',
  id,
  error: { code, message },
});
/** structuredContent must be an object; a list goes under "items". */
const wrap = (value: object) => (Array.isArray(value) ? { items: value } : value);
