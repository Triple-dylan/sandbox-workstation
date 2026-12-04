import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import { purgeDeletedPages } from '../server/purge.ts';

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
  const { store } = app;
  const dylan = await store.createHuman('Dylan');
  const maya = await store.createHuman('Maya');
  const sam = await store.createHuman('Sam');
  const project = await store.createProject(dylan.id, 'Launch');
  await store.addMember(dylan.id, project.id, maya.id);
  const snap = (userId: string) =>
    store.snapshot(userId, [], { id: scriptedRuntime.id, label: scriptedRuntime.label });
  const agent = (await store.projectAgent(project.id))!;
  return { app, store, dylan, maya, sam, project, agent, snap };
}

test('goals on a page are seen and changed only by people who can open the page', async () => {
  const { store, dylan, maya, project, snap } = await setup();
  const shared = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'Campaign',
    body: '',
  });
  const mine = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'My draft',
    body: '',
    visibility: 'private',
  });
  const open = await store.createGoal(maya.id, {
    spaceId: project.id,
    resourceId: shared.id,
    title: '500 sign-ups by launch',
  });
  assert.equal(open.resourceId, shared.id);
  assert.equal(open.status, 'todo');
  const hidden = await store.createGoal(dylan.id, {
    spaceId: project.id,
    resourceId: mine.id,
    title: 'Pick a headline',
  });

  // Maya sees the shared page's goal and not the private one; the plan holds neither.
  const seen = (await snap(maya.id)).goals.map((g) => g.title);
  assert.deepEqual(seen, ['500 sign-ups by launch']);
  assert.deepEqual((await snap(dylan.id)).goals.map((g) => g.title).sort(), [
    '500 sign-ups by launch',
    'Pick a headline',
  ]);
  assert.equal((await store.planOf(project.id)).length, 0);
  await assert.rejects(() => store.updateGoal(maya.id, hidden.id, { done: true }));
  await assert.rejects(() => store.deleteGoal(maya.id, hidden.id));
  await assert.rejects(() =>
    store.createGoal(maya.id, { spaceId: project.id, resourceId: mine.id, title: 'Sneak in' }),
  );

  // Opening the page to Maya opens its goals too.
  await store.setGrant(dylan.id, mine.id, maya.id, true);
  assert.equal((await snap(maya.id)).goals.length, 2);
  assert.equal((await store.goalsFor(maya.id, project.id)).length, 2);
});

test('a goal moves through to do, doing and done, and done stays in step', async () => {
  const { store, dylan, project } = await setup();
  const page = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'Plan',
    body: '',
  });
  const goal = await store.createGoal(dylan.id, {
    spaceId: project.id,
    resourceId: page.id,
    title: 'Write the brief',
  });
  const doing = await store.updateGoal(dylan.id, goal.id, { status: 'doing' });
  assert.deepEqual([doing.status, doing.done], ['doing', false]);
  const done = await store.updateGoal(dylan.id, goal.id, { done: true });
  assert.deepEqual([done.status, done.done], ['done', true]);
  const reopened = await store.updateGoal(dylan.id, goal.id, { done: false });
  assert.deepEqual([reopened.status, reopened.done], ['todo', false]);
  // A step in the plan keeps working as before.
  const step = await store.createGoal(dylan.id, { spaceId: project.id, title: 'Book the venue' });
  assert.equal(step.resourceId, null);
  assert.equal((await store.updateGoal(dylan.id, step.id, { done: true })).status, 'done');
});

test('goals keep their order among their own page, apart from the plan', async () => {
  const { store, dylan, project } = await setup();
  const page = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'Plan',
    body: '',
  });
  await store.createGoal(dylan.id, { spaceId: project.id, title: 'Step one' });
  const a = await store.createGoal(dylan.id, {
    spaceId: project.id,
    resourceId: page.id,
    title: 'A',
  });
  const b = await store.createGoal(dylan.id, {
    spaceId: project.id,
    resourceId: page.id,
    title: 'B',
  });
  await store.moveGoal(dylan.id, b.id, 'up');
  assert.deepEqual(
    (await store.goalsOn(page.id)).map((g) => g.title),
    ['B', 'A'],
  );
  // Moving the first goal on a page earlier does nothing, even with plan steps before it.
  await store.moveGoal(dylan.id, b.id, 'up');
  assert.deepEqual(
    (await store.goalsOn(page.id)).map((g) => g.id),
    [b.id, a.id],
  );
  assert.deepEqual(
    (await store.planOf(project.id)).map((g) => g.title),
    ['Step one'],
  );
});

test('initiatives are set for the whole space, by its people', async () => {
  const { store, dylan, maya, sam, project, agent, snap } = await setup();
  const launch = await store.createInitiative(dylan.id, {
    spaceId: project.id,
    title: 'Launch v1',
    detail: 'Public launch with 100 teams on it',
    due: '2027-03-31',
  });
  assert.deepEqual([launch.status, launch.ownerId, launch.due], ['active', dylan.id, '2027-03-31']);
  const hire = await store.createInitiative(maya.id, { spaceId: project.id, title: 'Hire' });
  assert.deepEqual(
    (await snap(maya.id)).initiatives.map((i) => i.title),
    ['Launch v1', 'Hire'],
  );
  assert.equal((await snap(sam.id)).initiatives.length, 0);
  await assert.rejects(() => store.createInitiative(sam.id, { spaceId: project.id, title: 'X' }));
  await assert.rejects(() => store.updateInitiative(sam.id, launch.id, { status: 'done' }));
  await assert.rejects(() =>
    store.createInitiative(agent.id, { spaceId: project.id, title: 'Agents do not set these' }),
  );

  await store.moveInitiative(maya.id, hire.id, 'up');
  assert.deepEqual(
    (await store.initiatives(project.id)).map((i) => i.title),
    ['Hire', 'Launch v1'],
  );
  const paused = await store.updateInitiative(maya.id, launch.id, {
    status: 'paused',
    ownerId: sam.id,
  });
  // Someone outside the space can't own it.
  assert.deepEqual([paused.status, paused.ownerId], ['paused', null]);

  // A goal can serve an initiative of its own space only.
  const other = await store.createProject(sam.id, 'Elsewhere');
  const theirs = await store.createInitiative(sam.id, { spaceId: other.id, title: 'Theirs' });
  const goal = await store.createGoal(dylan.id, {
    spaceId: project.id,
    title: 'Ship the beta',
    initiativeId: launch.id,
  });
  assert.equal(goal.initiativeId, launch.id);
  assert.equal(
    (await store.updateGoal(dylan.id, goal.id, { initiativeId: theirs.id })).initiativeId,
    null,
  );
  await store.updateGoal(dylan.id, goal.id, { initiativeId: launch.id });
  // Removing an initiative keeps its goals, no longer tied to it.
  await store.deleteInitiative(dylan.id, launch.id);
  assert.equal((await store.goals(project.id))[0].initiativeId, null);
  assert.deepEqual(
    (await store.initiatives(project.id)).map((i) => i.title),
    ['Hire'],
  );
});

test('a purged page takes its goals with it', async () => {
  const { store, dylan, project } = await setup();
  const page = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'Old',
    body: '',
  });
  await store.createGoal(dylan.id, { spaceId: project.id, resourceId: page.id, title: 'Gone' });
  await store.createGoal(dylan.id, { spaceId: project.id, title: 'Kept' });
  await store.deleteResource(dylan.id, page.id);
  await purgeDeletedPages(store.sql, { afterDays: 0, now: new Date(Date.now() + 1000) });
  assert.deepEqual(
    (await store.goals(project.id)).map((g) => g.title),
    ['Kept'],
  );
});
