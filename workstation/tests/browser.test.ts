import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import { isPrivateAddress, mayVisit } from '../server/browser/guard.ts';
import { addressFor } from '../server/browser/address.ts';

const closing: (() => unknown)[] = [];
after(async () => {
  for (const close of closing) await close();
});

test('shared browser: private addresses are refused, and the address bar searches the chosen engine', async () => {
  for (const a of [
    '127.0.0.1',
    '10.1.2.3',
    '169.254.169.254',
    '192.168.0.9',
    '::1',
    '::ffff:127.0.0.1',
    'fd00::1',
  ])
    assert.equal(isPrivateAddress(a), true, a);
  for (const a of ['93.184.216.34', '2606:4700::1111']) assert.equal(isPrivateAddress(a), false, a);
  assert.equal(await mayVisit('file:///etc/passwd'), false);
  assert.equal(await mayVisit('chrome://settings'), false);
  assert.equal(await mayVisit('http://localhost:4174/api/snapshot'), false);
  assert.equal(await mayVisit('http://169.254.169.254/latest/meta-data'), false);
  assert.equal(await mayVisit('data:text/html,hi'), true);
  assert.equal(addressFor(''), 'https://www.google.com/');
  assert.equal(
    addressFor('q1 travel budget'),
    'https://www.google.com/search?q=q1%20travel%20budget',
  );
  assert.equal(
    addressFor('q1 travel budget', 'duckduckgo'),
    'https://duckduckgo.com/?q=q1%20travel%20budget',
  );
  assert.equal(addressFor('example.com/pricing'), 'https://example.com/pricing');
  assert.equal(addressFor('https://a.b/c'), 'https://a.b/c');
  assert.equal(
    addressFor('https://www.google.com/ navan pricing'),
    'https://www.google.com/search?q=https%3A%2F%2Fwww.google.com%2F%20navan%20pricing',
    'words with spaces are a search, never a broken address',
  );

  // The proxy every connection goes through refuses this machine, by name or number.
  const inside = createServer((_req, res) => res.end('secret'));
  await new Promise<void>((r) => inside.listen(0, '127.0.0.1', r));
  closing.push(() => inside.close());
  const guard = '../../browser-service/guard.ts';
  const { guardProxy } = await import(guard);
  const proxy = await guardProxy();
  closing.push(proxy.close);
  const port = (inside.address() as AddressInfo).port;
  const through = (path: string) =>
    new Promise<number>((resolve) => {
      const p = new URL(proxy.url);
      request({ host: p.hostname, port: p.port, path, method: 'GET' }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }).end();
    });
  assert.equal(await through(`http://127.0.0.1:${port}/`), 403);
  assert.equal(await through(`http://localhost:${port}/`), 403);
});

/**
 * A browser service for the test, like the one on its own server in production. Only where a
 * Chromium is installed (CI); a person's own machine never needs one.
 */
async function browserService() {
  try {
    // The service is its own package (browser-service/), installed only where it runs: CI or Railway.
    const where = '../../browser-service/service.ts';
    const { startService } = await import(where);
    const service = await startService({
      token: 'test-token-that-is-long-enough-123',
      port: 0,
      host: '127.0.0.1',
      allowHosts: ['127.0.0.1'],
      headless: true,
    });
    closing.push(() => service.close());
    return service.endpoint;
  } catch {
    return null;
  }
}

