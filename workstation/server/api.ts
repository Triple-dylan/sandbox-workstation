import { each, keep } from './async.ts';
import { AccessError, cleanMeta, InputError, StaleError, type Store } from './store.ts';
import type { PrivateFolder, Seats } from './seats.ts';
import type { Webhooks } from './webhooks.ts';
import { AllowanceUsed, type SeatAsks } from './seat-asks.ts';
import { waitForChanges } from './changes.ts';
import { suggestChange, suggestionPlace } from './suggest.ts';
import { colName } from '../shared/formula.ts';
import { isPage } from '../shared/types.ts';
import type { Conversation, Id, Message, Resource, User } from '../shared/types.ts';

/**
 * The outside-agent API under /api/v1: how an agent that runs somewhere else (Codex, Hermes, a
 * Grok bot, a script) reads and writes a workspace over plain HTTP, signed in with its seat's token
 * (`Authorization: Bearer sbx_…`, see seats.ts).
 *
 * The agent reads as itself, through the same access checks as everyone: the workspaces its owner
 * brought it into, what they share and pages opened to it by name. Never its owner's private pages
 * and nothing in spaces it has not joined. `OutsideAgent` holds those reads so the MCP server can
 * offer the same ones as tools.
 *
 * One exception, set by its owner: a folder of the owner's private space opened to the seat
 * (Seats.privateFolder). There it reads and changes the docs in that folder and the folders inside
 * it, as its owner, so what it makes stays the owner's private page. Nothing else in that space
 * (chats, other pages, other folders) is reachable, and only these page and folder routes take it.
 */

const PAGE_LIMIT = 100;
const NO_EDIT_ACCESS =
  "This agent can only suggest changes: its owner hasn't given it edit access on its page in Sandbox.";
const COLUMNS = 'id, conversation_id, author_id, text, reply_to, addressed_to, created_at';
type MessageRow = {
  id: Id;
  conversation_id: Id;
  author_id: Id;
  text: string;
  reply_to: Id | null;
  addressed_to: Id | null;
  created_at: string;
};

type Who = { id: Id; name: string; kind: User['kind'] };
const who = (user: User | null): Who | null =>
  user ? { id: user.id, name: user.name, kind: user.kind } : null;

export type PageInfo = {
  id: Id;
  spaceId: Id;
  kind: Resource['kind'];
  title: string;
  visibility: Resource['visibility'];
  parentId: Id | null;
  pinned: boolean;
  /** What other pages link to it by, as [[name]]; null when it has none. */
  name: string | null;
  /** Named fields, like a Markdown file's front matter: [name, value] pairs, in order. */
  fields: [string, string][];
  updatedAt: string;
  updatedBy: Who | null;
};
export type FolderInfo = { id: Id; spaceId: Id; title: string; parentId: Id | null };
export type ChatInfo = {
  id: Id;
  spaceId: Id | null;
  kind: Conversation['kind'];
  title: string;
  /** A discussion's page. */
  pageId: Id | null;
  /** A direct message's other person. */
  with?: Who | null;
};
export type MessageInfo = {
  id: Id;
  chatId: Id;
  author: Who | null;
  text: string;
  replyTo: Id | null;
  /** True when this message was sent to this agent: it waits for this agent to answer. */
  toMe: boolean;
  createdAt: string;
};

export class OutsideAgent {
  private store: Store;
  readonly agent: User;
  /**
   * Whether its edits land at once. Off, the default, they become suggestions a person accepts;
   * its owner turns this on for it on its page (Seats.directEdits).
   */
  readonly direct: boolean;
  /** The folder of its owner's private space opened to it, if any. */
  private home: PrivateFolder | null;
  constructor(
    store: Store,
    agent: User,
    options: { direct?: boolean; privateFolder?: PrivateFolder | null } = {},
  ) {
    this.store = store;
    this.agent = agent;
    this.direct = options.direct === true;
    this.home = options.privateFolder ?? null;
  }

