import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';

const opened: { close(): Promise<void> | void }[] = [];
afterEach(async () => {
  for (const x of opened.splice(0)) await x.close();
});

const readBody = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let text = '';
    req.on('data', (c) => (text += c));
    req.on('end', () => resolve(text));
  });

/**
 * A stand-in for outside MCP servers on one port: `/open/mcp` needs nothing, `/locked/mcp` signs in
 * through OAuth with dynamic registration and PKCE, `/keyed/mcp` takes a fixed key.
 */
async function fakeServers() {
  const state = { challenge: '', revoked: false, registered: 0 };
  const tools = [
    { name: 'lookup', description: 'Looks a thing up.', annotations: { readOnlyHint: true } },
    { name: 'write_note', description: 'Writes a note.' },
  ];
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    const body = req.method === 'POST' ? await readBody(req) : '';
    if (url.pathname.endsWith('/mcp') && !url.pathname.startsWith('/.well-known')) {
      const auth = req.headers.authorization ?? '';
      if (url.pathname === '/locked/mcp' && (auth !== 'Bearer good-token' || state.revoked))
        return json(
          401,
          {},
          {
            'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/locked/mcp"`,
          },
        );
      if (url.pathname === '/keyed/mcp' && auth !== 'Bearer k-123') return json(401, {});
      const msg = JSON.parse(body);
      if (!('id' in msg)) {
        res.writeHead(202);
        return res.end();
      }
      if (msg.method === 'initialize')
        return json(
          200,
          { jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'fake', title: 'Fake' } } },
          { 'mcp-session-id': 's1' },
        );
      if (msg.method === 'tools/list') {
        // Answered as a server-sent stream, as many servers do.
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        return res.end(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools } })}\n\n`,
        );
      }
      return json(200, { jsonrpc: '2.0', id: msg.id, error: { message: 'no' } });
    }
    if (url.pathname === '/.well-known/oauth-protected-resource/locked/mcp')
      return json(200, { resource: `${base}/locked/mcp`, authorization_servers: [base] });
    if (url.pathname === '/.well-known/oauth-authorization-server')
      return json(200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
      });
    if (url.pathname === '/register') {
      state.registered++;
      const asked = JSON.parse(body);
      assert.equal(asked.token_endpoint_auth_method, 'none');
      return json(201, { client_id: 'client-1', redirect_uris: asked.redirect_uris });
    }
    if (url.pathname === '/token') {
      const form = new URLSearchParams(body);
      const verified =
        createHash('sha256')
          .update(form.get('code_verifier') ?? '')
          .digest('base64url') === state.challenge;
      if (form.get('code') !== 'the-code' || !verified || form.get('client_id') !== 'client-1')
        return json(400, { error: 'invalid_grant' });
      return json(200, { access_token: 'good-token', refresh_token: 'r-1', expires_in: 3600 });
    }
    json(404, {});
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  opened.push({ close: () => new Promise<void>((r) => server.close(() => r())) });
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, state };
}

async function setup(local = true) {
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
    mcpCheckEvery: 0,
    ...(local ? { mcpNet: { fetch, mayReach: async () => true, insecure: true } } : {}),
  });
  opened.push(app);
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const as = async (userId: string) => {
    const cookie = `sw_session=${await app.store.createSession(userId)}`;
    const h = { 'content-type': 'application/json', 'x-workstation': '1', cookie };
    return {
      get: (path: string) =>
        fetch(`${base}/api${path}`, { headers: { cookie }, redirect: 'manual' }),
      send: (path: string, body: unknown, method = 'POST') =>
        fetch(`${base}/api${path}`, { method, headers: h, body: JSON.stringify(body) }),
      snap: async () => (await fetch(`${base}/api/snapshot`, { headers: { cookie } })).json(),
    };
  };
  return { app, as };
}

test('mcp servers: added to a workspace, seen by its members only, with tools and health', async () => {
  const fake = await fakeServers();
  const { app, as } = await setup();
  const priya = await app.store.createHuman('Priya');
  const ben = await app.store.createHuman('Ben');
  const omar = await app.store.createHuman('Omar');
  const launch = await app.store.createProject(priya.id, 'Launch');
  await app.store.addMember(priya.id, launch.id, ben.id);
  const p = await as(priya.id);
  const b = await as(ben.id);
  const o = await as(omar.id);

  // A server that needs no sign-in is added at once, named by itself, with its tools.
  const res = await p.send('/mcp-servers', { spaceId: launch.id, url: `${fake.base}/open/mcp` });
  assert.equal(res.status, 200);
  const { added } = await res.json();
  assert.equal(added.name, 'Fake');
  assert.equal(added.status, 'ready');
  assert.deepEqual(
    added.tools.map((t: any) => [t.name, t.readOnly]),
    [
      ['lookup', true],
      ['write_note', false],
    ],
  );

  // Members see it; someone outside the workspace neither sees nor adds to it.
  assert.equal((await b.snap()).mcpServers.length, 1);
  assert.equal((await o.snap()).mcpServers.length, 0);
  const sneaky = await o.send('/mcp-servers', { spaceId: launch.id, url: `${fake.base}/open/mcp` });
  assert.equal(sneaky.status, 403);

  // Only whoever added it, or the owner, takes it out.
  assert.equal((await b.send(`/mcp-servers/${added.id}`, {}, 'DELETE')).status, 403);
  assert.equal((await p.send(`/mcp-servers/${added.id}`, {}, 'DELETE')).status, 200);
  assert.equal((await b.snap()).mcpServers.length, 0);
});

test('mcp servers: one that signs in through OAuth is added on the way back, and never shows its token', async () => {
  const fake = await fakeServers();
  const { app, as } = await setup();
  const priya = await app.store.createHuman('Priya');
  const ben = await app.store.createHuman('Ben');
  const launch = await app.store.createProject(priya.id, 'Launch');
  await app.store.addMember(priya.id, launch.id, ben.id);
  const p = await as(priya.id);
  const b = await as(ben.id);

  const res = await p.send('/mcp-servers', { spaceId: launch.id, url: `${fake.base}/locked/mcp` });
  const { signIn } = await res.json();
  const out = new URL(signIn);
  assert.equal(out.pathname, '/authorize');
  assert.equal(out.searchParams.get('client_id'), 'client-1');
  assert.equal(out.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(out.searchParams.get('resource'), `${fake.base}/locked/mcp`);
  assert.match(out.searchParams.get('redirect_uri')!, /\/api\/mcp-servers\/callback$/);
  fake.state.challenge = out.searchParams.get('code_challenge')!;
  const state = out.searchParams.get('state')!;
  assert.equal((await p.snap()).mcpServers.length, 0, 'nothing is added before the sign-in');

  // Someone else can't finish Priya's sign-in.
  const stolen = await b.get(`/mcp-servers/callback?code=the-code&state=${state}`);
  assert.match(decodeURIComponent(stolen.headers.get('location')!), /connect-error=.*expired/);

  // That state is used up now; Priya starts again and comes back.
  const again = new URL(
    (
      await (
        await p.send('/mcp-servers', { spaceId: launch.id, url: `${fake.base}/locked/mcp` })
      ).json()
    ).signIn,
  );
  fake.state.challenge = again.searchParams.get('code_challenge')!;
  const back = await p.get(
    `/mcp-servers/callback?code=the-code&state=${again.searchParams.get('state')}`,
  );
  assert.equal(back.status, 302);
  assert.match(back.headers.get('location')!, /connected=mcp&space=/);

  const snap = await b.snap();
  assert.equal(snap.mcpServers.length, 1);
  assert.equal(snap.mcpServers[0].auth, 'oauth');
  assert.equal(snap.mcpServers[0].addedBy, priya.id);
  assert.equal(snap.mcpServers[0].tools.length, 2);
  assert.doesNotMatch(JSON.stringify(snap), /good-token|r-1|client-1/);

  // When the service stops accepting it, a check says it needs signing in again.
  fake.state.revoked = true;
  const checked = await (await b.send(`/mcp-servers/${snap.mcpServers[0].id}/check`, {})).json();
  assert.equal(checked.status, 'sign-in');
  assert.match(checked.error, /Sign in again/);
});

test('mcp servers: a key is checked before it is kept', async () => {
  const fake = await fakeServers();
  const { app, as } = await setup();
  const priya = await app.store.createHuman('Priya');
  const launch = await app.store.createProject(priya.id, 'Launch');
  const p = await as(priya.id);
  const url = `${fake.base}/keyed/mcp`;
  const wrong = await p.send('/mcp-servers', { spaceId: launch.id, url, key: 'nope' });
  assert.equal(wrong.status, 400);
  assert.match((await wrong.json()).error, /did not accept that key/);
  const right = await (
    await p.send('/mcp-servers', { spaceId: launch.id, url, key: 'k-123' })
  ).json();
  assert.equal(right.added.auth, 'key');
  assert.equal(right.added.status, 'ready');
  // A catalog entry that takes a key asks for one first.
  const github = await p.send('/mcp-servers', { spaceId: launch.id, catalogId: 'github' });
  assert.match((await github.json()).error, /Paste a GitHub personal access token/);
});

test('mcp servers: only https addresses on the public web', async () => {
  const { app, as } = await setup(false);
  const priya = await app.store.createHuman('Priya');
  const launch = await app.store.createProject(priya.id, 'Launch');
  const p = await as(priya.id);
  const plain = await p.send('/mcp-servers', { spaceId: launch.id, url: 'http://example.com/mcp' });
  assert.match((await plain.json()).error, /Only https/);
  const inside = await p.send('/mcp-servers', { spaceId: launch.id, url: 'https://127.0.0.1/mcp' });
  assert.match((await inside.json()).error, /not reachable from Sandbox/);
  const metadata = await p.send('/mcp-servers', {
    spaceId: launch.id,
    url: 'https://169.254.169.254/mcp',
  });
  assert.match((await metadata.json()).error, /not reachable from Sandbox/);
});
