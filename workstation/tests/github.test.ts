import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import {
  GitHubError,
  parseItemUrl,
  type GitHubApi,
  type GitHubItem,
} from '../server/github/api.ts';
import { render } from '../server/github/index.ts';

const opened: Awaited<ReturnType<typeof createApp>>[] = [];
afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

/** A stand-in for GitHub: one installation that sees acme/rocket, with an issue and a PR. */
function fakeGitHub() {
  const items = new Map<number, GitHubItem>([
    [
      7,
      {
        owner: 'acme',
        repo: 'rocket',
        number: 7,
        kind: 'issue',
        title: 'Launch button does nothing',
        body: 'Pressing **Launch** on Safari does nothing.',
        url: 'https://github.com/acme/rocket/issues/7',
        state: 'open',
        author: 'maya',
        labels: ['bug'],
        assignees: [],
        comments: 2,
        updatedAt: '2026-12-01T10:00:00Z',
        checks: null,
      },
    ],
    [
      12,
      {
        owner: 'acme',
        repo: 'rocket',
        number: 12,
        kind: 'pull',
        title: 'Fix the launch button on Safari',
        body: 'Fixes #7.',
        url: 'https://github.com/acme/rocket/pull/12',
        state: 'open',
        author: 'sam',
        labels: [],
        assignees: ['priya'],
        comments: 0,
        updatedAt: '2026-12-01T11:00:00Z',
        checks: { passed: 3, failed: 0, running: 1 },
      },
    ],
  ]);
  const state = { refused: false, calls: 0 };
  const api: GitHubApi = {
    ready: true,
    missing: [],
    installUrl: (s) => `https://github.example/apps/sandbox/installations/new?state=${s}`,
    async confirm(code, installationId) {
      if (code !== 'priyas-code' || installationId !== '555')
        throw new GitHubError('refused', 'That GitHub installation is not one you can manage.');
      return { account: 'acme' };
    },
    async item(installationId, ref) {
      state.calls++;
      if (state.refused) throw new GitHubError('refused', 'no');
      const found = items.get(ref.number);
      if (installationId !== '555' || ref.owner !== 'acme' || ref.repo !== 'rocket' || !found)
        throw new GitHubError('not-found', 'Not found on GitHub.');
      return structuredClone(found);
    },
  };
  return { api, items, state };
}

test('github: links are read for issues and pull requests only', () => {
  assert.deepEqual(parseItemUrl('https://github.com/acme/rocket/pull/12/files'), {
    owner: 'acme',
    repo: 'rocket',
    kind: 'pull',
    number: 12,
  });
  assert.equal(parseItemUrl('https://github.com/acme/rocket/issues/7')?.kind, 'issue');
  assert.equal(parseItemUrl('https://github.com/acme/rocket'), null);
  assert.equal(parseItemUrl('http://github.com/acme/rocket/issues/7'), null);
  assert.equal(parseItemUrl('https://github.com.evil.example/acme/rocket/issues/7'), null);
  assert.equal(parseItemUrl('not a link'), null);
});

test('github: the page says where the item stands, then its text', () => {
  const page = render({
    owner: 'acme',
    repo: 'rocket',
    number: 12,
    kind: 'pull',
    title: 'Fix it',
    body: '',
    url: 'https://github.com/acme/rocket/pull/12',
    state: 'merged',
    author: 'sam',
    labels: ['bug', 'ui'],
    assignees: ['priya', 'ben'],
    comments: 0,
    updatedAt: '',
    checks: { passed: 2, failed: 1, running: 0 },
  });
  assert.equal(page.title, 'Fix it #12');
  assert.equal(
    page.body.split('\n')[0],
    '**Merged** pull request in acme/rocket, opened by @sam. Labels: bug and ui. Assigned to @priya and @ben. Checks: 1 failed, 2 passed.',
  );
  assert.match(page.body, /_No description._/);
  assert.match(page.body, /\[Open on GitHub\]\(https:\/\/github.com\/acme\/rocket\/pull\/12\)/);
});