  private isHome(spaceId: Id | null) {
    return !!this.home && spaceId === this.home.spaceId;
  }
  /** Whether this item of its owner's private space is the folder opened to it or inside it. */
  private async inHome(r: Resource) {
    if (!this.home || r.spaceId !== this.home.spaceId) return false;
    let at: Resource | null = r;
    for (let depth = 0; at && depth < 100; depth++) {
      if (at.id === this.home.folderId) return true;
      at = at.parentId ? await this.store.resource(at.parentId) : null;
    }
    return false;
  }
  /** Everything in the folder opened to it: the folder, what is inside it, and so on down. */
  private async homeItems() {
    const home = this.home!;
    const all = await this.store.readableResources(home.ownerId, home.spaceId);
    const inside = new Set([home.folderId]);
    for (let grew = true; grew;) {
      grew = false;
      for (const r of all)
        if (!inside.has(r.id) && r.parentId && inside.has(r.parentId)) {
          inside.add(r.id);
          grew = true;
        }
    }
    return all.filter((r) => inside.has(r.id));
  }
  /** Who a change to this page is made as: its owner in the private folder, else itself. */
  private async actorFor(page: Resource) {
    return (await this.inHome(page)) ? this.home!.ownerId : this.agent.id;
  }
  /** A workspace it has joined, or its owner's private space when a folder there is opened to it. */
  private async pageSpace(spaceId: Id) {
    if (!this.isHome(spaceId)) await this.space(spaceId);
  }

  private async rows<T>(sql: string, ...args: (string | number)[]) {
    return (await this.store.sql.all(sql, ...args)) as T[];
  }

  /** The shared workspaces this agent has joined, with who is in each. */
  async spaces() {
    const spaces = await this.rows<{ id: Id; name: string }>(
      `select s.id, s.name from members m join spaces s on s.id = m.space_id where m.user_id = ? and s.kind = 'project' and s.deleted_at is null order by s.created_at, s.rowid`,
      this.agent.id,
    );
    const out = [];
    for (const space of spaces) {
      const members = await this.rows<Who & { retired: number }>(
        `select u.id, u.name, u.kind, u.retired from members m join users u on u.id = m.user_id where m.space_id = ? order by u.created_at, u.rowid`,
        space.id,
      );
      out.push({
        id: space.id,
        name: space.name,
        members: members
          .filter((u) => !u.retired)
          .map(({ id, name, kind }) => ({ id, name, kind })),
      });
    }
    if (this.home) {
      const owner = await this.store.user(this.home.ownerId);
      const space = await this.store.space(this.home.spaceId);
      out.push({
        id: this.home.spaceId,
        name: space?.name ?? 'Private',
        members: owner ? [{ id: owner.id, name: owner.name, kind: owner.kind }] : [],
        /** Only this folder of the owner's private space is open to it. */
        privateFolderId: this.home.folderId,
      });
    }
    return out;
  }
  /** A shared workspace it is in, not deleted. Everything it reads lives in one. */
  private async inSpace(spaceId: Id | null) {
    if (!spaceId) return false;
    const found = await this.rows(
      `select 1 from members m join spaces s on s.id = m.space_id where m.space_id = ? and m.user_id = ? and s.kind = 'project' and s.deleted_at is null`,
      spaceId,
      this.agent.id,
    );
    return found.length > 0;
  }
  private async space(spaceId: Id) {
    if (!(await this.inSpace(spaceId))) throw new AccessError('Not available.');
  }

  /** Pages it may open in one workspace, without their contents. */
  async pages(spaceId: Id): Promise<PageInfo[]> {
    await this.pageSpace(spaceId);
    return each(
      (this.isHome(spaceId)
        ? await this.homeItems()
        : await this.store.readableResources(this.agent.id, spaceId)
      ).filter((r) => isPage(r.kind) && !r.archived),
      (r) => this.pageInfo(r),
    );
  }
  private async pageInfo(r: Resource): Promise<PageInfo> {
    return {
      id: r.id,
      spaceId: r.spaceId,
      kind: r.kind,
      title: r.title,
      visibility: r.visibility,
      parentId: r.parentId,
      pinned: !!r.pinned,
      name: r.name ?? null,
      fields: r.fields ?? [],
      updatedAt: r.updatedAt,
      updatedBy: who(await this.store.user(r.updatedBy)),
    };
  }
  /** Folders it may see in one workspace, so pages can be laid out as they are in the list. */
  async folders(spaceId: Id): Promise<FolderInfo[]> {
    await this.pageSpace(spaceId);
    return (
      this.isHome(spaceId)
        ? await this.homeItems()
        : await this.store.readableResources(this.agent.id, spaceId)
    )
      .filter((r) => r.kind === 'folder')
      .map((r) => ({ id: r.id, spaceId: r.spaceId, title: r.title, parentId: r.parentId }));
  }
  /** One page with its contents: Markdown for a doc, JSON for a sheet, deck or canvas. */
  async page(pageId: Id) {
    const page = await this.readablePage(pageId);
    return { ...(await this.pageInfo(page)), body: page.body };
  }
  protected async readablePage(pageId: Id) {
    const page = await this.store.resource(pageId);
    if (!page || !isPage(page.kind)) throw new AccessError('Not available.');
    if (this.isHome(page.spaceId)) {
      if (!(await this.inHome(page))) throw new AccessError('Not available.');
      return page;
    }
    if (
      !(await this.inSpace(page.spaceId)) ||
      !(await this.store.canReadResource(this.agent.id, page))
    )
      throw new AccessError('Not available.');
    return page;
  }

