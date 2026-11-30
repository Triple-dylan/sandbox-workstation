import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import { PURGE_AFTER_DAYS, purgeAfterDays, purgeDeletedWorkspaces } from '../server/purge.ts';
import type { Sql } from '../server/sql/index.ts';
import { count, everyRow } from './db-helper.ts';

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
  const keep = await store.createProject(maya.id, 'Keep');
  await store.addMember(maya.id, keep.id, dylan.id);
  const snap = (userId: string) =>
    store.snapshot(userId, [], { id: scriptedRuntime.id, label: scriptedRuntime.label });
  return { app, store, dylan, maya, launch, keep, snap };
}

/** A workspace with something in nearly every table: pages, chats, reactions, agents, skills. */
async function fill(s: Awaited<ReturnType<typeof setup>>, spaceId: string) {
  const { store, dylan, maya, snap } = s;
  const general = (await snap(dylan.id)).conversations.find(
    (c) => c.kind === 'channel' && c.spaceId === spaceId,
  )!;
  const page = await store.createResource(dylan.id, {
    spaceId,
    kind: 'doc',
    body: 'Plan\nShip it',
  });
  await store.updateResource(dylan.id, page.id, { body: 'Plan\nShip it soon' });
  const draft = await store.createResource(maya.id, {
    spaceId,
    kind: 'doc',
    body: 'Draft',
    visibility: 'private',
  });
  await store.setGrant(maya.id, draft.id, dylan.id, true);
  const message = await store.postMessage(maya.id, {
    conversationId: general.id,
    text: 'Looks good',
  });
  await store.toggleReaction(dylan.id, message.id, '👍');
  await store.markRead(dylan.id, general.id);
  await store.setPin(dylan.id, general.id, page.id, true);
  await store.createChannel(dylan.id, spaceId, 'design');
  await store.openDiscussion(dylan.id, page.id);
  const agent = (await store.projectAgent(spaceId))!;
  const dm = await store.openDm(maya.id, agent.id);
  await store.postMessage(maya.id, { conversationId: dm.id, text: 'Hi agent' });
  const skill = await store.createSkill(dylan.id, { spaceId, name: 'Weekly notes' });
  await store.setAgentSkill(dylan.id, agent.id, skill.id, true);
  await store.setWatch(dylan.id, agent.id, page.id, 'when it changes');
  await store.createGoal(dylan.id, { spaceId, title: 'Launch' });
  await store.invite(dylan.id, spaceId);
  await store.createRoutine(dylan.id, {
    agentId: agent.id,
    instruction: 'Sum up the week',
    cadence: 'weekly',
    weekday: 1,
    time: '09:00',
    tzOffset: 0,
    conversationId: general.id,
  });
  const job = await store.createJob({
    agentId: agent.id,
    spaceId,
    conversationId: general.id,
    kind: 'ask',
    request: 'Hi',
    runtime: 'scripted',
  });
  await store.vectors.replace(page.id, 'stamp', [{ text: 'Ship it', vector: unit() }]);
  await store.setDocState(page.id, new Uint8Array([1, 2, 3]));
  await store.setBrowserState(spaceId, '{}');
  await store.addAgentUsage(spaceId, dylan.id, 10);
  // Let the agents finish answering before the test goes on.
  await s.app.engine.idle();
  return { general, page, draft, message, agent, dm, skill, job };
}

/** Every row anywhere that still holds one of these ids, as "table.column". */
async function leftovers(sql: Sql, ids: string[]) {
  const wanted = new Set(ids);
  const found: string[] = [];
  for (const [name, rows] of await everyRow(sql))
    for (const row of rows)
      for (const [column, value] of Object.entries(row))
        if (typeof value === 'string' && wanted.has(value)) found.push(`${name}.${column}`);
  return [...new Set(found)];
}

const ago = (sql: Sql, spaceId: string, days: number) =>
  sql.run(
    'update spaces set deleted_at = ? where id = ?',
    new Date(Date.now() - days * DAY).toISOString(),
    spaceId,
  );

test('purge: a deleted workspace stays through its grace period, then everything in it goes', async () => {
  const s = await setup();
  const { store, dylan, launch } = s;
  const filled = await fill(s, launch.id);
  const ids = [
    launch.id,
    filled.general.id,
    filled.page.id,
    filled.draft.id,
    filled.message.id,
    filled.agent.id,
    filled.dm.id,
    filled.skill.id,
    filled.job.id,
  ];
  await store.deleteProject(dylan.id, launch.id, 'Launch');
  assert.deepEqual(await purgeDeletedWorkspaces(store.sql), [], 'not on the day it is deleted');
  await ago(store.sql, launch.id, PURGE_AFTER_DAYS - 1);
  assert.deepEqual(
    await purgeDeletedWorkspaces(store.sql),
    [],
    'nor a day before the grace period ends',
  );
  assert.ok((await leftovers(store.sql, [launch.id])).length > 0, 'its rows are still there');
  await ago(store.sql, launch.id, PURGE_AFTER_DAYS);
  assert.deepEqual(await purgeDeletedWorkspaces(store.sql), [launch.id]);
  assert.deepEqual(await leftovers(store.sql, ids), [], 'nothing anywhere still names it');
  assert.deepEqual(await purgeDeletedWorkspaces(store.sql), [], 'a second run finds nothing');
});

