import { randomBytes } from 'node:crypto';
import { AccessError, InputError, type Store } from '../store.ts';
import { MAX_COLS, MAX_ROWS, readSheet, settleFormulas } from '../../shared/sheet.ts';
import type { Id, Resource, SheetLink } from '../../shared/types.ts';
import { excelOnline, googleSheets, type Edit, type Provider } from './providers.ts';

export type ConnectorInfo = {
  id: Provider['id'];
  name: string;
  ready: boolean;
  account: string | null;
  /** Live sheets linked through this person's sign-in, and how many of those are not syncing. */
  linked: number;
  failing: number;
  /** When not set up on this server: the settings it needs. */
  keys?: string[];
};

/** The server settings each connector needs before anyone can connect it. */
const KEYS: Record<Provider['id'], string[]> = {
  google: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
  microsoft: ['MICROSOFT_CLIENT_ID', 'MICROSOFT_CLIENT_SECRET'],
};

/**
 * Sheets linked to Excel or Google Sheets. A linked sheet is a normal page here: people edit it,
 * agents read it and propose changes. Edits go out to the original as they are made, and the
 * original's changes come in when the page is opened and every couple of minutes.
 */
export class Connectors {
  readonly providers: Provider[];
  private pending = new Map<Id, { edits: Edit[]; timer: ReturnType<typeof setTimeout> }>();
  private states = new Map<string, { userId: Id; provider: Provider['id']; at: number }>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private store: Store;

  constructor(store: Store, env: NodeJS.ProcessEnv, providers?: Provider[]) {
    this.store = store;
    this.providers = providers ?? [googleSheets(env), excelOnline(env)];
    store.syncOut = (sheet, edits) => this.queue(sheet, edits);
    if (this.providers.some((p) => p.ready))
      this.timer = setInterval(() => void this.pullAll(), 120_000);
  }
  close() {
    if (this.timer) clearInterval(this.timer);
    for (const p of this.pending.values()) clearTimeout(p.timer);
  }

  async info(userId: Id): Promise<ConnectorInfo[]> {
    const mine = await this.store.connectionsOf(userId);
    const sheets = await this.store.linkedSheetsBy(userId);
    return this.providers.map((p) => {
      const linked = sheets.filter((s) => s.link.provider === p.id);
      return {
        id: p.id,
        name: p.name,
        ready: p.ready,
        account: mine.find((c) => c.provider === p.id)?.account ?? null,
        linked: linked.length,
        failing: linked.filter((s) => s.link.error).length,
        ...(p.ready ? {} : { keys: KEYS[p.id] }),
      };
    });
  }
  provider(id: string) {
    const p = this.providers.find((x) => x.id === id);
    if (!p) throw new InputError('Unknown connector.');
    if (!p.ready) throw new InputError(`${p.name} is not set up on this server yet.`);
    return p;
  }

  /** Where to send someone to sign in, and the one-time state that brings them back. */
  start(userId: Id, providerId: string, redirect: string) {
    const p = this.provider(providerId);
    const state = randomBytes(16).toString('hex');
    this.states.set(state, { userId, provider: p.id, at: Date.now() });
    for (const [k, v] of this.states) if (Date.now() - v.at > 600_000) this.states.delete(k);
    return p.authUrl(state, redirect);
  }
  async finish(userId: Id, providerId: string, code: string, state: string, redirect: string) {
    const started = this.states.get(state);
    this.states.delete(state);
    if (!started || started.userId !== userId || started.provider !== providerId)
      throw new AccessError('That sign-in link has expired. Try connecting again.');
    const p = this.provider(providerId);
    await this.store.saveConnection(userId, p.id, await p.exchange(code, redirect));
    // Sheets that stopped when the sign-in ended pick up again at once.
    void this.pullMine(userId, p.id).catch(() => undefined);
  }
  /**
   * Forgets the sign-in. Sheets linked through it keep their last copy and say why they stopped,
   * until their linker connects again or someone links them anew.
   */
  async disconnect(userId: Id, providerId: string) {
    const p = this.providers.find((x) => x.id === providerId);
    await this.store.dropConnection(userId, providerId);
    for (const { id, link } of await this.store.linkedSheetsBy(userId))
      if (link.provider === providerId)
        await this.store.replaceLinkedSheet(id, null, {
          ...link,
          error: await this.stopped(link.linkedBy, p),
        });
  }
  private async pullMine(userId: Id, providerId: Provider['id']) {
    for (const { id, link } of await this.store.linkedSheetsBy(userId))
      if (link.provider === providerId) await this.pull(id);
  }
  /** Why a linked sheet is not syncing when the account it was linked through is gone. */
  private async stopped(linkedBy: Id, p: Provider | undefined) {
    const who = (await this.store.user(linkedBy))?.name ?? 'Whoever linked it';
    return `Not syncing: ${who} disconnected ${p?.name ?? 'the account it was linked through'}. It keeps its last copy until they connect again.`;
  }