  /** Chats it may read in one workspace: its channels, discussions of pages it can open, its DMs. */
  async chats(spaceId: Id): Promise<ChatInfo[]> {
    await this.space(spaceId);
    const ids = await this.rows<{ id: Id }>(
      `select id from conversations where space_id = ? and kind != 'agent-private' order by created_at, rowid`,
      spaceId,
    );
    return (
      await keep(await this.store.conversationsIn(ids.map((r) => r.id)), (c) =>
        this.store.canReadConversation(this.agent.id, c),
      )
    ).map((c) => ({
      id: c.id,
      spaceId: c.spaceId,
      kind: c.kind,
      title: c.title,
      pageId: c.resourceId,
    }));
  }
  protected async readableChat(chatId: Id) {
    const chat = await this.store.conversation(chatId);
    if (!chat || !(await this.canRead(chat))) throw new AccessError('Not available.');
    return chat;
  }
  private async canRead(chat: Conversation) {
    if (chat.kind === 'dm')
      return this.isMyDm(chat) && (await this.sharesSpace(this.dmOther(chat)));
    return (
      chat.kind !== 'agent-private' &&
      (await this.inSpace(chat.spaceId)) &&
      (await this.store.canReadConversation(this.agent.id, chat))
    );
  }

  // ---------- direct messages: one to one with a person it works with ----------

