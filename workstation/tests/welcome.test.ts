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

test('signing in says whether it made a new account, so the app welcomes or greets', async () => {
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
    env: {},
  });
  opened.push(app);
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const join = async (body: Record<string, string>) => {
    const res = await fetch(`${base}/api/join`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-workstation': '1' },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200);
    return (await res.json()) as { ok: boolean; created: boolean };
  };
  assert.deepEqual(await join({ name: 'Dylan' }), { ok: true, created: true });
  const dylan = (await app.store.profiles()).find((p) => p.name === 'Dylan')!;
  assert.deepEqual(await join({ userId: dylan.id }), { ok: true, created: false });
});