test('purge: workspaces still in use and everyone’s own spaces are untouched', async () => {
  const s = await setup();
  const { store, dylan, maya, launch, keep, snap } = s;
  await fill(s, launch.id);
  const kept = await fill(s, keep.id);
  const tables = async (sql: Sql) =>
    Object.fromEntries((await everyRow(sql)).map(([name, rows]) => [name, rows.length]));
  const before = await snap(maya.id);
  await store.deleteProject(dylan.id, launch.id, 'Launch');
  await ago(store.sql, launch.id, PURGE_AFTER_DAYS + 5);
  const counts = await tables(store.sql);
  await purgeDeletedWorkspaces(store.sql);
  const afterCounts = await tables(store.sql);
  assert.ok(afterCounts.resources < counts.resources);
  const after = await snap(maya.id);
  // Maya's view is what it was once Launch was closed: Keep and her own space, all their pages.
  assert.deepEqual(
    after.spaces.map((x) => x.name),
    before.spaces.filter((x) => x.id !== launch.id).map((x) => x.name),
  );
  assert.deepEqual(
    after.resources.map((r) => r.id).sort(),
    before.resources
      .filter((r) => r.spaceId !== launch.id)
      .map((r) => r.id)
      .sort(),
  );
  assert.ok(after.messages.some((m) => m.conversationId === kept.general.id));
  assert.ok(after.messages.some((m) => m.conversationId === kept.dm.id));
  assert.ok(await store.projectAgent(keep.id));
  assert.ok((await store.personalAgent(dylan.id)) && (await store.personalAgent(maya.id)));
  // A workspace that was never deleted is never purged, however old.
  await store.sql.run(
    'update spaces set created_at = ? where id = ?',
    new Date(Date.now() - 400 * DAY).toISOString(),
    keep.id,
  );
  assert.deepEqual(await purgeDeletedWorkspaces(store.sql), []);
});

test('purge: the grace period comes from PURGE_AFTER_DAYS, and 0 purges straight away', async () => {
  assert.equal(purgeAfterDays({}), PURGE_AFTER_DAYS);
  assert.equal(purgeAfterDays({ PURGE_AFTER_DAYS: '7' }), 7);
  assert.equal(purgeAfterDays({ PURGE_AFTER_DAYS: '0' }), 0);
  assert.equal(purgeAfterDays({ PURGE_AFTER_DAYS: 'soon' }), PURGE_AFTER_DAYS);
  assert.equal(purgeAfterDays({ PURGE_AFTER_DAYS: '-3' }), PURGE_AFTER_DAYS);
  const { store, dylan, launch } = await setup();
  await store.deleteProject(dylan.id, launch.id, 'Launch');
  assert.deepEqual(await purgeDeletedWorkspaces(store.sql, { afterDays: 7 }), []);
  assert.deepEqual(await purgeDeletedWorkspaces(store.sql, { afterDays: 0 }), [launch.id]);
});

test('purge: the server purges on start, using its environment', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'purge-'));
  const dbPath = await testDatabase(join(dir, 'workstation.db'));
  try {
    const first = await createApp({ database: dbPath, staticDir: null, runtime: scriptedRuntime });
    const dylan = await first.store.createHuman('Dylan');
    const launch = await first.store.createProject(dylan.id, 'Launch');
    await first.store.deleteProject(dylan.id, launch.id, 'Launch');
    await ago(first.store.sql, launch.id, 10);
    await first.close();
    // Ten days is inside the default grace period, so a restart keeps it.
    const second = await createApp({
      database: dbPath,
      staticDir: null,
      runtime: scriptedRuntime,
      env: {},
    });
    await second.purged();
    assert.ok(await second.store.space(launch.id));
    await second.close();
    // With a week's grace, the next start purges it.
    const third = await createApp({
      database: dbPath,
      staticDir: null,
      runtime: scriptedRuntime,
      env: { PURGE_AFTER_DAYS: '7' },
    });
    await third.purged();
    assert.equal(await third.store.space(launch.id), null);
    assert.ok(await third.store.personalSpace(dylan.id), 'their own space stays');
    await third.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('purge: a purge that fails part way leaves the workspace as it was', async () => {
  const { store, dylan, launch } = await setup();
  await store.deleteProject(dylan.id, launch.id, 'Launch');
  const rows = () => count(store.sql, 'resources');
  const before = await rows();
  // A trigger that refuses to drop the space row makes the last step fail.
  await store.sql.exec(
    store.sql.dialect === 'sqlite'
      ? `create trigger keep_space before delete on spaces begin select raise(abort, 'kept'); end`
      : `create function keep_space() returns trigger language plpgsql as $$ begin raise exception 'kept'; end $$;
         create trigger keep_space before delete on spaces for each row execute function keep_space()`,
  );
  await assert.rejects(() => purgeDeletedWorkspaces(store.sql, { afterDays: 0 }), /kept/);
  assert.equal(await rows(), before, 'its pages are all still there');
  assert.ok(await store.space(launch.id));
  await store.sql.exec(
    store.sql.dialect === 'sqlite'
      ? 'drop trigger keep_space'
      : 'drop trigger keep_space on spaces',
  );
  assert.deepEqual(await purgeDeletedWorkspaces(store.sql, { afterDays: 0 }), [launch.id]);
});