  private async token(userId: Id, p: Provider) {
    const c = await this.store.connection(userId, p.id);
    if (!c) throw new InputError(`Connect ${p.name} first.`);
    if (c.expiresAt - 60_000 > Date.now()) return c.access;
    if (!c.refresh) throw new InputError(`Your ${p.name} sign-in has ended. Connect it again.`);
    const fresh = await p.refresh(c.refresh);
    await this.store.saveConnection(userId, p.id, fresh);
    return fresh.access;
  }

  /** Links a spreadsheet into a space: one sheet page per tab, up to ten. */
  async link(
    userId: Id,
    input: { spaceId: Id; url: string; parentId?: Id | null; visibility?: 'space' | 'private' },
  ) {
    const url = input.url.trim();
    const p = this.providers.find((x) => x.owns(url));
    if (!p)
      throw new InputError('Paste a link to a Google Sheet or an Excel workbook in OneDrive.');
    if (!p.ready) throw new InputError(`${p.name} is not set up on this server yet.`);
    const token = await this.token(userId, p);
    const book = await p.open(token, url);
    const made: { id: Id; title: string; tabs: number }[] = [];
    for (const tab of book.tabs.slice(0, 10)) {
      const { formulas, values } = await p.read(token, book.fileId, tab);
      const cells = settleFormulas(formulas, values);
      const link: SheetLink = {
        provider: p.id,
        fileId: book.fileId,
        tab,
        url: book.url,
        linkedBy: userId,
        syncedAt: new Date().toISOString(),
        error: null,
        note: cut(cells, p),
      };
      const page = await this.store.createResource(userId, {
        spaceId: input.spaceId,
        parentId: input.parentId ?? null,
        visibility: input.visibility ?? 'space',
        kind: 'sheet',
        title: book.tabs.length > 1 ? `${book.title} · ${tab}` : book.title,
        body: JSON.stringify({ rows: fit(cells), freeze: 1 }),
        source: { name: book.title, type: p.name },
      });
      await this.store.replaceLinkedSheet(page.id, null, link);
      made.push({ id: page.id, title: page.title, tabs: book.tabs.length });
    }
    return made;
  }