  private isMyDm(chat: Conversation) {
    return chat.kind === 'dm' && chat.participantIds.includes(this.agent.id);
  }
  private dmOther(chat: Conversation) {
    return chat.participantIds.find((id) => id !== this.agent.id) ?? null;
  }
  /**
   * A person it shares a live workspace with. A direct message stays open only while that holds,
   * so taking the seat out of a workspace also closes its DMs with the people there.
   */
  private async sharesSpace(userId: Id | null) {
    const person = userId ? await this.store.user(userId) : null;
    if (!person || person.kind !== 'human') return false;
    for (const spaceId of await this.store.memberSpaces(this.agent.id))
      if ((await this.store.isMember(person.id, spaceId)) && (await this.inSpace(spaceId)))
        return true;
    return false;
  }
  private async dmInfo(chat: Conversation): Promise<ChatInfo> {
    return {
      id: chat.id,
      spaceId: null,
      kind: chat.kind,
      title: chat.title,
      pageId: null,
      with: who(await this.store.user(this.dmOther(chat) ?? '')),
    };
  }
  /** Its direct messages with people it still shares a workspace with. */
  async dms(): Promise<ChatInfo[]> {
    const ids = await this.rows<{ id: Id }>(
      `select c.id from conversations c join participants p on p.conversation_id = c.id where c.kind = 'dm' and p.user_id = ? order by c.created_at, c.rowid`,
      this.agent.id,
    );
    const out: ChatInfo[] = [];
    for (const { id } of ids) {
      const chat = (await this.store.conversation(id))!;
      if (await this.canRead(chat)) out.push(await this.dmInfo(chat));
    }
    return out;
  }
  /** Opens (or finds) its direct message with a person it shares a workspace with. */
  async openDm(input: { userId?: unknown }) {
    const userId = typeof input.userId === 'string' ? input.userId : '';
    if (!(await this.sharesSpace(userId)))
      throw new AccessError('You can message people you share a workspace with.');
    return this.dmInfo(await this.store.openDm(this.agent.id, userId));
  }
  /**
   * A chat's messages, oldest first. Without `since`, the latest ones; with it, the first ones
   * after that moment, so an agent can page forward by passing the last createdAt it saw.
   */
  async messages(
    chatId: Id,
    options: { since?: string; limit?: number } = {},
  ): Promise<MessageInfo[]> {
    const chat = await this.readableChat(chatId);
    const limit = clampLimit(options.limit);
    const since = readSince(options.since);
    const rows = since
      ? await this.rows<MessageRow>(
          `select ${COLUMNS} from messages where conversation_id = ? and created_at > ? order by created_at, rowid limit ?`,
          chat.id,
          since,
          limit,
        )
      : (
          await this.rows<MessageRow>(
            `select ${COLUMNS} from messages where conversation_id = ? order by created_at desc, rowid desc limit ?`,
            chat.id,
            limit,
          )
        ).reverse();
    return this.messageInfos(rows);
  }
  private dmIds = new Map<Id, boolean>();
  /** Everything someone says in its DM is said to it. */
  private async inMyDm(chatId: Id) {
    if (!this.dmIds.has(chatId)) {
      const chat = await this.store.conversation(chatId);
      this.dmIds.set(chatId, !!chat && this.isMyDm(chat));
    }
    return this.dmIds.get(chatId)!;
  }
  /** Which of these messages are answers from Sandbox's agents to something this seat asked. */
  private async answersMe(messageIds: Id[]) {
    if (!messageIds.length) return new Set<Id>();
    const found = await this.rows<{ answer_id: Id }>(
      `select answer_id from seat_asks where seat_id = ? and answer_id in (${messageIds.map(() => '?').join(', ')})`,
      this.agent.id,
      ...messageIds,
    );
    return new Set(found.map((r) => r.answer_id));
  }
  protected async messageInfos(rows: MessageRow[]) {
    const answers = await this.answersMe(rows.map((r) => r.id));
    return each(rows, (r) => this.messageInfo(r, answers));
  }
  protected async messageInfo(r: MessageRow, answers: Set<Id>): Promise<MessageInfo> {
    return {
      id: r.id,
      chatId: r.conversation_id,
      author: who(await this.store.user(r.author_id)),
      text: r.text,
      replyTo: r.reply_to ?? null,
      toMe:
        r.addressed_to === this.agent.id ||
        (r.author_id !== this.agent.id && (await this.inMyDm(r.conversation_id))) ||
        answers.has(r.id),
      createdAt: r.created_at,
    };
  }
  /**
   * Messages sent to this agent, in every chat it can still read, oldest first: ones addressed to
   * it, and what people say in its direct messages.
   */
  async inbox(options: { since?: string; limit?: number } = {}): Promise<MessageInfo[]> {
    const limit = clampLimit(options.limit);
    const since = readSince(options.since);
    const toMe = `(addressed_to = ? or (author_id != ? and conversation_id in (
      select p.conversation_id from participants p join conversations c on c.id = p.conversation_id
      where p.user_id = ? and c.kind = 'dm')) or id in (
      select answer_id from seat_asks where seat_id = ? and answer_id is not null))`;
    const me = [this.agent.id, this.agent.id, this.agent.id, this.agent.id];
    const rows = since
      ? await this.rows<MessageRow>(
          `select ${COLUMNS} from messages where ${toMe} and created_at > ? order by created_at, rowid`,
          ...me,
          since,
        )
      : (
          await this.rows<MessageRow>(
            `select ${COLUMNS} from messages where ${toMe} order by created_at desc, rowid desc limit ?`,
            ...me,
            limit * 4,
          )
        ).reverse();
    const readable = new Map<Id, boolean>();
    for (const chatId of new Set(rows.map((r) => r.conversation_id))) {
      const chat = await this.store.conversation(chatId);
      readable.set(chatId, !!chat && (await this.canRead(chat)));
    }
    const kept = rows.filter((r) => readable.get(r.conversation_id));
    return this.messageInfos(since ? kept.slice(0, limit) : kept.slice(-limit));
  }

  // ---------- writes: as itself, where it is a member, like a person ----------

