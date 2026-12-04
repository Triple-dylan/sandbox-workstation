// Agents read a space's initiatives and a page's goals, and suggest goals and changes a person accepts.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import { testDatabase } from './postgres-helper.ts';
import { goalProblem, type CheckContext } from '../server/agents/checks.ts';
import { readResult, taskPrompt } from '../server/agents/prompt.ts';
import type { AgentResult, AgentRuntime, AgentTask } from '../server/agents/runtime.ts';

const opened: Awaited<ReturnType<typeof createApp>>[] = [];
afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

async function setup(answer: (task: AgentTask) => AgentResult) {
  const seen: AgentTask[] = [];
  const runtime: AgentRuntime = {
    id: 'probe',
    label: 'Probe',
    async run(task) {
      if (task.kind === 'maintenance') return {};
      seen.push(task);
      return answer(task);
    },
  };
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime,
    maintenanceDelayMs: 5,
  });
  opened.push(app);
  const { store, engine } = app;
  const dylan = await store.createHuman('Dylan');
  const maya = await store.createHuman('Maya');
  const project = await store.createProject(dylan.id, 'Launch');
  await store.addMember(dylan.id, project.id, maya.id);
  const snap = (userId: string) =>
    store.snapshot(userId, [], { id: runtime.id, label: runtime.label });
  const general = (await snap(dylan.id)).conversations.find(
    (c) => c.kind === 'channel' && c.spaceId === project.id,
  )!;
  const agent = (await store.projectAgent(project.id))!;
  return { store, engine, dylan, maya, project, general, agent, snap, seen };
}

test('an agent reads the initiatives, a page’s goals and a project’s tasks', async () => {
  const { store, engine, dylan, maya, project, general, agent, seen } = await setup(() => ({
    reply: 'ok',
  }));
  const signups = await store.createInitiative(dylan.id, {
    spaceId: project.id,
    title: '500 sign-ups',
    detail: 'By launch day',
  });
  const page = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'Campaign',
    body: 'Emails and posts.',
  });
  const goal = await store.createGoal(dylan.id, {
    spaceId: project.id,
    resourceId: page.id,
    title: 'Send the first email',
    initiativeId: signups.id,
  });
  await store.updateGoal(dylan.id, goal.id, { status: 'doing', ownerId: maya.id });
  const board = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'project',
    title: 'Launch week',
    body: 'Ship on Friday.',
  });
  await store.createGoal(dylan.id, {
    spaceId: project.id,
    resourceId: board.id,
    title: 'Book the venue',
  });

  await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: 'what is next?',
    addressedTo: agent.id,
    context: { resourceIds: [page.id, board.id], spaceId: project.id },
  });
  await engine.idle();
  const task = seen.at(-1)!;
  assert.deepEqual(task.context.initiatives, [
    {
      name: '500 sign-ups',
      detail: 'By launch day',
      owner: 'Dylan',
      due: null,
      status: 'active',
      goals: '0/1',
    },
  ]);
  const campaign = task.context.focus.find((f) => f.title === 'Campaign')!;
  assert.deepEqual(campaign.goals, [
    {
      goal: 'Send the first email',
      status: 'doing',
      owner: 'Maya',
      agent: null,
      due: null,
      initiative: '500 sign-ups',
    },
  ]);
  const week = task.context.focus.find((f) => f.title === 'Launch week')!;
  assert.equal(week.goals, undefined, 'a project lists its tasks in its body');
  assert.match(week.body, /Ship on Friday\.\n\nTasks:\n- \[todo\] Book the venue/);
  // Initiatives are standing context, kept with what rarely changes.
  const prompt = taskPrompt(task);
  assert.ok(prompt.indexOf('500 sign-ups') < prompt.indexOf('Task:\n'));
});

test('a private page’s goals stay out of what an agent is given unless it can open the page', async () => {
  const { store, engine, dylan, project, general, agent, seen } = await setup(() => ({
    reply: 'ok',
  }));
  const signups = await store.createInitiative(dylan.id, { spaceId: project.id, title: 'Grow' });
  const mine = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'My draft',
    body: '',
    visibility: 'private',
  });
  await store.createGoal(dylan.id, {
    spaceId: project.id,
    resourceId: mine.id,
    title: 'Secret goal',
    initiativeId: signups.id,
  });
  await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: 'how are we doing?',
    addressedTo: agent.id,
  });
  await engine.idle();
  assert.equal(seen.at(-1)!.context.initiatives[0].goals, '0/0');
  assert.ok(!JSON.stringify(seen.at(-1)).includes('Secret goal'));
});

