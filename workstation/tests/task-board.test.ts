// A project page's task board: cards placed by dragging, added in any column, linked to a page,
// and moved or added by outside agents through the same store checks as people.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import type { Id } from '../shared/types.ts';

const opened: Awaited<ReturnType<typeof createApp>>[] = [];
afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

async function setup() {
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
    maintenanceDelayMs: 5,
  });
  opened.push(app);
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const { store, seats } = app;
  const dylan = await store.createHuman('Dylan');
  const maya = await store.createHuman('Maya');
  const sam = await store.createHuman('Sam');
  const launch = await store.createProject(dylan.id, 'Launch');
  await store.addMember(dylan.id, launch.id, maya.id);
  const board = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'project',
    title: 'Launch week',
    body: '',
  });
  const titles = async () => (await store.goalsOn(board.id)).map((g) => `${g.status}:${g.title}`);
  return { app, base, store, seats, dylan, maya, sam, launch, board, titles };
}

test('a card dropped in a column takes its place there, and the order stays clean', async () => {
  const { store, dylan, maya, launch, board, titles } = await setup();
  const add = (title: string) =>
    store.createGoal(dylan.id, { spaceId: launch.id, resourceId: board.id, title });
  const a = await add('A');
  const b = await add('B');
  const c = await add('C');
  const d = await add('D');

  // Dropped into Doing at the end of the column (no card after it).
  await store.updateGoal(maya.id, c.id, { status: 'doing', beforeId: null });
  // Dropped before A in To do.
  await store.updateGoal(maya.id, d.id, { status: 'todo', beforeId: a.id });
  assert.deepEqual(await titles(), ['todo:D', 'todo:A', 'todo:B', 'doing:C']);
  // Dropped before C in Doing.
  await store.updateGoal(dylan.id, b.id, { status: 'doing', beforeId: c.id });
  assert.deepEqual(await titles(), ['todo:D', 'todo:A', 'doing:B', 'doing:C']);
  assert.deepEqual(
    (await store.goalsOn(board.id)).map((g) => g.position),
    [1, 2, 3, 4],
  );
  // A goal that is not on this page is not somewhere to go: it goes to the end.
  const plan = await store.createGoal(dylan.id, { spaceId: launch.id, title: 'A plan step' });
  await store.updateGoal(dylan.id, d.id, { beforeId: plan.id });
  assert.deepEqual(await titles(), ['todo:A', 'doing:B', 'doing:C', 'todo:D']);
  // Without beforeId, a change leaves the order alone.
  await store.updateGoal(dylan.id, a.id, { status: 'done' });
  assert.deepEqual(await titles(), ['done:A', 'doing:B', 'doing:C', 'todo:D']);
});

test('a card added in a column starts with that column filled in', async () => {
  const { store, dylan, maya, sam, launch, board } = await setup();
  const initiative = await store.createInitiative(dylan.id, { spaceId: launch.id, title: 'Grow' });
  const made = await store.createGoal(dylan.id, {
    spaceId: launch.id,
    resourceId: board.id,
    title: 'Book the webinars',
    status: 'doing',
    ownerId: maya.id,
    due: '2027-06-06',
    initiativeId: initiative.id,
  });
  assert.equal(made.status, 'doing');
  assert.equal(made.ownerId, maya.id);
  assert.equal(made.due, '2027-06-06');
  assert.equal(made.initiativeId, initiative.id);
  // Someone outside the space is not an owner here; the task is still made.
  const stray = await store.createGoal(dylan.id, {
    spaceId: launch.id,
    resourceId: board.id,
    title: 'Ask Sam',
    ownerId: sam.id,
  });
  assert.equal(stray.ownerId, null);
});

test('a task links to a page its person can open, in the same space', async () => {
  const { store, dylan, maya, launch, board } = await setup();
  const brief = await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Brief',
    body: '',
  });
  const mayaPrivate = await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Maya only',
    body: '',
    visibility: 'private',
  });
  const other = await store.createProject(dylan.id, 'Other');
  const away = await store.createResource(dylan.id, {
    spaceId: other.id,
    kind: 'doc',
    title: 'Elsewhere',
    body: '',
  });
  const canvas = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'canvas',
    title: 'Board',
    body: '',
  });
  const sticky = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'sticky',
    body: 'note',
    parentId: canvas.id,
  });
  const task = await store.createGoal(dylan.id, {
    spaceId: launch.id,
    resourceId: board.id,
    title: 'Write it',
    linkId: brief.id,
  });
  assert.equal(task.linkId, brief.id);
  const linkTo = async (linkId: Id | null) =>
    (await store.updateGoal(dylan.id, task.id, { linkId })).linkId;
  assert.equal(await linkTo(mayaPrivate.id), null, 'a page Dylan cannot open is not linked');
  assert.equal(await linkTo(away.id), null, 'a page in another space is not linked');
  assert.equal(await linkTo(sticky.id), null, 'a canvas piece is not a page');
  assert.equal(await linkTo(canvas.id), canvas.id);
  // Other changes keep the link.
  assert.equal((await store.updateGoal(maya.id, task.id, { status: 'doing' })).linkId, canvas.id);
  assert.equal(await linkTo(null), null);
});