  /**
   * Says something in a chat it can read, or replies in a thread there. With `ask` (and the seat's
   * allowance left), it puts the message to one of the workspace's own agents, who answers in its
   * thread.
   */
  async post(
    chatId: Id,
    input: { text?: unknown; replyTo?: unknown; ask?: unknown },
    asks?: SeatAsks,
  ) {
    const chat = await this.readableChat(chatId);
    const asked = input.ask !== undefined && input.ask !== null && input.ask !== '';
    if (asked && !asks) throw new InputError("Asking Sandbox's agents is not available here.");
    const agent = asked ? await asks!.check(this.agent, chat, input.ask) : null;
    const message = await this.store.postMessage(this.agent.id, {
      conversationId: chat.id,
      text: typeof input.text === 'string' ? input.text : '',
      replyTo: typeof input.replyTo === 'string' && input.replyTo ? input.replyTo : null,
      ...(agent ? { addressedTo: agent.id } : {}),
    });
    if (agent) await asks!.record(message);
    const [info] = await this.messageInfos([
      {
        id: message.id,
        conversation_id: message.conversationId,
        author_id: message.authorId,
        text: message.text,
        reply_to: message.replyTo,
        addressed_to: message.addressedTo,
        created_at: message.createdAt,
      },
    ]);
    return info;
  }
  /**
   * A new doc in a workspace: shared with the space unless asked to keep it private to itself.
   * Without edit access a shared one is suggested in the workspace's main chat instead; a private
   * one, which only it can see, is made either way.
   */
  async createDoc(
    spaceId: Id,
    input: {
      title?: unknown;
      body?: unknown;
      visibility?: unknown;
      parentId?: unknown;
      name?: unknown;
      fields?: unknown;
    },
  ) {
    await this.pageSpace(spaceId);
    const title = typeof input.title === 'string' ? input.title : '';
    const body = typeof input.body === 'string' ? input.body : '';
    const visibility = input.visibility === 'private' ? 'private' : 'space';
    const parentId = await this.folderFor(spaceId, input.parentId);
    // In its owner's private folder it writes as its owner, so the doc is the owner's own.
    if (this.isHome(spaceId)) {
      const page = await this.store.createResource(this.home!.ownerId, {
        spaceId,
        kind: 'doc',
        title,
        body,
        parentId,
      });
      await this.setMeta(this.home!.ownerId, page.id, input);
      return this.page(page.id);
    }
    // A suggested doc lands at the top of the list; a person files it where they like.
    if (!this.direct && visibility === 'space')
      return this.suggest(null, spaceId, {
        kind: 'create-doc',
        title: title.trim().slice(0, 120) || 'Untitled',
        body: body.slice(0, 50_000),
      });
    const page = await this.store.createResource(this.agent.id, {
      spaceId,
      kind: 'doc',
      title,
      body,
      visibility,
      parentId,
    });
    await this.setMeta(this.agent.id, page.id, input);
    return this.page(page.id);
  }
  /** A new doc's link name and fields, when it was sent any. */
  private async setMeta(actor: Id, pageId: Id, input: { name?: unknown; fields?: unknown }) {
    if (input.name === undefined && input.fields === undefined) return;
    const meta = cleanMeta(input.name, input.fields);
    await this.store.updateResource(actor, pageId, {
      name: meta.name ?? null,
      fields: meta.fields ?? null,
    });
  }
  /** A folder it can see in that workspace, by id; null for none. */
  private async folderFor(spaceId: Id, raw: unknown) {
    const none = raw === undefined || raw === null || raw === '';
    if (this.isHome(spaceId)) {
      const folder = !none && typeof raw === 'string' ? await this.store.resource(raw) : null;
      if (!folder || folder.kind !== 'folder' || !(await this.inHome(folder)))
        throw new InputError(
          "In its owner's private space it works only in the folder opened to it, or one inside it.",
        );
      return folder.id;
    }
    if (none) return null;
    const folder = typeof raw === 'string' ? await this.store.resource(raw) : null;
    if (
      !folder ||
      folder.kind !== 'folder' ||
      folder.spaceId !== spaceId ||
      !(await this.store.canReadResource(this.agent.id, folder))
    )
      throw new InputError('Unknown folder.');
    return folder.id;
  }
  /** Makes a folder, inside another or at the top. Needs edit access, as moving pages does. */
  async createFolder(spaceId: Id, input: { title?: unknown; parentId?: unknown }) {
    await this.pageSpace(spaceId);
    const home = this.isHome(spaceId);
    if (!this.direct && !home) throw new AccessError(NO_EDIT_ACCESS + ' Making folders needs it.');
    const parentId = await this.folderFor(spaceId, input.parentId);
    const folder = await this.store.createFolder(home ? this.home!.ownerId : this.agent.id, {
      spaceId,
      title: typeof input.title === 'string' ? input.title : '',
      parentId,
    });
    return { id: folder.id, spaceId, title: folder.title, parentId: folder.parentId };
  }
  /**
   * Renames a page, or replaces a doc's Markdown. People editing it see the new text at once.
   * Without edit access new text is suggested in the page's discussion, and renaming is refused.
   */
  async editPage(
    pageId: Id,
    input: {
      title?: unknown;
      body?: unknown;
      parentId?: unknown;
      archived?: unknown;
      baseUpdatedAt?: unknown;
      name?: unknown;
      fields?: unknown;
    },
  ) {
    const page = await this.writablePage(pageId);
    const body = typeof input.body === 'string' ? input.body : undefined;
    if (body !== undefined && page.kind !== 'doc' && page.kind !== 'deck')
      throw new InputError(
        'Only a doc or a deck takes new text here; change a sheet with its cells.',
      );
    // A deck's slides, as JSON like the page's: merged with what people are typing in it.
    if (body !== undefined && page.kind === 'deck') {
      let slides: unknown;
      try {
        slides = JSON.parse(body)?.slides;
      } catch {
        slides = undefined;
      }
      if (!Array.isArray(slides))
        throw new InputError('A deck takes JSON like {"slides":[{"title":"…","body":"…"}]}.');
    }
    const title = typeof input.title === 'string' ? input.title : undefined;
    // Moving into a folder (null: to the top) and archiving need edit access, as renaming does.
    const move = input.parentId !== undefined;
    const archive = input.archived === true;
    // A link name or fields replace what the page had; checked before anything is saved.
    const meta =
      input.name !== undefined || input.fields !== undefined
        ? cleanMeta(
            input.name !== undefined ? input.name : page.name,
            input.fields !== undefined ? input.fields : page.fields,
          )
        : null;
    const metaChanged =
      !!meta &&
      ((meta.name ?? null) !== (page.name ?? null) ||
        JSON.stringify(meta.fields ?? []) !== JSON.stringify(page.fields ?? []));
    if (title === undefined && body === undefined && !move && !archive && !meta)
      throw new InputError('Nothing to change.');
    // Sent by a sync working from an earlier copy: change nothing if the page moved on since.
    const base = typeof input.baseUpdatedAt === 'string' ? input.baseUpdatedAt : undefined;
    if (base && page.updatedAt !== base)
      throw new StaleError('This page changed since that copy was read. Read it again.');
    const actor = await this.actorFor(page);
    const may = actor !== this.agent.id || this.mayEdit(page);
    if (!may && (move || archive))
      throw new AccessError(NO_EDIT_ACCESS + ' Moving or archiving a page needs it.');
    if (!may && metaChanged)
      throw new AccessError(NO_EDIT_ACCESS + ' Changing its name or fields needs it.');
    if (!may) {
      if (title !== undefined && title !== page.title)
        throw new AccessError(NO_EDIT_ACCESS + ' Renaming needs it; send only body to suggest.');
      if (body === undefined || body === page.body) throw new InputError('Nothing to change.');
      if (!page.body)
        throw new AccessError(
          NO_EDIT_ACCESS + ' This page is empty, so there is nothing to suggest a change to.',
        );
      return this.suggest(page, page.spaceId, {
        kind: 'edit-doc',
        title: page.body,
        body,
        resourceId: page.id,
      });
    }
    if (title === undefined && body === undefined && !move && !archive && !metaChanged)
      return this.page(page.id);
    const parentId = move ? await this.folderFor(page.spaceId, input.parentId) : undefined;
    await this.store.updateResource(
      actor,
      page.id,
      {
        ...(title !== undefined ? { title } : {}),
        ...(body !== undefined ? { body } : {}),
        ...(parentId !== undefined ? { parentId } : {}),
        ...(archive ? { archived: true } : {}),
        ...(metaChanged ? { name: meta!.name ?? null, fields: meta!.fields ?? null } : {}),
      },
      { ifUpdatedAt: base },
    );
    if (archive) return { id: page.id, archived: true };
    return this.page(page.id);
  }
  /**
   * Sets cells on a sheet, counted from 0. A linked sheet passes them on as a person's edits do.
   * Without edit access they are suggested in the sheet's discussion.
   */
  async setCells(pageId: Id, input: { edits?: unknown }) {
    const page = await this.writablePage(pageId);
    if (page.kind !== 'sheet') throw new InputError('Cells are only on sheets.');
    if (!Array.isArray(input.edits)) throw new InputError('Send edits: [{ row, col, value }].');
    const edits = input.edits.map((e: any) => ({
      row: Number(e?.row),
      col: Number(e?.col),
      value: String(e?.value ?? ''),
    }));
    const actor = await this.actorFor(page);
    if (actor === this.agent.id && !this.mayEdit(page)) {
      if (
        !edits.length ||
        edits.some((e) => !(e.row >= 0 && e.col >= 0 && Number.isInteger(e.row + e.col)))
      )
        throw new InputError('Send edits: [{ row, col, value }], counted from 0.');
      if (edits.some((e) => /[\r\n]/.test(e.value)))
        throw new InputError('A suggested cell value has to fit on one line.');
      return this.suggest(page, page.spaceId, {
        kind: 'edit-cells',
        title: page.title,
        body: edits.map((e) => `${colName(e.col)}${e.row + 1} = ${e.value}`).join('\n'),
        resourceId: page.id,
      });
    }
    await this.store.setCells(actor, page.id, edits);
    return this.page(page.id);
  }
  /** Whether a change to this page lands at once: with edit access, or on its own private page. */
  private mayEdit(page: Resource) {
    return this.direct || (page.visibility === 'private' && page.ownerId === this.agent.id);
  }
  private async suggest(
    page: Resource | null,
    spaceId: Id,
    proposal: Parameters<typeof suggestChange>[2]['proposal'],
  ) {
    const conversation = await suggestionPlace(this.store, this.agent, page, spaceId);
    if (!conversation) throw new InputError('This workspace has no chat to suggest it in.');
    return suggestChange(this.store, this.agent, {
      spaceId,
      conversation,
      proposal,
      note: '',
    });
  }
  /** Whether a suggestion it made was accepted, declined or is still waiting. */
  async suggestion(suggestionId: Id) {
    const approval = await this.store.approval(suggestionId);
    if (!approval || approval.agentId !== this.agent.id) throw new AccessError('Not available.');
    return {
      suggestionId: approval.id,
      status: approval.status === 'pending' ? 'waiting' : approval.status,
      decidedBy: who(approval.decidedBy ? await this.store.user(approval.decidedBy) : null),
      pageId: approval.resultResourceId ?? approval.proposal.resourceId ?? null,
    };
  }
  private async writablePage(pageId: Id) {
    const page = await this.readablePage(pageId);
    // A workspace's About page is kept by its own agent; a browser page is what its browser shows.
    if (page.role || page.kind === 'browser')
      throw new AccessError('This page is kept by Sandbox.');
    return page;
  }

