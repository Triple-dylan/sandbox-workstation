import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import { pageText, readLink } from '../server/library.ts';
import type { Embedder } from '../server/agents/embed.ts';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

/** A small web site to save links from: an article, a text file, a redirect, a picture. */
async function site() {
  const server = http.createServer((req, res) => {
    if (req.url === '/article')
      return res
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        .end(
          `<html><head><title>Ignored title</title><meta property="og:title" content="Pricing &amp; plans"><meta name="description" content="How the tiers work."></head><body><nav>Home | About</nav><article><h1>Pricing</h1><p>The team plan is <b>$12</b> a seat.</p><ul><li>Annual billing</li><li>Cancel any time</li></ul><script>track()</script></article><footer>© Acme</footer></body></html>`,
        );
    if (req.url === '/notes.txt')
      return res
        .writeHead(200, { 'content-type': 'text/plain' })
        .end('Meeting notes\nShip Friday.');
    if (req.url === '/moved') return res.writeHead(302, { location: '/article' }).end();
    if (req.url === '/inside')
      return res.writeHead(302, { location: 'http://169.254.169.254/latest' }).end();
    if (req.url === '/logo.png')
      return res.writeHead(200, { 'content-type': 'image/png' }).end('png');
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => new Promise((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Stand-in vectors: "cost" and "price" mean the same thing here, nothing else does. */
const embedder: Embedder = {
  id: 'test',
  async embed(texts) {
    return texts.map((t) => {
      const v = new Float32Array(512);
      if (/price|pricing|cost|\$/i.test(t)) v[0] = 1;
      else v[1] = 1;
      return v;
    });
  },
};

async function setup() {
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
    embedder,
    maintenanceDelayMs: 5,
    env: {},
    linkHosts: ['127.0.0.1'],
  });
  closers.push(() => app.close());
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const { store } = app;
  const dylan = await store.createHuman('Dylan');
  const maya = await store.createHuman('Maya');
  const sam = await store.createHuman('Sam');
  const launch = await store.createProject(dylan.id, 'Launch');
  await store.addMember(dylan.id, launch.id, maya.id);
  const call = async (as: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}/api${path}`, {
      method: body === undefined ? 'GET' : path.startsWith('/resources/') ? 'PATCH' : 'POST',
      headers: {
        'content-type': 'application/json',
        'x-workstation': '1',
        cookie: `sw_session=${await store.createSession(as)}`,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, data: (await res.json()) as any };
  };
  return { app, store, dylan, maya, sam, launch, call };
}

test('library: a web page read as text, without menus, scripts or footers', () => {
  const page = pageText(
    '<title>T</title><body><header>Menu</header><main><h2>Notes</h2><p>One &amp; two&nbsp;three &#8212; four</p></main><footer>x</footer></body>',
  );
  assert.equal(page.title, 'T');
  assert.equal(page.text, '### Notes\n\nOne & two three — four');
});

test('library: a saved link keeps the page text and where it came from', async () => {
  const web = await site();
  const { dylan, maya, launch, call } = await setup();
  const saved = await call(dylan.id, '/library/link', { spaceId: launch.id, url: `${web}/moved` });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const page = saved.data.page;
  assert.equal(saved.data.read, true);
  assert.equal(page.kind, 'doc');
  assert.equal(page.title, 'Pricing & plans');
  assert.equal(page.library, true);
  assert.equal(page.source.type, 'link');
  assert.equal(page.source.url, `${web}/article`, 'the address after the redirect');
  assert.match(page.body, /^> How the tiers work\./);
  assert.match(page.body, /The team plan is \$12 a seat\./);
  assert.match(page.body, /- Annual billing\n- Cancel any time/);
  assert.doesNotMatch(page.body, /Home \| About|track\(\)|© Acme/);

  const text = await call(maya.id, '/library/link', {
    spaceId: launch.id,
    url: `${web}/notes.txt`,
  });
  assert.equal(text.data.page.title, 'notes.txt');
  assert.equal(text.data.page.body, 'Meeting notes\nShip Friday.');

  // A file that isn't a page, or a page that is gone, is still kept, saying it couldn't be read.
  const picture = await call(dylan.id, '/library/link', {
    spaceId: launch.id,
    url: `${web}/logo.png`,
  });
  assert.equal(picture.data.read, false);
  assert.match(picture.data.page.body, /could not read this page.*image\/png/);
  const gone = await call(dylan.id, '/library/link', { spaceId: launch.id, url: `${web}/nope` });
  assert.match(gone.data.page.body, /answered 404/);

  const listed = await call(maya.id, `/library?spaceId=${launch.id}`);
  assert.equal(listed.data.pageIds.length, 4);
});

test('library: links are refused inside a private network, and from outside the workspace', async () => {
  const web = await site();
  const { dylan, sam, launch, call } = await setup();
  for (const url of [
    'http://169.254.169.254/latest/meta-data',
    'http://localhost:8080/',
    'http://10.0.0.5/',
    'file:///etc/passwd',
    'not a link',
  ]) {
    const refused = await call(dylan.id, '/library/link', { spaceId: launch.id, url });
    assert.equal(refused.status, 400, url);
  }
  // A public page that sends the server somewhere private is stopped at the redirect.
  const sneaky = await call(dylan.id, '/library/link', {
    spaceId: launch.id,
    url: `${web}/inside`,
  });
  assert.equal(sneaky.status, 400);
  // Without the test's allowance, the local site itself is private too.
  await assert.rejects(() => readLink(`${web}/article`), /private network/);
  const outsider = await call(sam.id, '/library/link', {
    spaceId: launch.id,
    url: `${web}/article`,
  });
  assert.equal(outsider.status, 403);
  assert.equal((await call(sam.id, `/library?spaceId=${launch.id}`)).status, 403);
});

test('library: what it holds, who can see it, and searching it by words and meaning', async () => {
  const { store, dylan, maya, launch, call } = await setup();
  const brought = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Interview transcript',
    body: 'Customers said onboarding was slow.',
    source: { name: 'interview.vtt', type: 'transcript' },
  });
  const note = await call(dylan.id, '/resources', {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Price list',
    body: 'Starter costs $8. Team costs $12.',
    library: true,
  });
  assert.equal(note.data.library, true);
  const plain = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Scratch',
    body: 'onboarding ideas',
  });
  const secret = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Private brief',
    body: 'onboarding budget',
    visibility: 'private',
    library: true,
  });
  const ids = async (as: string) =>
    (await call(as, `/library?spaceId=${launch.id}`)).data.pageIds as string[];
  assert.deepEqual(new Set(await ids(dylan.id)), new Set([brought.id, note.data.id, secret.id]));
  assert.deepEqual(new Set(await ids(maya.id)), new Set([brought.id, note.data.id]));

  // Adding a page to the library, pinning one for every agent, and taking one out.
  await call(maya.id, `/resources/${plain.id}`, { library: true });
  assert.ok((await ids(maya.id)).includes(plain.id));
  await call(maya.id, `/resources/${plain.id}`, { library: false });
  assert.ok(!(await ids(maya.id)).includes(plain.id));
  await call(dylan.id, `/resources/${plain.id}`, { pinned: true });
  assert.ok((await ids(maya.id)).includes(plain.id), 'pinned pages are read by every agent');
  await call(dylan.id, `/resources/${plain.id}`, { pinned: false });
  // Renaming a link name keeps a page in the library.
  await call(dylan.id, `/resources/${note.data.id}`, { name: 'prices' });
  assert.equal((await store.resource(note.data.id))!.library, true);
  // Archived pages leave it.
  await call(dylan.id, `/resources/${brought.id}`, { archived: true });
  assert.ok(!(await ids(dylan.id)).includes(brought.id));
  await call(dylan.id, `/resources/${brought.id}`, { archived: false });

  const search = async (as: string, q: string) =>
    (await call(as, `/library?spaceId=${launch.id}&q=${encodeURIComponent(q)}`)).data.hits as {
      pageId: string;
      text: string;
    }[];
  const words = await search(maya.id, 'onboarding');
  assert.equal(words[0]?.pageId, brought.id);
  assert.ok(
    words.every((h) => h.pageId !== plain.id && h.pageId !== secret.id),
    'only library pages Maya can read, not Scratch or the private brief',
  );
  // "pricing" isn't in the price list, but means the same thing.
  const meaning = await search(maya.id, 'pricing');
  assert.equal(meaning[0]?.pageId, note.data.id);
  assert.ok((await search(dylan.id, 'budget')).some((h) => h.pageId === secret.id));
});

test('library: outside agents list it over MCP', async () => {
  const { app, store, dylan, launch } = await setup();
  await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Brand rules',
    body: 'Use sentence case.',
    library: true,
  });
  await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Draft',
    body: 'x',
  });
  const { token } = await app.seats.create(dylan.id, { name: 'Codex', spaceId: launch.id });
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token.token}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list_library', arguments: { workspace_id: launch.id } },
    }),
  });
  const body = (await res.json()) as any;
  const listed = JSON.parse(body.result.content[0].text);
  assert.deepEqual(
    listed.map((p: any) => p.title),
    ['Brand rules'],
  );
});
