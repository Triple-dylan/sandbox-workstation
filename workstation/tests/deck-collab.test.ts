import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import * as Y from 'yjs';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import {
  addSlide,
  applyDeckChange,
  moveSlide,
  parseDeck,
  readDeck,
  replaceInDeck,
  seedDeck,
  setText,
  slideIds,
  slideText,
  textEdits,
} from '../shared/deck.ts';

const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64');
const fromB64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64'));

/** Two copies of one history, as two browsers hold it. */
function pair(slides: { title: string; body: string }[]) {
  const a = new Y.Doc();
  seedDeck(a, slides);
  const b = new Y.Doc();
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  return { a, b };
}
const sync = (x: Y.Doc, y: Y.Doc) => {
  Y.applyUpdate(y, Y.encodeStateAsUpdate(x, Y.encodeStateVector(y)));
  Y.applyUpdate(x, Y.encodeStateAsUpdate(y, Y.encodeStateVector(x)));
};

test('decks merge: different boxes, the same box, moves and an agent change all keep each other', () => {
  const { a, b } = pair([
    { title: 'Launch', body: 'We ship in March.' },
    { title: 'Budget', body: 'Travel 2,800' },
  ]);
  const [first, second] = slideIds(a);
  // Different boxes on one slide.
  setText(slideText(a, first, 'title')!, 'Launch plan');
  setText(slideText(b, first, 'body')!, 'We ship in April.');
  // The same box at once.
  setText(slideText(a, second, 'body')!, 'Travel 2,800; venue 3,000');
  setText(slideText(b, second, 'body')!, 'Catering 900. Travel 2,800');
  // One moves a slide while the other types in it.
  moveSlide(a, second, 0);
  setText(slideText(b, second, 'title')!, 'Budget (draft)');
  sync(a, b);
  assert.deepEqual(readDeck(a), readDeck(b));
  assert.deepEqual(readDeck(a), [
    { title: 'Budget (draft)', body: 'Catering 900. Travel 2,800; venue 3,000' },
    { title: 'Launch plan', body: 'We ship in April.' },
  ]);

  // An agent's change worked out from an older copy, replayed on that copy, keeps both.
  const { a: live, b: older } = pair([{ title: 'Goals', body: 'Grow revenue' }]);
  const known = Y.encodeStateVector(older);
  setText(slideText(live, slideIds(live)[0], 'body')!, 'Grow revenue and hire two');
  applyDeckChange(older, readDeck(older), [
    { title: 'Goals for 2027', body: 'Grow revenue' },
    { title: 'Risks', body: 'Hiring' },
  ]);
  Y.applyUpdate(live, Y.encodeStateAsUpdate(older, known));
  assert.deepEqual(readDeck(live), [
    { title: 'Goals for 2027', body: 'Grow revenue and hire two' },
    { title: 'Risks', body: 'Hiring' },
  ]);

  // Word by word, so a change in one place leaves the rest of the box's text where it was.
  assert.deepEqual(textEdits('one two three', 'one 2 three'), [[4, 3, '2']]);
  assert.deepEqual(textEdits('alpha beta gamma delta', 'alpha BETA gamma DELTA'), [
    [6, 4, 'BETA'],
    [17, 5, 'DELTA'],
  ]);
  // A slide added at the end lands after the others.
  const id = addSlide(a, readDeck(a).length, { title: 'Next', body: '' });
  assert.equal(slideIds(a).at(-1), id);
  // An agent's find-and-replace works on the slides' words, not the JSON around them.
  const body = JSON.stringify({ slides: [{ title: 'Plan', body: 'Line one\nShip Friday' }] });
  assert.deepEqual(parseDeck(replaceInDeck(body, 'Ship Friday', 'Ship Monday')!), [
    { title: 'Plan', body: 'Line one\nShip Monday' },
  ]);
  assert.equal(replaceInDeck(body, 'not there', 'x'), null);
});

/** An open editor as the server sees it: a stream it writes to. */
function editor() {
  const seen: any[] = [];
  const res = Object.assign(new EventEmitter(), {
    write: (line: string) => seen.push(JSON.parse(line.slice(6))),
    end: () => {},
  });
  return { res, seen };
}
/** A browser's copy: its history from the server, kept up with what the server passes on. */
function copy(seen: any[]) {
  const doc = new Y.Doc();
  let read = 0;
  const catchUp = () => {
    for (; read < seen.length; read++) {
      const m = seen[read];
      if (m.t === 'init') Y.applyUpdate(doc, fromB64(m.state));
      if (m.t === 'update') Y.applyUpdate(doc, fromB64(m.update));
    }
  };
  catchUp();
  return { doc, catchUp, epoch: seen[0].epoch as string };
}
const settle = async (app: { collab: { idle(): Promise<void> } }) => {
  await new Promise((r) => setTimeout(r, 700));
  await app.collab.idle();
};