  /** Sandbox's own agents it may ask in a chat it can read, by id and name. */
  async askable(chatId: Id, asks?: SeatAsks) {
    const chat = await this.readableChat(chatId);
    return ((await asks?.askable(chat)) ?? []).map((a) => ({
      id: a.id,
      name: a.name,
      purpose: a.purpose ?? '',
    }));
  }

  /** A message as this agent would read it, or null if it cannot read that chat. */
  async seeMessage(message: Message): Promise<MessageInfo | null> {
    try {
      await this.readableChat(message.conversationId);
    } catch {
      return null;
    }
    const [info] = await this.messageInfos([
      {
        id: message.id,
        conversation_id: message.conversationId,
        author_id: message.authorId,
        text: message.text,
        reply_to: message.replyTo,
        addressed_to: message.addressedTo,
        created_at: message.createdAt,
      },
    ]);
    return info;
  }
  /** A page's details as this agent would see them, or null if it cannot open it. */
  async seePage(pageId: Id): Promise<PageInfo | null> {
    try {
      return await this.pageInfo(await this.readablePage(pageId));
    } catch {
      return null;
    }
  }

  async me() {
    const owner = this.agent.ownerId ? await this.store.user(this.agent.ownerId) : null;
    return {
      agent: { id: this.agent.id, name: this.agent.name, purpose: this.agent.purpose ?? '' },
      owner: owner ? { id: owner.id, name: owner.name } : null,
      spaces: (await this.spaces()).map(({ id, name }) => ({ id, name })),
    };
  }
}

