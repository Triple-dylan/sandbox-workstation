import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import { PURGE_AFTER_DAYS, purgeDeletedPages } from '../server/purge.ts';
import type { Sql } from '../server/sql/index.ts';
import { everyRow } from './db-helper.ts';

const opened: Awaited<ReturnType<typeof createApp>>[] = [];
afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

/** A search vector of the length the database keeps (512 numbers). */
const unit = () => {
  const v = new Float32Array(512);
  v[0] = 1;
  return v;
};
const DAY = 86_400_000;

async function setup() {
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
    maintenanceDelayMs: 5,
    env: {},
  });
  opened.push(app);
  const { store } = app;
  const dylan = await store.createHuman('Dylan');
  const maya = await store.createHuman('Maya');
  const launch = await store.createProject(dylan.id, 'Launch');
  await store.addMember(dylan.id, launch.id, maya.id);
  const snap = (userId: string) =>
    store.snapshot(userId, [], { id: scriptedRuntime.id, label: scriptedRuntime.label });
  const general = (await snap(dylan.id)).conversations.find(
    (c) => c.kind === 'channel' && c.spaceId === launch.id,
  )!;
  return { app, store, dylan, maya, launch, general, snap };
}

/** Every row anywhere that still holds one of these ids, as "table.column". */
async function leftovers(sql: Sql, ids: string[]) {
  const wanted = new Set(ids);
  const found: string[] = [];
  for (const [name, rows] of await everyRow(sql))
    for (const row of rows)
      for (const [column, value] of Object.entries(row))
        if (typeof value === 'string' && wanted.has(value)) found.push(`${name}.${column}`);
  return [...new Set(found)].sort();
}

/** Makes these deleted rows look as if they were deleted this many days ago. */
const ago = async (sql: Sql, ids: string[], days: number) => {
  const at = new Date(Date.now() - days * DAY).toISOString();
  for (const id of ids) await sql.run('update resources set updated_at = ? where id = ?', at, id);
};

test('purge pages: a deleted page stays through its grace period, then it and its history go', async () => {
  const { app, store, dylan, maya, launch, general, snap } = await setup();
  const page = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'doc',
    body: 'Plan\nA',
  });
  await store.updateResource(dylan.id, page.id, { body: 'Plan\nB' });
  await store.setGrant(dylan.id, page.id, maya.id, true);
  await store.setPin(dylan.id, general.id, page.id, true);
  const talk = await store.openDiscussion(dylan.id, page.id);
  const said = await store.postMessage(maya.id, {
    conversationId: talk.id,
    text: 'About the plan',
  });
  await store.toggleReaction(dylan.id, said.id, '👍');
  await store.markRead(dylan.id, talk.id);
  const agent = (await store.projectAgent(launch.id))!;
  await store.setWatch(dylan.id, agent.id, page.id, 'when it changes');
  await store.vectors.replace(page.id, 'stamp', [{ text: 'Plan', vector: unit() }]);
  await store.setDocState(page.id, new Uint8Array([1, 2, 3]));
  const kept = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'doc',
    body: 'Keep',
  });
  await app.engine.idle();

  await store.deleteResource(dylan.id, page.id);
  assert.deepEqual(await purgeDeletedPages(store.sql), [], 'not on the day it is deleted');
  await ago(store.sql, [page.id], PURGE_AFTER_DAYS - 1);
  assert.deepEqual(
    await purgeDeletedPages(store.sql),
    [],
    'nor a day before the grace period ends',
  );
  await store.restoreResource(dylan.id, page.id);
  assert.ok(
    (await snap(maya.id)).resources.some((r) => r.id === page.id),
    'so it can still be restored',
  );

  await store.deleteResource(dylan.id, page.id);
  await ago(store.sql, [page.id], PURGE_AFTER_DAYS);
  assert.deepEqual(await purgeDeletedPages(store.sql), [page.id]);
  assert.deepEqual(await leftovers(store.sql, [page.id, talk.id, said.id]), [], 'nothing names it');
  await assert.rejects(() => store.restoreResource(dylan.id, page.id), /Not available/);
  assert.ok(
    (await snap(maya.id)).resources.some((r) => r.id === kept.id),
    'live pages stay',
  );
  assert.ok((await snap(maya.id)).messages.some((m) => m.conversationId === general.id));
  assert.deepEqual(await purgeDeletedPages(store.sql), [], 'a second run finds nothing');
});

test('purge pages: arrows and cards that went with a page go too; a folder waits for what is in it', async () => {
  const { store, dylan, launch } = await setup();
  const canvas = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'canvas',
    body: '',
  });
  const piece = (body: string) =>
    store.createResource(dylan.id, {
      spaceId: launch.id,
      kind: 'sticky',
      body,
      parentId: canvas.id,
      placement: { x: 0, y: 0, width: 100, height: 100 },
    });
  const a = await piece('A');
  const b = await piece('B');
  const arrow = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'arrow',
    parentId: canvas.id,
    body: JSON.stringify({ from: a.id, to: b.id }),
  });
  await store.deleteResource(dylan.id, b.id);
  await ago(store.sql, [b.id, arrow.id], PURGE_AFTER_DAYS + 1);
  assert.deepEqual((await purgeDeletedPages(store.sql)).sort(), [arrow.id, b.id].sort());
  assert.ok(
    (await store.resource(a.id)) && (await store.resource(canvas.id)),
    'the rest of the canvas stays',
  );

  // A deleted folder that still has a live page in it is kept until that page is gone too.
  const folder = await store.createFolder(dylan.id, { spaceId: launch.id, title: 'Vendors' });
  const inside = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'doc',
    body: 'Quote',
    parentId: folder.id,
  });
  await store.deleteResource(dylan.id, folder.id);
  await ago(store.sql, [folder.id], PURGE_AFTER_DAYS + 1);
  assert.deepEqual(await purgeDeletedPages(store.sql), [], 'its page still points at it');
  await store.deleteResource(dylan.id, inside.id);
  assert.deepEqual(
    await purgeDeletedPages(store.sql),
    [],
    'nor while its page can still be restored',
  );
  await ago(store.sql, [inside.id], PURGE_AFTER_DAYS + 1);
  assert.deepEqual(
    (await purgeDeletedPages(store.sql)).sort(),
    [folder.id, inside.id].sort(),
    'then both',
  );
  assert.deepEqual(await leftovers(store.sql, [folder.id, inside.id]), []);
});

test('purge pages: pages in a deleted workspace wait for the workspace purge', async () => {
  const { store, dylan, launch } = await setup();
  const page = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'doc',
    body: 'Old',
  });
  await store.deleteResource(dylan.id, page.id);
  await ago(store.sql, [page.id], PURGE_AFTER_DAYS + 1);
  await store.deleteProject(dylan.id, launch.id, 'Launch');
  assert.deepEqual(await purgeDeletedPages(store.sql), []);
  assert.ok((await leftovers(store.sql, [page.id])).length > 0);
  assert.deepEqual(
    await purgeDeletedPages(store.sql, { afterDays: 0 }),
    [],
    'whatever the grace period',
  );
});