test('github: an owner adds GitHub to a workspace, members bring in issues and PRs that follow GitHub', async () => {
  const fake = fakeGitHub();
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
    github: fake.api,
  });
  opened.push(app);
  const { store } = app;
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const priya = await store.createHuman('Priya');
  const ben = await store.createHuman('Ben');
  const launch = await store.createProject(priya.id, 'Launch');
  await store.addMember(priya.id, launch.id, ben.id);
  const as = async (userId: string) => {
    const cookie = `sw_session=${await store.createSession(userId)}`;
    const h = { 'content-type': 'application/json', 'x-workstation': '1', cookie };
    return {
      get: (path: string) =>
        fetch(`${base}/api${path}`, { headers: { cookie }, redirect: 'manual' }),
      send: (path: string, body: unknown, method = 'POST') =>
        fetch(`${base}/api${path}`, { method, headers: h, body: JSON.stringify(body) }),
    };
  };
  const p = await as(priya.id);
  const b = await as(ben.id);
  const issueUrl = 'https://github.com/acme/rocket/issues/7';

  let snap = await (await p.get('/snapshot')).json();
  assert.deepEqual(snap.github, { ready: true, spaces: {} });

  // Not added yet: bringing one in says so.
  const early = await b.send('/github/items', { spaceId: launch.id, url: issueUrl });
  assert.equal(early.status, 400);
  assert.match((await early.json()).error, /not added to this workspace yet/);

  // Only the owner adds it.
  const benTries = await b.get(`/github/install?spaceId=${launch.id}`);
  assert.equal(benTries.status, 302);
  assert.match(decodeURIComponent(benTries.headers.get('location')!), /Only the workspace owner/);
  const out = await p.get(`/github/install?spaceId=${launch.id}`);
  const state = new URL(out.headers.get('location')!).searchParams.get('state')!;
  assert.ok(state);

  // Coming back with someone else's installation, or a used state, adds nothing.
  const forged = await p.get(
    `/github/callback?code=priyas-code&installation_id=999&setup_action=install&state=${state}`,
  );
  assert.match(decodeURIComponent(forged.headers.get('location')!), /not one you can manage/);
  const reused = await p.get(
    `/github/callback?code=priyas-code&installation_id=555&setup_action=install&state=${state}`,
  );
  assert.match(decodeURIComponent(reused.headers.get('location')!), /expired/);
  const again = await p.get(`/github/install?spaceId=${launch.id}`);
  const state2 = new URL(again.headers.get('location')!).searchParams.get('state')!;
  const back = await p.get(
    `/github/callback?code=priyas-code&installation_id=555&setup_action=install&state=${state2}`,
  );
  assert.equal(back.headers.get('location'), `/?connected=github&space=${launch.id}`);

  snap = await (await b.get('/snapshot')).json();
  assert.deepEqual(snap.github.spaces[launch.id], { account: 'acme', items: 0, failing: 0 });

  // A member brings in an issue: a page that says where it stands, then its text.
  const made = await (await b.send('/github/items', { spaceId: launch.id, url: issueUrl })).json();
  assert.equal(made.existing, false);
  let page = await store.resource(made.id);
  assert.equal(page!.title, 'Launch button does nothing #7');
  assert.equal(page!.kind, 'doc');
  assert.deepEqual(
    { name: page!.source!.name, type: page!.source!.type },
    { name: 'GitHub', type: 'issue' },
  );
  assert.match(page!.body, /^\*\*Open\*\* issue in acme\/rocket, opened by @maya\. Labels: bug\./);
  assert.match(page!.body, /Pressing \*\*Launch\*\* on Safari/);

  // The same link again opens the same page.
  const twice = await (
    await p.send('/github/items', { spaceId: launch.id, url: `${issueUrl}#issuecomment-1` })
  ).json();
  assert.deepEqual(twice, { id: made.id, title: page!.title, existing: true });

  // A link pasted in a chat: what it is, read through the workspace's app, before it's brought in.
  const peekPr = async (as: typeof p) =>
    (
      await as.get(
        `/github/peek?spaceId=${launch.id}&url=${encodeURIComponent('https://github.com/acme/rocket/pull/12')}`,
      )
    ).json();
  assert.deepEqual(await peekPr(b), {
    url: 'https://github.com/acme/rocket/pull/12',
    kind: 'pull',
    repo: 'acme/rocket',
    number: 12,
    title: 'Fix the launch button on Safari',
    state: 'open',
    checks: { passed: 3, failed: 0, running: 1 },
    author: 'sam',
    pageId: null,
  });
  const outsider = await store.createHuman('Olu');
  const o = await as(outsider.id);
  const notThere = await o.get(
    `/github/peek?spaceId=${launch.id}&url=${encodeURIComponent(issueUrl)}`,
  );
  assert.equal(notThere.status, 403, 'only members read through the workspace app');
  const peekIssue = await (
    await b.get(`/github/peek?spaceId=${launch.id}&url=${encodeURIComponent(issueUrl)}`)
  ).json();
  assert.equal(peekIssue.pageId, made.id, 'it names the page already here');

  // A pull request says its checks; the snapshot carries where each stands.
  const pr = await (
    await p.send('/github/items', {
      spaceId: launch.id,
      url: 'https://github.com/acme/rocket/pull/12',
    })
  ).json();
  snap = await (await p.get('/snapshot')).json();
  assert.equal(snap.githubLive[pr.id].state, 'open');
  assert.equal((await peekPr(p)).pageId, pr.id);
  assert.deepEqual(snap.githubLive[pr.id].checks, { passed: 3, failed: 0, running: 1 });
  assert.equal(snap.githubLive[made.id].repo, 'acme/rocket');
  assert.equal(snap.github.spaces[launch.id].items, 2);

  // A repository the app wasn't given, or not a GitHub link.
  const hidden = await p.send('/github/items', {
    spaceId: launch.id,
    url: 'https://github.com/someone/else/issues/1',
  });
  assert.match((await hidden.json()).error, /The acme GitHub app can't see this issue/);
  const wrong = await p.send('/github/items', { spaceId: launch.id, url: 'https://example.com/x' });
  assert.match((await wrong.json()).error, /Paste a link to a GitHub issue or pull request/);

  // It follows GitHub: nobody edits it here, and GitHub's changes come in on Sync.
  const edit = await p.send(`/resources/${made.id}`, { body: 'mine now' }, 'PATCH');
  assert.equal(edit.status, 400);
  assert.match((await edit.json()).error, /This page follows GitHub/);
  const rename = await p.send(`/resources/${made.id}`, { title: 'Renamed' }, 'PATCH');
  assert.equal(rename.status, 400);
  const pin = await p.send(`/resources/${made.id}`, { pinned: true }, 'PATCH');
  assert.equal(pin.status, 200, 'it can still be pinned, moved or archived');
  fake.items.get(7)!.state = 'closed';
  fake.items.get(7)!.title = 'Launch button does nothing on Safari';
  await p.send(`/resources/${made.id}/sync`, {});
  page = await store.resource(made.id);
  assert.equal(page!.title, 'Launch button does nothing on Safari #7');
  assert.match(page!.body, /^\*\*Closed\*\* issue/);
  snap = await (await p.get('/snapshot')).json();
  assert.equal(snap.githubLive[made.id].state, 'closed');

  // Asking for a private copy of one already shared opens the shared page.
  const mine = await (
    await b.send('/github/items', {
      spaceId: launch.id,
      url: 'https://github.com/acme/rocket/pull/12',
      visibility: 'private',
    })
  ).json();
  assert.equal(mine.id, pr.id, 'the shared page is already there');

  // GitHub refuses the app: the page says so and keeps its copy.
  fake.state.refused = true;
  await app.github.pull(made.id);
  snap = await (await p.get('/snapshot')).json();
  assert.match(snap.githubLive[made.id].error, /GitHub refused the acme app/);
  assert.equal(snap.github.spaces[launch.id].failing, 1);
  fake.state.refused = false;
  await app.github.pull(made.id);
  snap = await (await p.get('/snapshot')).json();
  assert.equal(snap.githubLive[made.id].error, null);

  // The owner removes GitHub: pages keep their last copy and say who stopped them.
  const benRemoves = await b.send(`/github/spaces/${launch.id}`, {}, 'DELETE');
  assert.equal(benRemoves.status, 403);
  await p.send(`/github/spaces/${launch.id}`, {}, 'DELETE');
  snap = await (await p.get('/snapshot')).json();
  assert.deepEqual(snap.github.spaces, {});
  assert.match(
    snap.githubLive[made.id].error,
    /Not syncing: Priya removed GitHub from this workspace\. It keeps its last copy\./,
  );
  const calls = fake.state.calls;
  await app.github.pull(made.id);
  assert.equal(fake.state.calls, calls, 'nothing is read from GitHub once it is removed');
  assert.match((await store.resource(made.id))!.body, /^\*\*Closed\*\* issue/);
  snap = await (await p.get('/snapshot')).json();
  assert.match(snap.githubLive[made.id].error, /Priya removed GitHub/);
});

test('github: a server without the app keys names them', async () => {
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
    env: {},
  });
  opened.push(app);
  const dylan = await app.store.createHuman('Dylan');
  assert.deepEqual(await app.github.info(dylan.id), {
    ready: false,
    missing: [
      'GITHUB_APP_ID',
      'GITHUB_APP_SLUG',
      'GITHUB_APP_PRIVATE_KEY',
      'GITHUB_CLIENT_ID',
      'GITHUB_CLIENT_SECRET',
    ],
    spaces: {},
  });
});