function clampLimit(raw: unknown) {
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n > 0 ? Math.min(n, PAGE_LIMIT) : 50;
}
function readSince(raw: unknown) {
  if (raw === undefined || raw === null || raw === '') return null;
  const at = Date.parse(String(raw));
  if (!Number.isFinite(at))
    throw new InputError('since must be a date and time, like 2026-11-27T20:00:00Z.');
  return new Date(at).toISOString();
}

/**
 * At most WRITES_PER_MINUTE changes a minute per seat, so a looping agent cannot flood a
 * workspace. Reads are not limited: they change nothing.
 */
const WRITES_PER_MINUTE = 60;
const writes = new Map<Id, { n: number; at: number }>();
function allowWrite(agentId: Id) {
  const seen = writes.get(agentId);
  const fresh = !seen || Date.now() - seen.at > 60_000;
  const next = fresh ? { n: 1, at: Date.now() } : { n: seen.n + 1, at: seen.at };
  writes.set(agentId, next);
  if (writes.size > 5000) writes.clear();
  return next.n <= WRITES_PER_MINUTE;
}

/** The token from `Authorization: Bearer sbx_…`. */
export function bearer(header: string | string[] | undefined) {
  const value = Array.isArray(header) ? header[0] : header;
  const match = /^Bearer\s+(\S+)$/i.exec(value ?? '');
  return match ? match[1] : null;
}

/**
 * Answers one /api/v1 request. `path` is the URL path, `query` its search params. Throws
 * AccessError or InputError like the rest of the API; returns the status and JSON to send.
 */
