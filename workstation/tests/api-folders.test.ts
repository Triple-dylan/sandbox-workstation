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
  const sam = await store.createHuman('Sam');
  const launch = await store.createProject(dylan.id, 'Launch');
  const other = await store.createProject(sam.id, 'Other');
  const { seat, token } = await seats.create(dylan.id, { name: 'Mimir', spaceId: launch.id });
  const call = async (method: string, path: string, data?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${token.token}`, 'content-type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  return { app, store, seats, dylan, sam, launch, other, seat, call };
}

test('api folders: it lists folders it can see and makes them only with edit access', async () => {
  const { store, seats, dylan, sam, launch, other, seat, call } = await setup();
  const people = await store.createFolder(dylan.id, { spaceId: launch.id, title: 'People' });
  await store.createFolder(sam.id, { spaceId: other.id, title: 'Not yours' });
  const listed = await call('GET', `/spaces/${launch.id}/folders`);
  assert.equal(listed.status, 200);
  assert.deepEqual(
    listed.body.map((f: any) => [f.title, f.parentId]),
    [['People', null]],
  );
  assert.equal((await call('GET', `/spaces/${other.id}/folders`)).status, 403);

  const refused = await call('POST', `/spaces/${launch.id}/folders`, { title: 'Family' });
  assert.equal(refused.status, 403);
  assert.match(refused.body.error, /edit access/);

  await seats.setDirectEdits(dylan.id, seat.agent.id, true);
  const family = await call('POST', `/spaces/${launch.id}/folders`, {
    title: 'Family',
    parentId: people.id,
  });
  assert.equal(family.status, 200);
  assert.equal(family.body.parentId, people.id);
  assert.equal((await store.resource(family.body.id))!.kind, 'folder');
  const elsewhere = await call('POST', `/spaces/${launch.id}/folders`, {
    title: 'Sneaky',
    parentId: (await store.createFolder(sam.id, { spaceId: other.id, title: 'X' })).id,
  });
  assert.equal(elsewhere.status, 400);
});

test('api folders: docs are made in a folder and moved or archived with edit access', async () => {
  const { store, seats, dylan, launch, seat, call } = await setup();
  const people = await store.createFolder(dylan.id, { spaceId: launch.id, title: 'People' });
  const notes = await store.createFolder(dylan.id, { spaceId: launch.id, title: 'Notes' });

  // Its own private doc goes straight into the folder, even without edit access.
  const mine = await call('POST', `/spaces/${launch.id}/pages`, {
    title: 'Scratch',
    body: 'hi',
    visibility: 'private',
    parentId: notes.id,
  });
  assert.equal(mine.status, 200);
  assert.equal(mine.body.parentId, notes.id);
  assert.equal(
    (await call('POST', `/spaces/${launch.id}/pages`, { title: 'X', parentId: 'nope' })).status,
    400,
  );

  const page = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Samye',
    body: 'Grandma.',
  });
  const noMove = await call('PATCH', `/pages/${page.id}`, { parentId: people.id });
  assert.equal(noMove.status, 403);
  assert.equal((await call('PATCH', `/pages/${page.id}`, { archived: true })).status, 403);

  await seats.setDirectEdits(dylan.id, seat.agent.id, true);
  const made = await call('POST', `/spaces/${launch.id}/pages`, {
    title: 'Lucas',
    body: 'Brother.',
    parentId: people.id,
  });
  assert.equal(made.status, 200);
  assert.equal(made.body.parentId, people.id);

  const moved = await call('PATCH', `/pages/${page.id}`, { parentId: people.id });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.parentId, people.id);
  const top = await call('PATCH', `/pages/${page.id}`, { parentId: null });
  assert.equal(top.body.parentId, null);

  const archived = await call('PATCH', `/pages/${made.body.id}`, { archived: true });
  assert.deepEqual(archived.body, { id: made.body.id, archived: true });
  assert.equal((await store.resource(made.body.id))!.archived, true);
  const pages = await call('GET', `/spaces/${launch.id}/pages`);
  assert.ok(!pages.body.some((p: any) => p.id === made.body.id));
});

test('api folders: an edit from an out-of-date copy changes nothing and gets the page back', async () => {
  const { store, seats, dylan, launch, seat, call } = await setup();
  await seats.setDirectEdits(dylan.id, seat.agent.id, true);
  const page = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Plan',
    body: 'one',
  });
  const read = await call('GET', `/pages/${page.id}`);
  await new Promise((r) => setTimeout(r, 5));
  await store.updateResource(dylan.id, page.id, { body: 'two' });

  const stale = await call('PATCH', `/pages/${page.id}`, {
    body: 'three',
    baseUpdatedAt: read.body.updatedAt,
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.page.body, 'two');
  assert.equal((await store.resource(page.id))!.body, 'two');

  const fresh = await call('PATCH', `/pages/${page.id}`, {
    body: 'three',
    baseUpdatedAt: stale.body.page.updatedAt,
  });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.body.body, 'three');

  // The store holds the line too, for a change that slips in between the read and the write.
  await assert.rejects(
    store.updateResource(dylan.id, page.id, { body: 'four' }, { ifUpdatedAt: read.body.updatedAt }),
    /changed since/,
  );
});
