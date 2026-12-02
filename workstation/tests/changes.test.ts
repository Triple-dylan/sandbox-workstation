import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';

const opened: Awaited<ReturnType<typeof createApp>>[] = [];
afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

async function setup() {
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
  });
  opened.push(app);
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/v1`;
  const { store, seats } = app;
  const dylan = await store.createHuman('Dylan');
  const maya = await store.createHuman('Maya');
  const sam = await store.createHuman('Sam');
  const launch = await store.createProject(dylan.id, 'Launch');
  await store.addMember(dylan.id, launch.id, maya.id);
  const other = await store.createProject(sam.id, 'Other');
  const { seat, token } = await seats.create(dylan.id, { name: 'Codex', spaceId: launch.id });
  const snap = (userId: string) =>
    store.snapshot(userId, [], { id: scriptedRuntime.id, label: scriptedRuntime.label });
  const general = (await snap(dylan.id)).conversations.find(
    (c) => c.kind === 'channel' && c.spaceId === launch.id,
  )!;
  const elsewhere = (await snap(sam.id)).conversations.find(
    (c) => c.kind === 'channel' && c.spaceId === other.id,
  )!;
  const get = async (path: string) => {
    const res = await fetch(base + path, { headers: { authorization: `Bearer ${token.token}` } });
    return { status: res.status, body: (await res.json()) as any };
  };
  const tick = () => new Promise((r) => setTimeout(r, 3));
  return { store, dylan, maya, sam, launch, other, seat, general, elsewhere, get, tick };
}

test('changes: from a cursor it gets what is new and it can see, in order, once', async () => {
  const { store, maya, sam, launch, other, seat, general, elsewhere, get, tick } = await setup();
  const start = await get('/changes');
  assert.equal(start.status, 200);
  assert.deepEqual(start.body.changes, [], 'with no cursor it starts now');
  await tick();

  const hello = await store.postMessage(maya.id, { conversationId: general.id, text: 'Morning' });
  await tick();
  const plan = await store.createResource(maya.id, { spaceId: launch.id, kind: 'doc', body: 'a' });
  await tick();
  await store.updateResource(maya.id, plan.id, { body: 'ab' });
  const secret = await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'doc',
    body: 's',
    visibility: 'private',
  });
  await store.postMessage(sam.id, { conversationId: elsewhere.id, text: 'not yours' });
  await store.createResource(sam.id, { spaceId: other.id, kind: 'doc', body: 'x' });
  const dm = await store.openDm(maya.id, seat.agent.id);
  await tick();
  const direct = await store.postMessage(maya.id, { conversationId: dm.id, text: 'Just you' });

  const first = await get(`/changes?cursor=${start.body.cursor}`);
  const summary = first.body.changes.map((c: any) => [c.type, c.message?.id ?? c.page?.id]);
  assert.deepEqual(summary, [
    ['message.created', hello.id],
    ['page.changed', plan.id],
    ['message.created', direct.id],
  ]);
  assert.equal(first.body.changes[2].message.toMe, true);
  assert.ok(!JSON.stringify(first.body).includes(secret.id), 'no private page, not even its id');
  assert.equal(first.body.more, false);

  // Nothing new: nothing again.
  const again = await get(`/changes?cursor=${first.body.cursor}`);
  assert.deepEqual(again.body.changes, []);

  // A shared page deleted, and one archived, are reported gone; a deleted private one is not.
  await store.deleteResource(maya.id, plan.id);
  const notes = await store.createResource(maya.id, { spaceId: launch.id, kind: 'doc', body: 'n' });
  await tick();
  await store.updateResource(maya.id, notes.id, { archived: true });
  await store.deleteResource(maya.id, secret.id);
  const gone = await get(`/changes?cursor=${again.body.cursor}`);
  assert.deepEqual(
    gone.body.changes.map((c: any) => [c.type, c.page.id]),
    [
      ['page.removed', plan.id],
      ['page.removed', notes.id],
    ],
  );
});

test('changes: small pages page through everything without gaps, even at the same moment', async () => {
  const { store, maya, general, get } = await setup();
  const since = new Date(Date.now() - 1000).toISOString();
  const sent = [];
  for (let i = 0; i < 7; i++)
    sent.push((await store.postMessage(maya.id, { conversationId: general.id, text: `m${i}` })).id);
  const got: string[] = [];
  let page = await get(`/changes?since=${encodeURIComponent(since)}&limit=2`);
  for (let i = 0; i < 20; i++) {
    got.push(
      ...page.body.changes
        .filter((c: any) => c.type === 'message.created' && c.message.author?.name === 'Maya')
        .map((c: any) => c.message.id),
    );
    if (!page.body.more) break;
    page = await get(`/changes?cursor=${page.body.cursor}&limit=2`);
  }
  assert.equal(page.body.more, false, 'it reaches the end');
  assert.deepEqual(got.sort(), [...sent].sort());
  assert.equal(new Set(got).size, sent.length, 'none twice');
  assert.equal((await get('/changes?cursor=not-ours')).status, 400);
  assert.equal((await get('/changes?since=whenever')).status, 400);
});

test('changes: with wait, an empty answer is held until something it can see happens', async () => {
  const { store, maya, sam, general, elsewhere, get, tick } = await setup();
  const start = await get('/changes');
  await tick();

  // Nothing new: held open, and answered as soon as Maya says something.
  const t0 = Date.now();
  const pending = get(`/changes?cursor=${start.body.cursor}&wait=10`);
  await new Promise((r) => setTimeout(r, 150));
  // Something it can't see stirs the store but doesn't end the wait.
  await store.postMessage(sam.id, { conversationId: elsewhere.id, text: 'not yours' });
  await new Promise((r) => setTimeout(r, 150));
  const hello = await store.postMessage(maya.id, { conversationId: general.id, text: 'Morning' });
  const answer = await pending;
  assert.equal(answer.status, 200);
  assert.deepEqual(
    answer.body.changes.map((c: any) => c.message?.id),
    [hello.id],
  );
  assert.ok(Date.now() - t0 >= 250, 'it waited');
  assert.ok(Date.now() - t0 < 5000, 'and answered on the message, not at the end of the wait');

  // With nothing at all, it answers empty once the time is up, cursor unchanged.
  const quiet = Date.now();
  const empty = await get(`/changes?cursor=${answer.body.cursor}&wait=1`);
  assert.deepEqual(empty.body.changes, []);
  assert.equal(empty.body.cursor, answer.body.cursor);
  assert.ok(Date.now() - quiet >= 900);

  // Something already waiting is answered straight away; a long wait is cut to 30 seconds.
  await store.postMessage(maya.id, { conversationId: general.id, text: 'Again' });
  const fast = Date.now();
  const ready = await get(`/changes?cursor=${answer.body.cursor}&wait=999`);
  assert.equal(ready.body.changes.length, 1);
  assert.ok(Date.now() - fast < 2000);
});

test('changes: a seat holds at most four answers open at once', async () => {
  const { get } = await setup();
  const start = await get('/changes');
  const held = [1, 2, 3, 4].map(() => get(`/changes?cursor=${start.body.cursor}&wait=2`));
  await new Promise((r) => setTimeout(r, 200));
  const t0 = Date.now();
  const fifth = await get(`/changes?cursor=${start.body.cursor}&wait=2`);
  assert.deepEqual(fifth.body.changes, []);
  assert.ok(Date.now() - t0 < 1000, 'the fifth answers at once');
  await Promise.all(held);
});

test('changes: waiting with no cursor starts when asked, not when it reads again', async () => {
  const { store, maya, sam, general, elsewhere, get } = await setup();
  const pending = get('/changes?wait=10');
  await new Promise((r) => setTimeout(r, 150));
  // Stirs the store, so it reads again before Maya speaks.
  await store.postMessage(sam.id, { conversationId: elsewhere.id, text: 'not yours' });
  await new Promise((r) => setTimeout(r, 150));
  const hello = await store.postMessage(maya.id, { conversationId: general.id, text: 'Morning' });
  const answer = await pending;
  assert.deepEqual(
    answer.body.changes.map((c: any) => c.message?.id),
    [hello.id],
  );
});