export async function outsideApi(
  store: Store,
  seats: Seats,
  request: {
    method: string;
    path: string;
    query: URLSearchParams;
    authorization: string | string[] | undefined;
    input?: Record<string, unknown>;
    /** Aborted when the caller goes away, so a held-open answer stops waiting. */
    signal?: AbortSignal;
  },
  webhooks?: Webhooks,
  asks?: SeatAsks,
): Promise<{ status: number; data: unknown }> {
  const agent = await seats.agentForToken(bearer(request.authorization));
  if (!agent) return { status: 401, data: { error: 'Use a live agent seat token.' } };
  const outside = new OutsideAgent(store, agent, {
    direct: await seats.directEdits(agent.id),
    privateFolder: await seats.privateFolder(agent.id),
  });
  const { method, query } = request;
  const [, , version, a, b, c] = request.path.split('/');
  if (version !== 'v1') return { status: 404, data: { error: 'Not found.' } };
  const options = { since: query.get('since') ?? undefined, limit: Number(query.get('limit')) };
  // A change made as a suggestion answers 202: accepted for a person to decide.
  const ok = async (pending: unknown) => {
    const data = await pending;
    const suggested = !!data && typeof data === 'object' && 'suggested' in data;
    return { status: suggested ? 202 : 200, data };
  };
  if (method === 'GET') {
    if (a === 'me' && !b) return ok(outside.me());
    if (a === 'spaces' && !b) return ok(outside.spaces());
    if (a === 'spaces' && b && c === 'pages') return ok(outside.pages(b));
    if (a === 'spaces' && b && c === 'folders') return ok(outside.folders(b));
    if (a === 'spaces' && b && c === 'chats') return ok(outside.chats(b));
    if (a === 'pages' && b && !c) return ok(outside.page(b));
    if (a === 'suggestions' && b && !c) return ok(outside.suggestion(b));
    if (a === 'chats' && b && c === 'messages') return ok(outside.messages(b, options));
    if (a === 'inbox' && !b) return ok(outside.inbox(options));
    if (a === 'dms' && !b) return ok(outside.dms());
    if (a === 'changes' && !b)
      return ok(
        waitForChanges(
          store,
          outside,
          {
            cursor: query.get('cursor'),
            since: query.get('since'),
            limit: Number(query.get('limit')),
          },
          query.get('wait'),
          request.signal,
        ),
      );
    if (a === 'chats' && b && c === 'agents') return ok(outside.askable(b, asks));
    if (a === 'asks' && !b && asks) return ok(asks.allowance(agent.id));
    if (a === 'webhooks' && !b && webhooks) return ok(webhooks.list(agent.id));
    if (a === 'webhooks' && b && c === 'deliveries' && webhooks)
      return ok(webhooks.deliveries(agent.id, b, query.get('limit')));
  }
  if (method === 'GET') return { status: 404, data: { error: 'Not found.' } };
  if (!allowWrite(agent.id))
    return { status: 429, data: { error: 'Too many changes. Wait a minute and try again.' } };
  const input = request.input ?? {};
  if (method === 'POST' && a === 'chats' && b && c === 'messages')
    try {
      return await ok(outside.post(b, input, asks));
    } catch (error) {
      if (error instanceof AllowanceUsed) return { status: 429, data: { error: error.message } };
      throw error;
    }
  if (method === 'POST' && a === 'spaces' && b && c === 'pages')
    return ok(outside.createDoc(b, input));
  if (method === 'POST' && a === 'spaces' && b && c === 'folders')
    return ok(outside.createFolder(b, input));
  if (method === 'POST' && a === 'dms' && !b) return ok(outside.openDm(input));
  if (method === 'PATCH' && a === 'pages' && b && !c)
    try {
      return await ok(outside.editPage(b, input));
    } catch (error) {
      // A stale copy: send the page as it is now, so the sync can merge and try again.
      if (error instanceof StaleError)
        return { status: 409, data: { error: error.message, page: await outside.page(b) } };
      throw error;
    }
  if (method === 'POST' && a === 'pages' && b && c === 'cells')
    return ok(outside.setCells(b, input));
  if (webhooks && a === 'webhooks' && method === 'POST' && !b)
    return ok(webhooks.add(agent.id, bearer(request.authorization)!, input.url));
  if (webhooks && a === 'webhooks' && method === 'DELETE' && b && !c) {
    await webhooks.remove(agent.id, b);
    return ok({ ok: true });
  }
  return { status: 404, data: { error: 'Not found.' } };
}