test('shared browser: the team watches one real Chrome, one drives, and agents can read the open tab', async (t) => {
  const endpoint = await browserService();
  if (!endpoint) return t.skip('No Chromium here; CI runs the browser service.');
  const site = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(
      '<title>Vendor quote</title><h1>Travel quote</h1><p>Flights and hotel: $2,100</p><input id="q" autofocus oninput="document.title = this.value">',
    );
  });
  await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
  closing.push(() => site.close());
  const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
    browserHosts: ['127.0.0.1'],
    browserService: endpoint,
  });
  closing.push(() => app.close());
  const { store } = app;
  const priya = await store.createHuman('Priya');
  const sam = await store.createHuman('Sam');
  const project = await store.createProject(priya.id, 'Northwind');
  await store.addMember(priya.id, project.id, sam.id);
  const page = await store.createResource(priya.id, {
    spaceId: project.id,
    kind: 'browser',
    body: '',
  });
  assert.equal(page.title, 'Browser');
  assert.match(page.body, /google\.com/, 'opens on Google unless the team picks another');

  // Two people watching: each gets the same frames and state.
  const viewer = () => {
    const seen: any[] = [];
    const res = Object.assign(new EventEmitter(), {
      write: (line: string) => line.startsWith('data:') && seen.push(JSON.parse(line.slice(6))),
      end: () => {},
    });
    return { res, seen };
  };
  const a = viewer();
  const b = viewer();
  await app.browsers.watch(page.id, priya.id, a.res as any);
  await app.browsers.watch(page.id, sam.id, b.res as any);

  await app.browsers.input(page.id, priya.id, { t: 'go', url });
  const until = async (check: () => boolean | Promise<boolean>, what: string) => {
    for (let i = 0; i < 100 && !(await check()); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(await check(), what);
  };
  await until(
    async () => /\$2,100/.test((await store.resource(page.id))!.body),
    'the open tab is kept for agents',
  );
  await until(() => b.seen.some((m) => m.t === 'frame'), 'the other person sees the screen');
  const state = b.seen.filter((m) => m.t === 'state').at(-1);
  assert.equal(state.driver, priya.id);
  assert.deepEqual(state.watching.sort(), [priya.id, sam.id].sort());

  // One driver at a time: Sam is told, until he takes control.
  await assert.rejects(
    app.browsers.input(page.id, sam.id, { t: 'key', key: 'a' }),
    /Priya is driving/,
  );
  await app.browsers.input(page.id, sam.id, { t: 'take' });
  // Keys typed while one was on its way arrive together, and land in order.
  await app.browsers.input(page.id, sam.id, { t: 'key', key: 'h' });
  await app.browsers.input(page.id, sam.id, { t: 'keys', keys: ['i', '!', 'Backspace', 'y'] });
  await until(
    () => a.seen.some((m) => m.t === 'titles' && Object.values(m.titles).includes('hiy')),
    'what Sam typed reaches the page, in order',
  );
  await app.browsers.input(page.id, sam.id, { t: 'move', x: 0.5, y: 0.5 });
  await until(
    () => a.seen.some((m) => m.t === 'pointers' && m.pointers[sam.id]?.x === 0.5),
    'Priya sees where Sam points',
  );

  // Private addresses stay out of reach, whatever is typed.
  await app.browsers.input(page.id, sam.id, { t: 'go', url: 'http://169.254.169.254/' });
  // What the page keeps is written when the error page loads, a moment after the refusal.
  await until(
    async () => /chrome-error/.test((await store.resource(page.id))!.body),
    'the blocked address shows an error instead',
  );
  const blocked = (await store.resource(page.id))!.body;
  assert.doesNotMatch(blocked, /169\.254/);

  // A body sent from outside never changes what a browser page says it shows.
  const http = await new Promise<string>((resolve) =>
    app.server.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(app.server.address() as AddressInfo).port}`),
    ),
  );
  const join = await fetch(`${http}/api/join`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-workstation': '1' },
    body: JSON.stringify({ userId: priya.id }),
  });
  const cookie = join.headers.get('set-cookie')!.split(';')[0];
  await fetch(`${http}/api/resources/${page.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-workstation': '1', cookie },
    body: JSON.stringify({
      title: 'Research',
      body: JSON.stringify({ tabs: [], active: 0, text: 'fake' }),
    }),
  });
  assert.equal((await store.resource(page.id))!.title, 'Research');
  assert.equal((await store.resource(page.id))!.body, blocked);
});

test('shared browser: when the service restarts, watchers are let go and the page reopens', async (t) => {
  const first = await browserService();
  if (!first) return t.skip('No Chromium here; CI runs the browser service.');
  const where = '../../browser-service/service.ts';
  const { startService } = await import(where);
  const token = 'restart-token-that-is-long-enough-1';
  const site = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<title>Kept</title><h1>Kept across a restart</h1>');
  });
  await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
  closing.push(() => site.close());
  const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/kept`;
  const start = (port: number) =>
    startService({ token, port, host: '127.0.0.1', allowHosts: ['127.0.0.1'], headless: true });
  let service = await start(0);
  const port = service.port;
  closing.push(() => service.close());
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
    browserHosts: ['127.0.0.1'],
    browserService: service.endpoint,
  });
  closing.push(() => app.close());
  const { store } = app;
  const lee = await store.createHuman('Lee');
  const project = await store.createProject(lee.id, 'Restart');
  const page = await store.createResource(lee.id, {
    spaceId: project.id,
    kind: 'browser',
    body: '',
  });
  const seen: any[] = [];
  let ended = false;
  const res = Object.assign(new EventEmitter(), {
    write: (line: string) => line.startsWith('data:') && seen.push(JSON.parse(line.slice(6))),
    end: () => {
      ended = true;
      res.emit('close');
    },
  });
  await app.browsers.watch(page.id, lee.id, res as any);
  const until = async (check: () => boolean | Promise<boolean>, what: string) => {
    for (let i = 0; i < 100 && !(await check()); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(await check(), what);
  };
  await until(() => seen.some((m) => m.t === 'frame'), 'the screen shows');
  await app.browsers.input(page.id, lee.id, { t: 'go', url });
  await until(
    async () => (await store.resource(page.id))!.body.includes('/kept'),
    'the open tab is kept',
  );

  await service.close();
  await until(() => ended, 'the watcher is let go, so their page connects again');
  assert.ok(seen.some((m) => m.t === 'error' && /restarted/.test(m.text)));
  assert.match(
    (await store.resource(page.id))!.body,
    /\/kept/,
    'tabs closing with the browser leave what was kept alone',
  );

  // The service is back where it was: watching again reopens the page with the tab it had.
  service = await start(port);
  const again: any[] = [];
  const res2 = Object.assign(new EventEmitter(), {
    write: (line: string) => line.startsWith('data:') && again.push(JSON.parse(line.slice(6))),
    end: () => {},
  });
  await app.browsers.watch(page.id, lee.id, res2 as any);
  for (let i = 0; i < 100 && !again.some((m) => m.t === 'frame'); i++)
    await new Promise((r) => setTimeout(r, 50));
  if (!again.some((m) => m.t === 'frame'))
    console.log(
      'DIAG',
      JSON.stringify(again.map((m) => (m.t === 'state' ? m : { t: m.t, text: m.text }))),
      JSON.stringify(seen.map((m) => (m.t === 'frame' ? 'frame' : m))).slice(0, 3000),
    );
  await until(() => again.some((m) => m.t === 'frame'), 'the reopened page streams again');
  await until(
    () => again.some((m) => m.t === 'state' && m.tabs[0]?.url === url),
    'with the tab it had',
  );
});