test('live decks: two people and an agent on one slide all keep their changes, saved and reopened', async () => {
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
  });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const { store, collab, seats } = app;
  const dylan = await store.createHuman('Dylan');
  const maya = await store.createHuman('Maya');
  const project = await store.createProject(dylan.id, 'Launch');
  await store.addMember(dylan.id, project.id, maya.id);
  // A deck saved before live editing, as existing decks are.
  const saved = JSON.stringify({
    slides: [
      { title: 'Launch', body: '- Ship in March' },
      { title: 'Budget', body: 'Travel 2,800' },
    ],
  });
  const deck = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'deck',
    title: 'Launch deck',
    body: saved,
  });
  const updatedAt = (await store.resource(deck.id))!.updatedAt;

  // Both open it: the same history, already holding the saved slides, filled by neither.
  const a = editor();
  const b = editor();
  await collab.watch(deck.id, 'client-a', a.res as any);
  await collab.watch(deck.id, 'client-b', b.res as any);
  assert.equal(a.seen[0].seed, false);
  assert.equal(a.seen[0].epoch, b.seen[0].epoch);
  const A = copy(a.seen);
  const B = copy(b.seen);
  assert.deepEqual(readDeck(A.doc), parseDeck(saved), 'existing slides load unchanged');
  await collab.idle();
  assert.equal((await store.resource(deck.id))!.updatedAt, updatedAt, 'and opening saves nothing');

  // Dylan retitles the first slide while Maya rewrites its text; both type in the second slide.
  const send = async (who: 'a' | 'b', doc: Y.Doc, change: () => void) => {
    const before = Y.encodeStateVector(doc);
    change();
    const update = b64(Y.encodeStateAsUpdate(doc, before));
    const ok = await collab.update(
      deck.id,
      `client-${who}`,
      update,
      A.epoch,
      who === 'a' ? dylan.id : maya.id,
    );
    assert.equal(ok, true);
  };
  const [first, second] = slideIds(A.doc);
  await send('a', A.doc, () => setText(slideText(A.doc, first, 'title')!, 'Launch plan'));
  await send('b', B.doc, () => setText(slideText(B.doc, first, 'body')!, '- Ship in April'));
  await send('a', A.doc, () => setText(slideText(A.doc, second, 'body')!, 'Travel 2,800; venue'));
  await send('b', B.doc, () =>
    setText(slideText(B.doc, second, 'body')!, 'Food 900. Travel 2,800'),
  );
  A.catchUp();
  B.catchUp();
  const both = [
    { title: 'Launch plan', body: '- Ship in April' },
    { title: 'Budget', body: 'Food 900. Travel 2,800; venue' },
  ];
  assert.deepEqual(readDeck(A.doc), both);
  assert.deepEqual(readDeck(B.doc), both);
  await settle(app);
  assert.deepEqual(parseDeck((await store.resource(deck.id))!.body), both, 'saved as merged');
  assert.equal((await store.resource(deck.id))!.updatedBy, maya.id, 'under the last editor');

  // An agent edits the slides through its tools while Maya, unsaved, keeps typing.
  const { seat, token } = await seats.create(dylan.id, { name: 'Codex', spaceId: project.id });
  await seats.setDirectEdits(dylan.id, seat.agent.id, true);
  await send('b', B.doc, () =>
    setText(slideText(B.doc, second, 'body')!, 'Food 900. Travel 2,800; venue 3,000'),
  );
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token.token}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'edit_page',
        arguments: { page_id: deck.id, find: 'Ship in April', replace: 'Ship on 14 April' },
      },
    }),
  });
  const reply = await res.json();
  assert.equal(reply.result.isError, false, reply.result.content[0].text);
  await settle(app);
  A.catchUp();
  B.catchUp();
  const all = [
    { title: 'Launch plan', body: '- Ship on 14 April' },
    { title: 'Budget', body: 'Food 900. Travel 2,800; venue 3,000' },
  ];
  assert.deepEqual(readDeck(A.doc), all, 'the agent change reaches open editors');
  assert.deepEqual(readDeck(B.doc), all);
  assert.deepEqual(parseDeck((await store.resource(deck.id))!.body), all, "Maya's words kept");

  // Everyone leaves. A change made while it is shut is merged in when it is next opened.
  a.res.emit('close');
  b.res.emit('close');
  await collab.idle();
  const shut = parseDeck((await store.resource(deck.id))!.body);
  shut.push({ title: 'Risks', body: 'Hiring' });
  await store.updateResource(dylan.id, deck.id, { body: JSON.stringify({ slides: shut }) });
  const c = editor();
  await collab.watch(deck.id, 'client-c', c.res as any);
  await collab.idle();
  const C = copy(c.seen);
  C.catchUp();
  assert.deepEqual(readDeck(C.doc), [...all, { title: 'Risks', body: 'Hiring' }]);
  c.res.emit('close');
  await app.close();
});
