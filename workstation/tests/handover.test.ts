import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import { handOverProject } from '../server/handover.ts';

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
    env: {},
  });
  opened.push(app);
  const { store } = app;
  const dylan = await store.createHuman('Dylan');
  const maya = await store.createHuman('Maya');
  const sam = await store.createHuman('Sam');
  const launch = await store.createProject(dylan.id, 'Launch');
  await store.addMember(dylan.id, launch.id, maya.id);
  const role = async (userId: string) =>
    (
      await store.sql.get(
        'select role from members where space_id = ? and user_id = ?',
        launch.id,
        userId,
      )
    )?.role as string | undefined;
  return { app, store, dylan, maya, sam, launch, role };
}

test('hand over: the owner gives the workspace to someone in it, and becomes a member', async () => {
  const { store, dylan, maya, launch, role } = await setup();
  const given = await handOverProject(store, dylan.id, launch.id, maya.id, ' Launch ');
  assert.equal(given.ownerId, maya.id);
  assert.equal(await role(maya.id), 'owner');
  assert.equal(await role(dylan.id), 'member');
  // What only an owner may do is now Maya's, and no longer Dylan's.
  await assert.rejects(() => store.renameProject(dylan.id, launch.id, 'Mine'), /Only the person/);
  assert.equal((await store.renameProject(maya.id, launch.id, 'Launch 2')).name, 'Launch 2');
  await assert.rejects(() => store.removeMember(maya.id, launch.id, maya.id), /can't leave it/);
  // Dylan can now leave like anyone else.
  await store.removeMember(dylan.id, launch.id, dylan.id);
  assert.equal(await store.isMember(dylan.id, launch.id), false);
  assert.equal(await store.isMember(maya.id, launch.id), true);
});

test('hand over: only the owner, only to a person in it, and only after typing its name', async () => {
  const { store, dylan, maya, sam, launch, role } = await setup();
  const agent = (await store.projectAgent(launch.id))!;
  await assert.rejects(
    () => handOverProject(store, maya.id, launch.id, maya.id, 'Launch'),
    /Only the person/,
  );
  await assert.rejects(
    () => handOverProject(store, sam.id, launch.id, sam.id, 'Launch'),
    /Not a member/,
  );
  await assert.rejects(
    () => handOverProject(store, dylan.id, launch.id, sam.id, 'Launch'),
    /who is in/,
  );
  await assert.rejects(
    () => handOverProject(store, dylan.id, launch.id, agent.id, 'Launch'),
    /who is in/,
  );
  await assert.rejects(
    () => handOverProject(store, dylan.id, launch.id, dylan.id, 'Launch'),
    /already/,
  );
  await assert.rejects(
    () => handOverProject(store, dylan.id, launch.id, maya.id, 'launch'),
    /Type Launch exactly to hand it to Maya/,
  );
  const personal = (await store.personalSpace(dylan.id))!;
  await assert.rejects(
    () => handOverProject(store, dylan.id, personal, maya.id, 'x'),
    /private space/,
  );
  assert.equal((await store.space(launch.id))!.ownerId, dylan.id, 'nothing changed');
  assert.equal(await role(dylan.id), 'owner');
  assert.equal(await role(maya.id), 'member');
});

test('hand over: from the app, with its own header', async () => {
  const { app, store, dylan, maya, launch } = await setup();
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const h = { 'content-type': 'application/json', 'x-workstation': '1' };
  const join = await fetch(`${base}/api/join`, {
    method: 'POST',
    headers: h,
    body: JSON.stringify({ userId: dylan.id }),
  });
  const cookie = join.headers.get('set-cookie')!.split(';')[0];
  const ask = (headers: Record<string, string>, confirm: string) =>
    fetch(`${base}/api/projects/${launch.id}/owner`, {
      method: 'POST',
      headers: { ...headers, cookie },
      body: JSON.stringify({ userId: maya.id, confirm }),
    });
  assert.equal((await ask({ 'content-type': 'application/json' }, 'Launch')).status, 403);
  assert.equal((await ask(h, 'Nope')).status, 400);
  assert.equal((await store.space(launch.id))!.ownerId, dylan.id);
  const done = await ask(h, 'Launch');
  assert.equal(done.status, 200);
  assert.equal(((await done.json()) as { ownerId: string }).ownerId, maya.id);
  assert.equal((await store.space(launch.id))!.ownerId, maya.id);
});

test('hand over: two at once, only one goes through', async () => {
  const { store, dylan, maya, launch, role } = await setup();
  const both = await Promise.allSettled([
    handOverProject(store, dylan.id, launch.id, maya.id, 'Launch'),
    handOverProject(store, dylan.id, launch.id, maya.id, 'Launch'),
  ]);
  // Exactly one wins; on Postgres it may be either.
  assert.deepEqual(both.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal((await store.space(launch.id))!.ownerId, maya.id);
  assert.equal(await role(maya.id), 'owner');
  assert.equal(await role(dylan.id), 'member');
});