test('board moves go through the page check, and reach everyone live', async () => {
  const { app, store, dylan, maya, sam, launch, board } = await setup();
  const mine = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'project',
    title: 'My board',
    body: '',
    visibility: 'private',
  });
  const hidden = await store.createGoal(dylan.id, {
    spaceId: launch.id,
    resourceId: mine.id,
    title: 'Private task',
  });
  await assert.rejects(store.updateGoal(maya.id, hidden.id, { status: 'doing', beforeId: null }));
  await assert.rejects(
    store.createGoal(sam.id, { spaceId: launch.id, resourceId: board.id, title: 'x' }),
  );
  // The change goes out as the space's small lists, which carry goals.
  const seen: unknown[] = [];
  const off = app.store.onChange((event) => seen.push(event));
  const task = await store.createGoal(maya.id, {
    spaceId: launch.id,
    resourceId: board.id,
    title: 'Shared task',
  });
  await store.updateGoal(maya.id, task.id, { status: 'done', beforeId: null });
  off();
  assert.ok(
    seen.some((e: any) => e.touched?.partsIn?.includes(launch.id)),
    JSON.stringify(seen),
  );
});

test('mcp: an outside agent adds and moves tasks, as suggestions until it has edit access', async () => {
  const { base, store, seats, dylan, maya, launch, board, titles } = await setup();
  const { seat, token } = await seats.create(dylan.id, { name: 'Codex', spaceId: launch.id });
  let n = 0;
  const call = async (name: string, args: unknown) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: ++n,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    const body = await res.json();
    const text = body.result.content[0].text as string;
    return {
      isError: body.result.isError as boolean,
      text,
      data: body.result.isError ? null : JSON.parse(text),
    };
  };

  // Without edit access: a suggestion a person accepts, which then adds the task.
  const asked = await call('add_task', { page_id: board.id, title: 'Draft the FAQ' });
  assert.equal(asked.data.suggested, true, asked.text);
  assert.deepEqual(await titles(), []);
  await store.decideApproval(dylan.id, asked.data.suggestionId, 'approved');
  assert.deepEqual(await titles(), ['todo:Draft the FAQ']);
  const faq = (await store.goalsOn(board.id))[0];

  const move = await call('move_task', { task_id: faq.id, status: 'doing' });
  assert.equal(move.data.suggested, true, move.text);
  await store.decideApproval(maya.id, move.data.suggestionId, 'approved');
  assert.deepEqual(await titles(), ['doing:Draft the FAQ']);

  // With edit access from its owner: at once, under its own name.
  await seats.setDirectEdits(dylan.id, seat.agent.id, true);
  const added = await call('add_task', {
    page_id: board.id,
    title: 'Ship the FAQ',
    status: 'doing',
    owner: 'maya',
    due: '2027-06-08',
  });
  assert.equal(added.data.added, true, added.text);
  assert.deepEqual(added.data.task, {
    id: added.data.task.id,
    task: 'Ship the FAQ',
    status: 'doing',
    owner: 'Maya',
    due: '2027-06-08',
  });
  assert.equal((await store.goalsOn(board.id)).at(-1)!.createdBy, seat.agent.id);
  const moved = await call('move_task', { task_id: added.data.task.id, status: 'To do' });
  assert.equal(moved.data.task.status, 'todo', moved.text);

  // The same checks as anyone's: no column it made up, no person who is not there, no task it cannot see.
  assert.equal((await call('move_task', { task_id: faq.id, status: 'blocked' })).isError, true);
  assert.equal(
    (await call('add_task', { page_id: board.id, title: 'x', owner: 'Nobody' })).isError,
    true,
  );
  const hidden = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'project',
    title: 'Mine',
    body: '',
    visibility: 'private',
  });
  const secret = await store.createGoal(dylan.id, {
    spaceId: launch.id,
    resourceId: hidden.id,
    title: 'Secret',
  });
  assert.equal((await call('move_task', { task_id: secret.id, status: 'done' })).isError, true);
  assert.equal((await call('add_task', { page_id: hidden.id, title: 'x' })).isError, true);
});
