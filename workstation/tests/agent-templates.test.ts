import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import { AGENT_TEMPLATES, agentTemplate } from '../shared/agentTemplates.ts';
import { AGENT_FORMS } from '../shared/types.ts';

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
  const launch = await store.createProject(dylan.id, 'Launch');
  await store.addMember(dylan.id, launch.id, maya.id);
  return { store, dylan, maya, launch };
}

test('templates: each is complete and uses only settings agents already have', () => {
  const ids = new Set<string>();
  for (const t of AGENT_TEMPLATES) {
    assert.ok(!ids.has(t.id), `${t.id} is listed once`);
    ids.add(t.id);
    assert.ok(t.name.length > 0 && t.name.length <= 40, `${t.id} has a short name`);
    // A role shows under the name only when the name doesn't already say what it does.
    assert.ok(t.role !== '' && t.role !== t.name, `${t.id} shows no empty or repeated role`);
    assert.ok(t.purpose.length <= 300 && t.instructions.length <= 4000);
    assert.ok((AGENT_FORMS as readonly string[]).includes(t.form));
    assert.ok(['ask', 'small', 'plan'].includes(t.approvals));
    assert.ok(t.skills.length > 0);
    for (const k of t.skills) assert.ok(k.name.length <= 60 && k.description && k.body);
  }
});

test('templates: a workspace agent made from one gets its instructions, approvals, look and skills', async () => {
  const { store, dylan, maya, launch } = await setup();
  const researcher = agentTemplate('researcher')!;
  const agent = await store.newAgent(dylan.id, {
    name: 'Researcher',
    purpose: researcher.purpose,
    spaceId: launch.id,
    template: 'researcher',
  });
  assert.equal(agent.instructions, researcher.instructions);
  assert.equal(agent.approvals, researcher.approvals);
  assert.equal(agent.character?.form, researcher.form);
  const skills = await store.skillsOf(agent.id);
  assert.deepEqual(skills.map((k) => k.name).sort(), researcher.skills.map((k) => k.name).sort());
  // The skills are the workspace's, so everyone in it sees and can reuse them.
  assert.ok(skills.every((k) => k.spaceId === launch.id));
  const mayaSees = await store.snapshot(maya.id, [], { id: 'x', label: 'x' });
  assert.ok(mayaSees.skills.some((k) => k.name === 'Research brief'));
});

test('templates: a second agent from the same template reuses the skills instead of copying them', async () => {
  const { store, dylan, launch } = await setup();
  const first = await store.newAgent(dylan.id, {
    name: 'Editor',
    spaceId: launch.id,
    template: 'editor',
  });
  const second = await store.newAgent(dylan.id, {
    name: 'Second editor',
    spaceId: launch.id,
    template: 'editor',
  });
  const a = (await store.skillsOf(first.id)).map((k) => k.id).sort();
  const b = (await store.skillsOf(second.id)).map((k) => k.id).sort();
  assert.deepEqual(a, b);
  const snap = await store.snapshot(dylan.id, [], { id: 'x', label: 'x' });
  assert.equal(snap.skills.filter((k) => k.name === 'Tighten a draft').length, 1);
});

test('templates: typed instructions win, a personal agent keeps its skills private, and an unknown template is refused', async () => {
  const { store, dylan, maya, launch } = await setup();
  const mine = await store.newAgent(dylan.id, {
    name: 'My analyst',
    instructions: 'Only the Q1 budget.',
    template: 'analyst',
  });
  assert.equal(mine.instructions, 'Only the Q1 budget.');
  assert.equal(mine.role, 'personal');
  const skills = await store.skillsOf(mine.id);
  assert.ok(skills.length > 0 && skills.every((k) => k.spaceId !== launch.id));
  const mayaSees = await store.snapshot(maya.id, [], { id: 'x', label: 'x' });
  assert.ok(!mayaSees.skills.some((k) => k.name === 'Explain this number'));
  await assert.rejects(
    store.newAgent(dylan.id, { name: 'X', spaceId: launch.id, template: 'nope' }),
    /No such template/,
  );
});

test('templates: an agent made without one is unchanged', async () => {
  const { store, dylan, launch } = await setup();
  const plain = await store.newAgent(dylan.id, { name: 'Plain', spaceId: launch.id });
  assert.equal(plain.instructions, '');
  assert.deepEqual(await store.skillsOf(plain.id), []);
});