  /** Brings a linked sheet up to date from the original. */
  async pull(resourceId: Id) {
    if (this.pending.has(resourceId)) return;
    const page = await this.store.resource(resourceId);
    const link = page && readSheet(page.body).link;
    if (!link) return;
    const p = this.providers.find((x) => x.id === link.provider);
    if (!p?.ready) return;
    if (!(await this.store.connection(link.linkedBy, p.id))) {
      const error = await this.stopped(link.linkedBy, p);
      if (link.error !== error)
        await this.store.replaceLinkedSheet(resourceId, null, { ...link, error });
      return;
    }
    try {
      const token = await this.token(link.linkedBy, p);
      const { formulas, values } = await p.read(token, link.fileId, link.tab);
      if (this.pending.has(resourceId)) return;
      const cells = settleFormulas(formulas, values);
      await this.store.replaceLinkedSheet(resourceId, fit(cells), {
        ...link,
        syncedAt: new Date().toISOString(),
        error: null,
        note: cut(cells, p),
      });
    } catch (error) {
      await this.store.replaceLinkedSheet(resourceId, null, {
        ...link,
        error: await this.diagnose(error, link, p),
      });
    }
  }
  /**
   * Why a linked sheet could not be read or written, in words its readers can act on: a tab
   * renamed or deleted at the source, a spreadsheet no longer shared, or the service's own answer.
   */
  private async diagnose(error: unknown, link: SheetLink, p: Provider) {
    if (error instanceof Error && error.message === 'signed-out') return explain(error, p);
    const who = (await this.store.user(link.linkedBy))?.name ?? 'Whoever linked it';
    try {
      const book = await p.open(await this.token(link.linkedBy, p), link.url);
      if (!book.tabs.includes(link.tab))
        return `The tab "${link.tab}" is no longer in ${book.title}: it was renamed or deleted in ${p.name}. Link the spreadsheet again to pick up its tabs.`;
    } catch (again) {
      const status = (again as Error & { status?: number }).status;
      if (status === 403 || status === 404)
        return `${who} can no longer open this spreadsheet in ${p.name}. It may have been deleted, moved or unshared.`;
    }
    return explain(error, p);
  }
  private async pullAll() {
    for (const id of (await this.store.linkedSheets()).slice(0, 50)) await this.pull(id);
  }

  /** Edits made here go out to the original, gathered for half a second. */
  private queue(page: Resource, edits: Edit[]) {
    const resourceId = page.id;
    if (!readSheet(page.body).link) return;
    const waiting = this.pending.get(resourceId);
    if (waiting) clearTimeout(waiting.timer);
    const all = [...(waiting?.edits ?? []), ...edits];
    this.pending.set(resourceId, {
      edits: all,
      timer: setTimeout(() => void this.push(resourceId), 500),
    });
  }
  private async push(resourceId: Id) {
    const waiting = this.pending.get(resourceId);
    const page = await this.store.resource(resourceId);
    const link = page && readSheet(page.body).link;
    if (!waiting || !link) return void this.pending.delete(resourceId);
    const p = this.providers.find((x) => x.id === link.provider);
    // The last edit to a cell wins.
    const last = new Map(waiting.edits.map((e) => [`${e.row}:${e.col}`, e]));
    try {
      if (!p?.ready) throw new Error(`${link.provider} is not set up on this server.`);
      await p.write(await this.token(link.linkedBy, p), link.fileId, link.tab, [...last.values()]);
      this.pending.delete(resourceId);
      await this.store.replaceLinkedSheet(resourceId, null, {
        ...link,
        syncedAt: new Date().toISOString(),
        error: null,
      });
    } catch (error) {
      this.pending.delete(resourceId);
      await this.store.replaceLinkedSheet(resourceId, null, {
        ...link,
        error: `Changes here did not reach ${p?.name ?? 'the original'}: ${p ? await this.diagnose(error, link, p) : explain(error, p)}`,
      });
    }
  }
  /** For tests: waits for edits on their way out. */
  async flush() {
    for (const [id, w] of [...this.pending]) {
      clearTimeout(w.timer);
      await this.push(id);
    }
  }
}

/** When the original is bigger than a sheet here holds, says how much of it shows. */
const cut = (rows: string[][], p: Provider) => {
  const tall = rows.length;
  const wide = Math.max(0, ...rows.map((r) => r.length));
  if (tall <= MAX_ROWS && wide <= MAX_COLS) return null;
  return `Shows the first ${Math.min(tall, MAX_ROWS)} rows and ${Math.min(wide, MAX_COLS)} columns of ${tall} by ${wide}. The rest stays in ${p.name}.`;
};
const fit = (rows: string[][]) =>
  rows.slice(0, MAX_ROWS).map((r) => r.slice(0, MAX_COLS).map((c) => c.slice(0, 2000)));
const explain = (error: unknown, p: Provider | undefined) => {
  const message = error instanceof Error ? error.message : String(error);
  return message === 'signed-out'
    ? `The ${p?.name ?? ''} sign-in of whoever linked it has ended. They can connect it again.`
    : message;
};
