import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readConfig, syncOnce, writeConfig } from '../sync/sync.ts';

const opened: Awaited<ReturnType<typeof createApp>>[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function setup() {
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
  const sam = await store.createHuman('Sam');
  const home = (await store.personalSpace(dylan.id))!;
  const well = await store.createFolder(dylan.id, { spaceId: home, title: "Mimir's Well" });
  const diary = await store.createResource(dylan.id, {
    spaceId: home,
    kind: 'doc',
    title: 'Diary',
    body: 'Not for agents.',
  });
  const { seat, token } = await seats.create(dylan.id, { name: 'Well sync' });
  const call = async (method: string, path: string, data?: unknown) => {
    const res = await fetch(`${url}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token.token}`, 'content-type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  return { url, store, seats, dylan, sam, home, well, diary, seat, token, call };
}

test('private folder: a seat stays out of its owner’s private space until a folder is opened', async () => {
  const { store, seats, dylan, sam, home, well, diary, seat, call } = await setup();
  assert.equal((await call('GET', `/spaces/${home}/pages`)).status, 403);
  assert.equal((await call('GET', `/pages/${diary.id}`)).status, 403);
  assert.deepEqual((await call('GET', '/spaces')).body, []);

  // Only its owner opens a folder, and only one of their own private space.
  await assert.rejects(seats.setPrivateFolder(sam.id, seat.agent.id, well.id), /Not available/);
  const samsHome = (await store.personalSpace(sam.id))!;
  const samsFolder = await store.createFolder(sam.id, {
    spaceId: samsHome,
    title: 'Sam',
  });
  await assert.rejects(
    seats.setPrivateFolder(dylan.id, seat.agent.id, samsFolder.id),
    /folder in your private space/,
  );
  const set = await seats.setPrivateFolder(dylan.id, seat.agent.id, well.id);
  assert.deepEqual(set.privateFolder, { id: well.id, title: "Mimir's Well" });

  const spaces = (await call('GET', '/spaces')).body;
  assert.equal(spaces.length, 1);
  assert.equal(spaces[0].id, home);
  assert.equal(spaces[0].privateFolderId, well.id);
  assert.deepEqual(
    spaces[0].members.map((m: any) => m.name),
    ['Dylan'],
  );
  // The rest of the private space stays closed: other pages, its chats.
  assert.deepEqual((await call('GET', `/spaces/${home}/pages`)).body, []);
  assert.equal((await call('GET', `/pages/${diary.id}`)).status, 403);
  assert.equal((await call('GET', `/spaces/${home}/chats`)).status, 403);
  assert.deepEqual(
    (await call('GET', `/spaces/${home}/folders`)).body.map((f: any) => f.title),
    ["Mimir's Well"],
  );

  // Closing it again shuts it out at once.
  await seats.setPrivateFolder(dylan.id, seat.agent.id, null);
  assert.equal((await call('GET', `/spaces/${home}/folders`)).status, 403);
});

test('private folder: it writes there as its owner, so what it makes stays the owner’s', async () => {
  const { store, seats, dylan, home, well, diary, seat, call } = await setup();
  await seats.setPrivateFolder(dylan.id, seat.agent.id, well.id);
  // Without edit access in workspaces, the opened folder still takes its changes at once.
  assert.equal(await seats.directEdits(seat.agent.id), false);

  const outside = await call('POST', `/spaces/${home}/pages`, { title: 'Loose', body: 'x' });
  assert.equal(outside.status, 400);
  assert.match(outside.body.error, /folder opened to it/);

  const people = await call('POST', `/spaces/${home}/folders`, {
    title: 'People',
    parentId: well.id,
  });
  assert.equal(people.status, 200);
  const made = await call('POST', `/spaces/${home}/pages`, {
    title: 'Rachel',
    body: 'Likes [[golf]].',
    parentId: people.body.id,
  });
  assert.equal(made.status, 200);
  const page = (await store.resource(made.body.id))!;
  assert.equal(page.ownerId, dylan.id);
  assert.equal(page.visibility, 'private');
  assert.ok(await store.canReadResource(dylan.id, page));

  const edited = await call('PATCH', `/pages/${page.id}`, {
    body: 'Likes [[golf]] and [[tacos]].',
    baseUpdatedAt: page.updatedAt,
  });
  assert.equal(edited.status, 200);
  assert.equal((await store.resource(page.id))!.body, 'Likes [[golf]] and [[tacos]].');

  // It can't move a page out of the folder, nor touch a page outside it.
  const away = await call('PATCH', `/pages/${page.id}`, { parentId: null });
  assert.equal(away.status, 400);
  assert.equal((await call('PATCH', `/pages/${diary.id}`, { body: 'Mine now.' })).status, 403);
  assert.equal((await store.resource(diary.id))!.body, 'Not for agents.');

  assert.deepEqual(
    (await call('GET', `/spaces/${home}/pages`)).body.map((p: any) => p.title),
    ['Rachel'],
  );
  const archived = await call('PATCH', `/pages/${page.id}`, { archived: true });
  assert.equal(archived.status, 200);
  assert.deepEqual((await call('GET', `/spaces/${home}/pages`)).body, []);
});

test('private folder: a Markdown folder syncs into it both ways', async () => {
  const { url, store, seats, dylan, home, well, seat, token } = await setup();
  await seats.setPrivateFolder(dylan.id, seat.agent.id, well.id);
  await store.createResource(dylan.id, {
    spaceId: home,
    kind: 'doc',
    title: 'Now',
    body: 'Written in Sandbox.',
    parentId: well.id,
  });
  const dir = await mkdtemp(join(tmpdir(), 'private-sync-'));
  dirs.push(dir);
  await writeConfig(dir, {
    url,
    spaceId: home,
    folderId: well.id,
    visibility: 'private',
    ignore: [],
  });
  await writeFile(join(dir, 'Dylan.md'), '---\nprivacy: private\n---\n# Dylan\n\nSee [[now]].\n');
  const report = await syncOnce(dir, token.token);
  assert.deepEqual(report.pulled, ['Now.md']);
  assert.deepEqual(report.created, ['Dylan.md']);
  assert.equal(await readFile(join(dir, 'Now.md'), 'utf8'), '# Now\n\nWritten in Sandbox.\n');
  const made = (await store.readableResources(dylan.id, home)).find((r) => r.title === 'Dylan')!;
  assert.equal(made.parentId, well.id);
  assert.equal(made.ownerId, dylan.id);
  assert.equal(made.body, 'See [[now]].');
});

test('private folder: init with no workspace named picks the folder opened to the seat', async () => {
  const { url, seats, dylan, home, well, seat, token } = await setup();
  const dir = await mkdtemp(join(tmpdir(), 'private-init-'));
  dirs.push(dir);
  const cli = (...args: string[]) =>
    promisify(execFile)(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        join(import.meta.dirname, '../sync/cli.ts'),
        ...args,
      ],
      { env: { ...process.env, SANDBOX_TOKEN: token.token } },
    );
  await assert.rejects(cli('init', dir, '--url', url), /Give --space/);
  await seats.setPrivateFolder(dylan.id, seat.agent.id, well.id);
  // Settings already in the file (no workspace yet, as a repo can commit them) are kept.
  await mkdir(join(dir, '.sandbox'), { recursive: true });
  await writeFile(
    join(dir, '.sandbox', 'sync.json'),
    JSON.stringify({ url, ignore: ['index.md'], names: 'slug', header: 'title: {title}' }),
  );
  await cli('init', dir);
  assert.deepEqual(await readConfig(dir), {
    url,
    spaceId: home,
    folderId: well.id,
    visibility: 'space',
    ignore: ['index.md'],
    names: 'slug',
    header: 'title: {title}',
  });
});
