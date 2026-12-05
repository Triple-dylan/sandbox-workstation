import type { ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import * as Y from 'yjs';
import { StaleError, type ChangeEvent, type Store } from './store.ts';
import type { Id } from '../shared/types.ts';
import { applyDeckChange, deckJson, parseDeck, readDeck, seedDeck } from '../shared/deck.ts';

type Room = {
  kind: 'doc' | 'deck';
  doc: Y.Doc;
  /** Which history this is. Restarting makes a new one; edits meant for an old one are dropped. */
  epoch: string;
  viewers: Map<ServerResponse, string>;
  /** The one client asked to fill an empty document from the page's text, and until when. */
  seeding: { client: string; until: number } | null;
  saveTimer: ReturnType<typeof setTimeout> | null;
  /** Decks: who last changed it here, named as the author when its slides are saved. */
  editor: Id | null;
  /**
   * Decks: the page's saved slides as last folded into the history, and when they were saved.
   * Anything else in the page (an agent's change, a restored version) is merged in from there.
   */
  applied: { body: string; updatedAt: string };
  /** Decks: past states of the history by the slides they read, to merge a change from. */
  bases: Map<string, Uint8Array>;
};

const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64');

/**
 * Live co-editing of documents and decks. Each document has one shared edit history (a Yjs document) that
 * merges everyone's typing as it happens, so two people in the same paragraph never overwrite
 * each other. The editor still saves the page's Markdown, which agents, search and history read.
 *
 * A change that arrives some other way (an accepted suggestion, a restored version) replaces the
 * shared history; open editors are told to start again from the page's new text.
 */
export class Collab {
  private store: Store;
  private rooms = new Map<Id, Room>();
  /** The Markdown each document's editors last saved, so their own saves are not taken as outside changes. */
  private synced = new Map<Id, string>();
  /** The current history of each document, kept after everyone leaves so a late save can be checked. */
  private epochs = new Map<Id, string>();
  /** Rooms being read from the database, so two editors opening at once share one. */
  private loading = new Map<Id, Promise<Room>>();
  /** Bumped by each restart, so a room read from before one is not used. */
  private resets = new Map<Id, number>();
  /** Saves of each history, written one after another so the last one stays. */
  private writes = new Map<Id, Promise<void>>();
  /** Each deck's merges and saves, one after another. */
  private deckWork = new Map<Id, Promise<void>>();

  constructor(store: Store) {
    this.store = store;
    store.onChange((event) => this.onChange(event));
  }

  private async room(resourceId: Id): Promise<Room> {
    const open = this.rooms.get(resourceId);
    if (open) return open;
    let loading = this.loading.get(resourceId);
    if (!loading) {
      loading = this.load(resourceId).finally(() => this.loading.delete(resourceId));
      this.loading.set(resourceId, loading);
    }
    return loading;
  }
  private async load(resourceId: Id): Promise<Room> {
    for (;;) {
      const resets = this.resets.get(resourceId) ?? 0;
      await this.writes.get(resourceId);
      await this.deckWork.get(resourceId);
      const saved = await this.store.docState(resourceId);
      const page = await this.store.resource(resourceId);
      // Restarted while it was being read: read the new history instead.
      if ((this.resets.get(resourceId) ?? 0) !== resets) continue;
      const doc = new Y.Doc();
      if (saved) Y.applyUpdate(doc, saved);
      const kind = page?.kind === 'deck' ? 'deck' : 'doc';
      const room: Room = {
        kind,
        doc,
        epoch: randomUUID(),
        viewers: new Map(),
        seeding: null,
        saveTimer: null,
        editor: null,
        applied: { body: '', updatedAt: '' },
        bases: new Map(),
      };
      if (kind === 'deck') {
        // A deck opened for the first time starts from its saved slides, here, so every editor
        // gets the same history. One with a history picks up any change made while it was shut.
        if (!saved) seedDeck(doc, parseDeck(page?.body ?? ''));
        const body = deckJson(readDeck(doc));
        room.applied = { body, updatedAt: saved ? '' : (page?.updatedAt ?? '') };
        this.remember(room, body, Y.encodeStateAsUpdate(doc));
      }
      this.epochs.set(resourceId, room.epoch);
      this.rooms.set(resourceId, room);
      if (kind === 'deck') void this.deckStep(resourceId, () => this.pull(resourceId, room));
      return room;
    }
  }

  /** Writes a history (or clears it, with null) after any save still on its way. */
  private persist(resourceId: Id, state: Uint8Array | null) {
    const before = this.writes.get(resourceId);
    const write = () => this.store.setDocState(resourceId, state);
    const next = (before ? before.then(write) : write()).catch((error) =>
      console.error('collab save', error),
    );
    this.writes.set(resourceId, next);
    void next.then(() => {
      if (this.writes.get(resourceId) === next) this.writes.delete(resourceId);
    });
  }
  /** Resolves once every save has been written (tests, shutdown). */
  async idle() {
    while (this.writes.size || this.deckWork.size)
      await Promise.all([...this.writes.values(), ...this.deckWork.values()]);
  }

  /** Runs a deck's merge or save after the ones before it. */
  private deckStep(resourceId: Id, step: () => Promise<void>) {
    const before = this.deckWork.get(resourceId) ?? Promise.resolve();
    const next = before.then(step).catch((error) => console.error('collab deck', error));
    this.deckWork.set(resourceId, next);
    void next.then(() => {
      if (this.deckWork.get(resourceId) === next) this.deckWork.delete(resourceId);
    });
    return next;
  }
  private remember(room: Room, body: string, state: Uint8Array) {
    room.bases.delete(body);
    room.bases.set(body, state);
    if (room.bases.size > 30) room.bases.delete(room.bases.keys().next().value!);
  }

  /**
   * Folds a change made to a deck's saved slides from outside the editors (an agent's edit, a
   * restored version, an accepted suggestion) into its live history. The change is worked out
   * against the slides it replaced and replayed on the history as it was then, so it merges with
   * what people typed since instead of overwriting it.
   */
  private async pull(resourceId: Id, room: Room) {
    const page = await this.store.resource(resourceId);
    if (!page || page.kind !== 'deck') return;
    const now = deckJson(parseDeck(page.body));
    if (now === room.applied.body) {
      room.applied.updatedAt = page.updatedAt;
      return;
    }
    const from = room.applied.body;
    const base = room.bases.get(from) ?? Y.encodeStateAsUpdate(room.doc);
    const fork = new Y.Doc();
    Y.applyUpdate(fork, base);
    const known = Y.encodeStateVector(fork);
    applyDeckChange(fork, readDeck(fork), parseDeck(now));
    const update = Y.encodeStateAsUpdate(fork, known);
    this.remember(room, now, Y.encodeStateAsUpdate(fork));
    room.applied = { body: now, updatedAt: page.updatedAt };
    Y.applyUpdate(room.doc, update, 'server');
    this.broadcast(room, b64(update), 'server');
    // People typed meanwhile: save the slides with both.
    if (deckJson(readDeck(room.doc)) !== now) this.later(resourceId, room, 0);
  }

  /** Writes a deck's slides to the page, and the history that reads them. */
  private async saveDeck(resourceId: Id, room: Room) {
    for (let attempt = 0; attempt < 5; attempt++) {
      await this.pull(resourceId, room);
      const body = deckJson(readDeck(room.doc));
      const state = Y.encodeStateAsUpdate(room.doc);
      if (body !== room.applied.body) {
        const page = await this.store.resource(resourceId);
        if (!page) return;
        try {
          const saved = await this.store.updateResource(
            room.editor ?? page.updatedBy,
            resourceId,
            { body },
            // Only over the slides this history last read, so a change saved meanwhile is merged
            // in first rather than written over.
            { ifUpdatedAt: room.applied.updatedAt },
          );
          room.applied = { body, updatedAt: saved.updatedAt };
        } catch (error) {
          if (error instanceof StaleError) continue;
          throw error;
        }
      }
      this.remember(room, body, state);
      // The history kept is the one that reads as the saved page, so the next opening matches it.
      await this.store.setDocState(resourceId, state);
      return;
    }
  }

  private empty(room: Room) {
    if (room.kind === 'deck') return false;
    return room.doc.getXmlFragment('default').length === 0;
  }

  private broadcast(room: Room, update: string, client: string) {
    const line = `data: ${JSON.stringify({ t: 'update', update, client })}\n\n`;
    for (const [res, who] of room.viewers) if (who !== client) res.write(line);
  }
  private later(resourceId: Id, room: Room, ms: number) {
    if (room.saveTimer) clearTimeout(room.saveTimer);
    room.saveTimer = setTimeout(() => this.save(resourceId, room), ms);
  }

  /** Someone opens the document: they get its history so far, and every change after. */
  async watch(resourceId: Id, client: string, res: ServerResponse) {
    const room = await this.room(resourceId);
    // Gone while the history was read: nothing to send, and an unused room is let go.
    if (res.destroyed) {
      if (!room.viewers.size && this.rooms.get(resourceId) === room) this.rooms.delete(resourceId);
      return;
    }
    let seed = false;
    if (this.empty(room) && (!room.seeding || room.seeding.until < Date.now())) {
      room.seeding = { client, until: Date.now() + 10_000 };
      seed = true;
    }
    room.viewers.set(res, client);
    // Whoever fills it gets the page's text as it is now, not their own copy, which may be behind
    // (an accepted suggestion arrives here before it reaches everyone's screen).
    const body = seed ? ((await this.store.resource(resourceId))?.body ?? '') : undefined;
    res.write(
      `data: ${JSON.stringify({ t: 'init', state: b64(Y.encodeStateAsUpdate(room.doc)), seed, body, epoch: room.epoch })}\n\n`,
    );
    res.on('close', () => {
      room.viewers.delete(res);
      if (room.seeding?.client === client) room.seeding = null;
      // Only the room still in use is saved and let go: a replaced one's last viewer leaving must
      // neither save the old text nor close the new history.
      if (!room.viewers.size && this.rooms.get(resourceId) === room) {
        this.save(resourceId, room);
        this.rooms.delete(resourceId);
      }
    });
  }

  /** A client's change: merged into the history and passed to everyone else on the page. */
  async update(resourceId: Id, client: string, update: string, epoch: string, by?: Id) {
    const room = await this.room(resourceId);
    // Meant for a history that has since been replaced (an accepted suggestion): applying it
    // would bring the old text back alongside the new.
    if (epoch !== room.epoch) return false;
    const bytes = new Uint8Array(Buffer.from(update, 'base64'));
    if (!bytes.length || bytes.length > 2_000_000) return;
    Y.applyUpdate(room.doc, bytes, client);
    if (room.seeding?.client === client) room.seeding = null;
    if (by) room.editor = by;
    this.broadcast(room, update, client);
    this.later(resourceId, room, room.kind === 'deck' ? 600 : 1500);
    return true;
  }

  /**
   * An editor saving the page's Markdown. Taken only from an editor on the current history: one
   * still on a replaced history (its last typing as an accepted suggestion landed) would put the
   * old text back over the new.
   */
  acceptsSave(resourceId: Id, epoch: string, body: string) {
    const current = this.epochs.get(resourceId);
    if (current && epoch !== current) return false;
    this.synced.set(resourceId, body);
    return true;
  }

  private save(resourceId: Id, room: Room) {
    if (room.saveTimer) clearTimeout(room.saveTimer);
    room.saveTimer = null;
    if (this.rooms.get(resourceId) !== room) return;
    if (room.kind === 'deck') void this.deckStep(resourceId, () => this.saveDeck(resourceId, room));
    else if (!this.empty(room)) this.persist(resourceId, Y.encodeStateAsUpdate(room.doc));
  }

  /** A document's text changed without its editors: they start again from the new text. */
  private onChange(event: ChangeEvent) {
    if (event.type !== 'resource') return;
    // A deck open here takes the change in as a merge. A shut one does so when next opened.
    if (event.resource.kind === 'deck') {
      const id = event.resource.id;
      const room = this.rooms.get(id);
      if (room) void this.deckStep(id, () => this.pull(id, room));
      return;
    }
    if (event.resource.kind !== 'doc') return;
    const id = event.resource.id;
    if (this.synced.get(id) === event.resource.body) return;
    this.synced.set(id, event.resource.body);
    // Open, or being opened: restart now. Otherwise only if a history was kept.
    if (this.rooms.has(id) || this.loading.has(id) || this.writes.has(id)) return this.reset(id);
    const resets = this.resets.get(id) ?? 0;
    void this.store
      .docState(id)
      .then((saved) => {
        // Unless it was restarted meanwhile, which already did this.
        if (saved && (this.resets.get(id) ?? 0) === resets) this.reset(id);
      })
      .catch((error) => console.error('collab', error));
  }

  reset(resourceId: Id) {
    this.resets.set(resourceId, (this.resets.get(resourceId) ?? 0) + 1);
    this.persist(resourceId, null);
    this.epochs.set(resourceId, `replaced-${randomUUID()}`);
    const room = this.rooms.get(resourceId);
    if (!room) return;
    if (room.saveTimer) clearTimeout(room.saveTimer);
    this.rooms.delete(resourceId);
    for (const res of room.viewers.keys()) res.write(`data: ${JSON.stringify({ t: 'reset' })}\n\n`);
  }

  async stop() {
    for (const [id, room] of this.rooms) {
      this.save(id, room);
      for (const res of room.viewers.keys()) res.end();
    }
    this.rooms.clear();
    await this.idle();
  }
}