test('an agent suggests a goal for a page and a new standing for one; a person accepts each', async () => {
  let next: AgentResult = { reply: 'ok' };
  const { store, engine, dylan, maya, project, general, agent, snap } = await setup(() => next);
  const page = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'Campaign',
    body: '',
  });
  next = {
    reply: 'Suggested a goal.',
    proposal: { kind: 'add-goal', title: 'Two posts a week', body: 'Campaign' },
  };
  const ask = await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: 'add a goal to the campaign',
    addressedTo: agent.id,
  });
  await engine.idle();
  let view = await snap(maya.id);
  let reply = view.messages.find((m) => m.authorId === agent.id && m.replyTo === ask.id)!;
  let approval = view.approvals.find((a) => a.id === reply.approvalId)!;
  assert.equal(approval.proposal.resourceId, page.id);
  assert.equal((await store.goalsOn(page.id)).length, 0, 'nothing changes before a yes');
  await store.decideApproval(maya.id, approval.id, 'approved');
  const [goal] = await store.goalsOn(page.id);
  assert.equal(goal.title, 'Two posts a week');

  next = {
    reply: 'Suggested marking it done.',
    proposal: { kind: 'set-goal', title: 'two posts a week', body: 'Done' },
  };
  const again = await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: 'we hit it',
    addressedTo: agent.id,
  });
  await engine.idle();
  view = await snap(dylan.id);
  reply = view.messages.find((m) => m.authorId === agent.id && m.replyTo === again.id)!;
  approval = view.approvals.find((a) => a.id === reply.approvalId)!;
  assert.equal(approval.proposal.goalId, goal.id);
  assert.equal(approval.proposal.body, 'done');
  await store.decideApproval(dylan.id, approval.id, 'approved');
  assert.equal((await store.goalsOn(page.id))[0].status, 'done');
  assert.equal((await store.goalsOn(page.id))[0].done, true);
});

test('goal suggestions are checked: a real page, a known goal and a standing that exists', () => {
  const ctx: CheckContext = {
    kind: 'ask',
    titles: new Set(['campaign']),
    editTarget: null,
    colleagues: [],
    sheets: new Set(),
    goals: new Set(['two posts a week']),
  };
  assert.equal(goalProblem({ kind: 'add-goal', title: 'x', body: 'Campaign' }, ctx), null);
  assert.ok(goalProblem({ kind: 'add-goal', title: 'x', body: 'Nowhere' }, ctx));
  assert.ok(goalProblem({ kind: 'add-goal', title: 'x', body: '' }, ctx));
  assert.equal(
    goalProblem({ kind: 'set-goal', title: 'Two posts a week', body: 'doing' }, ctx),
    null,
  );
  assert.ok(goalProblem({ kind: 'set-goal', title: 'Two posts a week', body: 'finished' }, ctx));
  assert.ok(goalProblem({ kind: 'set-goal', title: 'Something else', body: 'done' }, ctx));
  assert.equal(
    readResult({ reply: 'ok', proposal: { kind: 'set-goal', title: 'A', body: 'done' } }).proposal
      ?.kind,
    'set-goal',
  );
});

test('an outside agent reads goals and initiatives over MCP, only for pages it can open', async () => {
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
  const launch = await store.createProject(dylan.id, 'Launch');
  const { token } = await seats.create(dylan.id, { name: 'Codex', spaceId: launch.id });
  const grow = await store.createInitiative(dylan.id, { spaceId: launch.id, title: 'Grow' });
  const board = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'project',
    title: 'Launch week',
    body: '',
  });
  await store.createGoal(dylan.id, {
    spaceId: launch.id,
    resourceId: board.id,
    title: 'Book the venue',
    initiativeId: grow.id,
  });
  const mine = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'My draft',
    body: '',
    visibility: 'private',
  });
  await store.createGoal(dylan.id, { spaceId: launch.id, resourceId: mine.id, title: 'Secret' });
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token.token}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'goals', arguments: {} },
    }),
  });
  const body = await res.json();
  const [space] = JSON.parse(body.result.content[0].text);
  assert.equal(space.workspace.name, 'Launch');
  assert.deepEqual(
    space.initiatives.map((i: any) => [i.title, i.status]),
    [['Grow', 'active']],
  );
  assert.deepEqual(
    space.goals.map((g: any) => [g.goal, g.status, g.page?.title, g.initiative]),
    [['Book the venue', 'todo', 'Launch week', 'Grow']],
  );
});
