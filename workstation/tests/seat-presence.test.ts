import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';

const opened: Awaited<ReturnType<typeof createApp>>[] = [];
afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

test('seat presence: never connected, connected when it signs in, idle after, off with no token', async () => {
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
  });
  opened.push(app);
  const { store, seats } = app;
  const dylan = await store.createHuman('Dylan');
  const launch = await store.createProject(dylan.id, 'Launch');
  const { seat, token } = await seats.create(dylan.id, { name: 'Codex', spaceId: launch.id });
  const id = seat.agent.id;

  assert.deepEqual(await seats.presence([id]), { [id]: { state: 'never', seenAt: null } });
  assert.deepEqual(await seats.presence([]), {});

  // Signing in shows it connected to the people it works with, and tells their screens at once.
  let told = 0;
  const stop = store.onChange(() => told++);
  await seats.agentForToken(token.token);
  assert.equal(told, 1, 'coming back after a while refreshes everyone');
  await seats.agentForToken(token.token);
  assert.equal(told, 1, 'calls while connected do not');
  stop();
  const now = (await seats.presence([id]))[id];
  assert.equal(now.state, 'connected');
  assert.ok(now.seenAt);

  // Quiet for more than ten minutes: idle, with when it was last here.
  const earlier = new Date(Date.now() - 11 * 60_000).toISOString();
  await store.sql.run('update agent_tokens set last_used_at = ? where agent_id = ?', earlier, id);
  assert.deepEqual((await seats.presence([id]))[id], { state: 'idle', seenAt: earlier });
  // Going quiet is noticed in the minute it happens (so open lists are told), and only then.
  const quietAt = Date.parse(earlier) + 10 * 60_000;
  assert.equal(await seats.wentQuiet(quietAt - 60_000, quietAt), true);
  assert.equal(await seats.wentQuiet(quietAt, quietAt + 60_000), false);

  // With every token revoked, it can't connect at all.
  await seats.retire(dylan.id, id);
  assert.deepEqual((await seats.presence([id]))[id], { state: 'off', seenAt: null });
});
