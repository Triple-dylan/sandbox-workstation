import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import { clearDeadLinks } from '../server/purge.ts';
import { count } from './db-helper.ts';

const opened: Awaited<ReturnType<typeof createApp>>[] = [];
afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

test('dead links: expired and replaced invites and used or expired sign-in links are cleared', async () => {
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
    maintenanceDelayMs: 5,
    env: {},
  });
  opened.push(app);
  const { store } = app;
  const rows = (table: string) => count(store.sql, table);
  const dylan = await store.createHuman('Dylan');
  const launch = await store.createProject(dylan.id, 'Launch');
  const other = await store.createProject(dylan.id, 'Other');

  const replaced = await store.invite(dylan.id, launch.id);
  const current = await store.invite(dylan.id, launch.id, true);
  const stale = await store.invite(dylan.id, other.id);
  await store.sql.run(
    'update invites set expires_at = ? where token = ?',
    new Date(Date.now() - 1000).toISOString(),
    stale.token,
  );
  const used = await store.signInLink(dylan.id);
  await store.useSignInLink(used.token);
  const expired = await store.signInLink(dylan.id);
  await store.sql.run(
    'update signin_links set expires_at = ? where used = 0',
    new Date(Date.now() - 1000).toISOString(),
  );
  const live = await store.signInLink(dylan.id);
  assert.equal(await rows('invites'), 3);
  assert.equal(await rows('signin_links'), 3);

  assert.deepEqual(await clearDeadLinks(store.sql), { invites: 2, signIns: 2, emails: 0 });
  assert.equal(await rows('invites'), 1);
  assert.equal(await rows('signin_links'), 1);
  // What still works keeps working; what was dead says so, exactly as before.
  assert.equal((await store.inviteInfo(current.token)).spaceName, 'Launch');
  await assert.rejects(() => store.inviteInfo(replaced.token), /expired or been replaced/);
  await assert.rejects(() => store.inviteInfo(stale.token), /expired or been replaced/);
  await assert.rejects(() => store.useSignInLink(expired.token), /used or has expired/);
  assert.equal((await store.useSignInLink(live.token)).id, dylan.id);
  assert.deepEqual(
    await clearDeadLinks(store.sql),
    { invites: 0, signIns: 1, emails: 0 },
    'the link just used goes next',
  );
  assert.equal(
    (await store.invite(dylan.id, launch.id)).token,
    current.token,
    'the live invite stays',
  );
});
