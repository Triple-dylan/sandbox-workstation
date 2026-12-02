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
  const { seat, token } = await seats.create(dylan.id, { name: 'Hermes', spaceId: launch.id });
  const snap = (userId: string) =>
    store.snapshot(userId, [], { id: scriptedRuntime.id, label: scriptedRuntime.label });
  const general = (await snap(dylan.id)).conversations.find(
    (c) => c.kind === 'channel' && c.spaceId === launch.id,
  )!;
  const call = async (method: string, path: string, data?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${token.token}`, 'content-type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  return { app, store, dylan, maya, sam, launch, other, seat, snap, general, call };
}

test('api writes: it speaks in chats as itself, never in ones it cannot read', async () => {
  const { store, maya, launch, seat, snap, general, call } = await setup();
  const ask = await store.postMessage(maya.id, {
    conversationId: general.id,
    text: '@Hermes summarise the plan?',
    addressedTo: seat.agent.id,
  });
  const said = await call('POST', `/chats/${general.id}/messages`, {
    text: 'Three steps left.',
    replyTo: ask.id,
  });
  assert.equal(said.status, 200);
  assert.equal(said.body.author.name, 'Hermes');
  assert.equal(said.body.replyTo, ask.id);
  const seen = (await snap(maya.id)).messages.find((m) => m.id === said.body.id)!;
  assert.equal(seen.authorId, seat.agent.id, 'teammates see it from the seat');
  assert.equal((await call('POST', `/chats/${general.id}/messages`, { text: '  ' })).status, 400);
  const draft = await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'doc',
    body: 'Draft',
    visibility: 'private',
  });
  const hidden = await store.openDiscussion(maya.id, draft.id);
  assert.equal((await call('POST', `/chats/${hidden.id}/messages`, { text: 'hi' })).status, 403);
});

test('api writes: without edit access its changes are suggestions a person accepts', async () => {
  const { app, store, maya, launch, seat, general, call } = await setup();
  assert.equal(
    (await app.seats.seat(seat.agent.id)).directEdits,
    false,
    'off until its owner says',
  );
  const plan = await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Plan',
    body: 'Ship Friday',
  });
  const edit = await call('PATCH', `/pages/${plan.id}`, { body: 'Ship Monday' });
  assert.equal(edit.status, 202);
  assert.equal(edit.body.suggested, true);
  assert.equal((await store.resource(plan.id))!.body, 'Ship Friday', 'nothing changes yet');
  // It waits in the page's discussion, where Maya accepts it like any agent's suggestion.
  assert.equal(edit.body.chatId, (await store.openDiscussion(maya.id, plan.id)).id);
  assert.equal(
    (await call('GET', `/suggestions/${edit.body.suggestionId}`)).body.status,
    'waiting',
  );
  await store.decideApproval(maya.id, edit.body.suggestionId, 'approved');
  assert.equal((await store.resource(plan.id))!.body, 'Ship Monday');
  const status = (await call('GET', `/suggestions/${edit.body.suggestionId}`)).body;
  assert.equal(status.status, 'approved');
  assert.equal(status.decidedBy.name, 'Maya');
  assert.equal((await call('PATCH', `/pages/${plan.id}`, { title: 'Renamed' })).status, 403);

  const sheet = await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'sheet',
    body: JSON.stringify({ rows: [['Item', 'Cost']] }),
  });
  const cells = await call('POST', `/pages/${sheet.id}/cells`, {
    edits: [{ row: 1, col: 1, value: '12' }],
  });
  assert.equal(cells.status, 202);
  await store.decideApproval(maya.id, cells.body.suggestionId, 'approved');
  assert.equal(JSON.parse((await store.resource(sheet.id))!.body).rows[1][1], '12');

  // A shared page is suggested in the workspace's main chat; its own private page is just made.
  const page = await call('POST', `/spaces/${launch.id}/pages`, { title: 'Notes', body: 'Hi' });
  assert.equal(page.status, 202);
  assert.equal(page.body.chatId, general.id);
  const mine = await call('POST', `/spaces/${launch.id}/pages`, {
    title: 'Scratch',
    body: 'a',
    visibility: 'private',
  });
  assert.equal(mine.status, 200);
  assert.equal((await call('PATCH', `/pages/${mine.body.id}`, { body: 'b' })).status, 200);
  assert.equal((await store.resource(mine.body.id))!.body, 'b');
  // Nobody else reads its suggestions.
  assert.equal((await call('GET', `/suggestions/nope`)).status, 403);
});

test('api writes: with edit access it makes and edits docs and sheets where it is a member', async () => {
  const { app, store, dylan, maya, launch, other, seat, snap, call } = await setup();
  await app.seats.setDirectEdits(dylan.id, seat.agent.id, true);
  await assert.rejects(app.seats.setDirectEdits(maya.id, seat.agent.id, false), /Not available/);
  const made = await call('POST', `/spaces/${launch.id}/pages`, {
    title: 'Release notes',
    body: '# Release notes\n\n- Seats',
  });
  assert.equal(made.status, 200);
  assert.equal(made.body.kind, 'doc');
  assert.equal(made.body.visibility, 'space');
  assert.ok(await store.canReadResource(maya.id, (await store.resource(made.body.id))!));
  const scratch = await call('POST', `/spaces/${launch.id}/pages`, {
    title: 'Scratch',
    body: 'mine',
    visibility: 'private',
  });
  assert.equal(
    await store.canReadResource(maya.id, (await store.resource(scratch.body.id))!),
    false,
  );
  assert.equal((await call('POST', `/spaces/${other.id}/pages`, { title: 'x' })).status, 403);

  const plan = await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'doc',
    body: 'Old',
  });
  const edited = await call('PATCH', `/pages/${plan.id}`, { body: 'New', title: 'Plan v2' });
  assert.equal(edited.status, 200);
  assert.equal((await store.resource(plan.id))!.body, 'New');
  assert.equal((await store.resource(plan.id))!.title, 'Plan v2');
  assert.equal((await store.resource(plan.id))!.updatedBy, seat.agent.id);
  assert.equal((await call('PATCH', `/pages/${plan.id}`, {})).status, 400);

  const sheet = await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'sheet',
    body: JSON.stringify({ rows: [['Item', 'Cost']] }),
  });
  assert.equal((await call('PATCH', `/pages/${sheet.id}`, { body: '{}' })).status, 400);
  const cells = await call('POST', `/pages/${sheet.id}/cells`, {
    edits: [
      { row: 1, col: 0, value: 'Domain' },
      { row: 1, col: 1, value: '12' },
    ],
  });
  assert.equal(cells.status, 200);
  assert.deepEqual(JSON.parse((await store.resource(sheet.id))!.body).rows, [
    ['Item', 'Cost'],
    ['Domain', '12'],
  ]);
  assert.equal((await call('POST', `/pages/${plan.id}/cells`, { edits: [] })).status, 400);

  // Not someone's private page, and not the page the workspace's own agent keeps.
  const secret = await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'doc',
    body: 's',
    visibility: 'private',
  });
  assert.equal((await call('PATCH', `/pages/${secret.id}`, { body: 'x' })).status, 403);
  const about = (await snap(maya.id)).resources.find(
    (r) => r.spaceId === launch.id && r.role === 'orientation',
  )!;
  assert.equal((await call('PATCH', `/pages/${about.id}`, { body: 'x' })).status, 403);
});

test('api writes: a looping agent is slowed down; its reads are not', async () => {
  const { general, call } = await setup();
  let last = 0;
  for (let i = 0; i < 61; i++)
    last = (await call('POST', `/chats/${general.id}/messages`, { text: `n${i}` })).status;
  assert.equal(last, 429);
  assert.equal((await call('GET', '/me')).status, 200);
});

test('api writes: a page carries a link name and fields, changed only with edit access', async () => {
  const { app, store, dylan, maya, launch, seat, call } = await setup();
  const plan = await store.createResource(maya.id, { spaceId: launch.id, kind: 'doc', body: 'x' });
  // Without edit access, fields can't be suggested: it says why.
  const refused = await call('PATCH', `/pages/${plan.id}`, { fields: [['status', 'active']] });
  assert.equal(refused.status, 403);
  assert.match(refused.body.error, /name or fields/);

  await app.seats.setDirectEdits(dylan.id, seat.agent.id, true);
  const made = await call('POST', `/spaces/${launch.id}/pages`, {
    title: 'Lucas',
    body: 'Brother.',
    name: 'lucas',
    fields: [
      ['type', 'person'],
      ['status', 'active'],
    ],
  });
  assert.equal(made.status, 200);
  assert.equal(made.body.name, 'lucas');
  assert.deepEqual(made.body.fields, [
    ['type', 'person'],
    ['status', 'active'],
  ]);
  const edited = await call('PATCH', `/pages/${made.body.id}`, {
    fields: [['status', 'away']],
    baseUpdatedAt: made.body.updatedAt,
  });
  assert.equal(edited.status, 200);
  assert.deepEqual(edited.body.fields, [['status', 'away']]);
  assert.equal(edited.body.name, 'lucas', 'the name stays when only fields change');
  const listed = await call('GET', `/spaces/${launch.id}/pages`);
  assert.deepEqual(listed.body.find((p: any) => p.id === made.body.id).fields, [
    ['status', 'away'],
  ]);
  // Sent unchanged, nothing is saved again.
  const same = await call('PATCH', `/pages/${made.body.id}`, { fields: [['status', 'away']] });
  assert.equal(same.body.updatedAt, edited.body.updatedAt);
  // A field name that a Markdown header couldn't hold is refused.
  const bad = await call('PATCH', `/pages/${made.body.id}`, { fields: [['two words', 'x']] });
  assert.equal(bad.status, 400);
  // Cleared: no name, no fields.
  const cleared = await call('PATCH', `/pages/${made.body.id}`, { name: null, fields: [] });
  assert.equal(cleared.body.name, null);
  assert.deepEqual(cleared.body.fields, []);
  assert.equal((await store.resource(made.body.id))!.name, undefined);
});
