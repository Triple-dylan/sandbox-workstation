import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import { writeConfig } from '../sync/sync.ts';
import { gitSync } from '../sync/git.ts';

const exec = promisify(execFile);
const opened: Awaited<ReturnType<typeof createApp>>[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const git = async (dir: string, ...args: string[]) =>
  (await exec('git', ['-C', dir, ...args])).stdout.trim();
async function clone(remote: string) {
  const dir = await mkdtemp(join(tmpdir(), 'sync-git-'));
  dirs.push(dir);
  await exec('git', ['clone', '-q', remote, dir]);
  await git(dir, 'config', 'user.name', 'Sync test');
  await git(dir, 'config', 'user.email', 'sync@example.com');
  return dir;
}

test('sync git: each run pulls, syncs, commits and pushes, and the state travels with the repo', async () => {
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
  });
  opened.push(app);
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const { store, seats } = app;
  const dylan = await store.createHuman('Dylan');
  const well = await store.createProject(dylan.id, 'Well');
  const { seat, token } = await seats.create(dylan.id, { name: 'Mimir', spaceId: well.id });
  await seats.setDirectEdits(dylan.id, seat.agent.id, true);
  const root = await store.createFolder(dylan.id, { spaceId: well.id, title: 'Well' });
  const page = await store.createResource(dylan.id, {
    spaceId: well.id,
    kind: 'doc',
    title: 'Samye',
    body: 'Grandma.',
    parentId: root.id,
  });

  // A repo of Markdown, as on GitHub: a bare remote with one file on main.
  const remote = await mkdtemp(join(tmpdir(), 'sync-remote-'));
  dirs.push(remote);
  await exec('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  const laptop = await clone(remote);
  await writeFile(join(laptop, 'Lucas.md'), '# Lucas\n\nBrother.\n');
  await writeConfig(laptop, {
    url,
    spaceId: well.id,
    folderId: root.id,
    visibility: 'space',
    ignore: [],
  });
  await git(laptop, 'add', '-A');
  await git(laptop, 'commit', '-q', '-m', 'Start');
  await git(laptop, 'push', '-q', '-u', 'origin', 'main');

  const first = await gitSync(laptop, token.token);
  assert.deepEqual(first.git, { committed: true, pushed: true });
  assert.deepEqual(first.created, ['Lucas.md']);
  assert.deepEqual(first.pulled, ['Samye.md']);
  assert.equal(
    await git(laptop, 'log', '-1', '--format=%s'),
    'Sync with Sandbox: 1 from Sandbox, 1 to Sandbox',
  );
  assert.equal(
    await git(remote, 'log', '-1', '--format=%s', 'main'),
    'Sync with Sandbox: 1 from Sandbox, 1 to Sandbox',
  );

  // A second machine (a CI run, say) picks up the state from the repo: nothing is doubled.
  const ci = await clone(remote);
  await store.updateResource(dylan.id, page.id, { body: 'Grandma. Lives in Texas.' });
  const second = await gitSync(ci, token.token);
  assert.deepEqual(second.created, []);
  assert.deepEqual(second.pulled, ['Samye.md']);
  assert.equal(
    await readFile(join(ci, 'Samye.md'), 'utf8'),
    '# Samye\n\nGrandma. Lives in Texas.\n',
  );

  // Back on the laptop, the next run pulls that commit first and has nothing left to do.
  const third = await gitSync(laptop, token.token);
  assert.deepEqual(third.git, { committed: false, pushed: false });
  assert.equal(
    await readFile(join(laptop, 'Samye.md'), 'utf8'),
    '# Samye\n\nGrandma. Lives in Texas.\n',
  );
  const titles = (await store.readableResources(dylan.id, well.id)).filter(
    (r) => r.title === 'Lucas',
  );
  assert.equal(titles.length, 1);
});
