import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import { landingSpace } from '../src/app/landing.ts';
import type { Snapshot, Space } from '../shared/types.ts';

const opened: Awaited<ReturnType<typeof createApp>>[] = [];
afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

test('the space you were last in is kept on your account, and only you see it', async () => {
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
    env: {},
  });
  opened.push(app);
  const { store } = app;
  const dylan = await store.createHuman('Dylan');
  const maya = await store.createHuman('Maya');
  const launch = await store.createProject(dylan.id, 'Launch');
  const tests = await store.createProject(dylan.id, 'Test space');
  const mayas = await store.createProject(maya.id, 'Maya only');
  await store.addMember(dylan.id, launch.id, maya.id);
  const snap = (userId: string) =>
    store.snapshot(userId, [], { id: scriptedRuntime.id, label: scriptedRuntime.label });

  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const h = { 'content-type': 'application/json', 'x-workstation': '1' };
  const signIn = async (userId: string) => {
    const res = await fetch(`${base}/api/join`, {
      method: 'POST',
      headers: h,
      body: JSON.stringify({ userId }),
    });
    return res.headers.get('set-cookie')!.split(';')[0];
  };
  const here = (cookie: string, spaceId: string) =>
    fetch(`${base}/api/presence`, {
      method: 'POST',
      headers: { ...h, cookie },
      body: JSON.stringify({ spaceId }),
    });

  // Nobody has been anywhere yet: no space says when.
  assert.ok((await snap(dylan.id)).spaces.every((x) => !x.visitedAt));

  const dylanCookie = await signIn(dylan.id);
  assert.equal((await here(dylanCookie, tests.id)).status, 200);
  const after = await snap(dylan.id);
  const visited = after.spaces.find((x) => x.id === tests.id)!.visitedAt;
  assert.ok(visited, 'being in a space notes when');
  assert.equal(landingSpace(after, null).id, tests.id, 'a new browser lands where you were');
  assert.equal(
    landingSpace(after, launch.id).id,
    launch.id,
    'the space this browser had open still wins',
  );
  assert.equal(
    landingSpace(after, 'gone').id,
    tests.id,
    'a space this browser remembers that is gone falls back to where you were',
  );

  // Moving to another space notes that one at once.
  await here(dylanCookie, launch.id);
  assert.equal(landingSpace(await snap(dylan.id), null).id, launch.id);

  // Your visits are yours: Maya shares Launch and sees no time from Dylan's row.
  assert.ok(!(await snap(maya.id)).spaces.find((x) => x.id === launch.id)!.visitedAt);
  // A space you are not in is not marked, and is not shown to you.
  await here(dylanCookie, mayas.id);
  assert.ok(!(await snap(dylan.id)).spaces.some((x) => x.id === mayas.id));
  assert.ok(!(await snap(maya.id)).spaces.find((x) => x.id === mayas.id)!.visitedAt);

  // It is kept on the server: a fresh sign-in (another browser) gets the same answer.
  const elsewhere = await signIn(dylan.id);
  assert.notEqual(elsewhere, dylanCookie);
  assert.equal(landingSpace(await snap(dylan.id), null).id, launch.id);
});

test('landing space: last visited, else first workspace, else your own space', () => {
  const space = (id: string, kind: Space['kind'], visitedAt?: string): Space => ({
    id,
    kind,
    name: id,
    ownerId: 'me',
    ...(visitedAt ? { visitedAt } : {}),
  });
  const s = (spaces: Space[]) => ({ spaces }) as Snapshot;
  assert.equal(landingSpace(s([space('mine', 'personal')]), null).id, 'mine');
  assert.equal(
    landingSpace(s([space('mine', 'personal'), space('a', 'project'), space('b', 'project')]), null)
      .id,
    'a',
  );
  assert.equal(
    landingSpace(
      s([
        space('mine', 'personal', '2026-12-02T10:00:00.000Z'),
        space('a', 'project', '2026-12-01T10:00:00.000Z'),
        space('b', 'project', '2026-12-02T09:00:00.000Z'),
      ]),
      null,
    ).id,
    'mine',
    'your own space counts too, when that is where you were',
  );
});
