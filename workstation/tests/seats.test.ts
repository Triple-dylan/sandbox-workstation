import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import type { AgentResult, AgentRuntime } from '../server/agents/runtime.ts';

const opened: Awaited<ReturnType<typeof createApp>>[] = [];
afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

async function setup(runtime: AgentRuntime = scriptedRuntime) {
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime,
    maintenanceDelayMs: 5,
  });
  opened.push(app);
  const { store, seats, engine } = app;
  const dylan = await store.createHuman('Dylan');
  const maya = await store.createHuman('Maya');
  const sam = await store.createHuman('Sam');
  const launch = await store.createProject(dylan.id, 'Launch');
  await store.addMember(dylan.id, launch.id, maya.id);
  const other = await store.createProject(sam.id, 'Other');
  const snap = (userId: string) =>
    store.snapshot(userId, [], { id: runtime.id, label: runtime.label });
  const general = (await snap(dylan.id)).conversations.find(
    (c) => c.kind === 'channel' && c.spaceId === launch.id,
  )!;
  return { app, store, seats, engine, dylan, maya, sam, launch, other, snap, general };
}

test('seats: a token is shown once, only its hash is kept, and it stops when revoked or retired', async () => {
  const { store, seats, dylan, maya } = await setup();
  const { seat, token } = await seats.create(dylan.id, { name: 'Claude Code', purpose: 'Codes' });
  assert.equal(seat.agent.role, 'outside');
  assert.equal(seat.agent.ownerId, dylan.id);
  assert.match(token.token, /^sbx_[\w-]{40,}$/);
  assert.equal((await seats.agentForToken(token.token))?.id, seat.agent.id);
  const stored = await store.sql.all('select * from agent_tokens');
  assert.equal(stored.length, 1);
  assert.ok(!JSON.stringify(stored).includes(token.token), 'the token itself is never stored');
  assert.equal(await seats.agentForToken('sbx_not-a-real-token'), null);
  assert.equal(await seats.agentForToken(undefined), null);
  // Listing never shows a token again; it notes when one was last used.
  const listed = (await seats.mine(dylan.id))[0];
  assert.ok(!JSON.stringify(listed).includes(token.token));
  assert.ok(listed.tokens[0].lastUsedAt);
  // Only the owner makes or revokes tokens.
  await assert.rejects(() => seats.newToken(maya.id, seat.agent.id, 'mine'), /Not available/);
  const second = await seats.newToken(dylan.id, seat.agent.id, 'Laptop');
  await assert.rejects(() => seats.revokeToken(maya.id, seat.agent.id, second.id), /Not available/);
  await seats.revokeToken(dylan.id, seat.agent.id, second.id);
  assert.equal(await seats.agentForToken(second.token), null);
  assert.equal((await seats.agentForToken(token.token))?.id, seat.agent.id);
  // Retiring stops every token.
  await assert.rejects(() => seats.retire(maya.id, seat.agent.id));
  await seats.retire(dylan.id, seat.agent.id);
  assert.equal(await seats.agentForToken(token.token), null);
  await assert.rejects(() => seats.newToken(dylan.id, seat.agent.id, 'again'), /retired/);
});

test('seats: a seat reads what its workspaces share, like a member, and nothing private', async () => {
  const { store, seats, dylan, maya, sam, launch, other, snap } = await setup();
  const { seat } = await seats.create(dylan.id, { name: 'Codex', spaceId: launch.id });
  const codex = seat.agent.id;
  assert.deepEqual((await seats.seat(codex)).spaceIds, [launch.id]);
  const shared = await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'doc',
    body: 'Plan',
  });
  const mayaDraft = await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'doc',
    body: 'Draft',
    visibility: 'private',
  });
  const dylanDraft = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'doc',
    body: 'Mine',
    visibility: 'private',
  });
  const personal = (await snap(dylan.id)).spaces.find((s) => s.kind === 'personal')!;
  const diary = await store.createResource(dylan.id, {
    spaceId: personal.id,
    kind: 'doc',
    body: 'x',
  });
  const elsewhere = await store.createResource(sam.id, {
    spaceId: other.id,
    kind: 'doc',
    body: 'y',
  });
  assert.ok(await store.canReadResource(codex, shared));
  // Unlike a personal agent, a seat does not act with its owner's access.
  assert.equal(await store.canReadResource(codex, dylanDraft), false);
  assert.equal(await store.canReadResource(codex, mayaDraft), false);
  assert.equal(await store.canReadResource(codex, diary), false);
  assert.equal(await store.canReadResource(codex, elsewhere), false);
  // A private page can be opened to it by name, as to a person.
  await store.setGrant(dylan.id, dylanDraft.id, codex, true);
  assert.ok(await store.canReadResource(codex, dylanDraft));
  // Teammates see it as a member of the workspace.
  assert.ok((await snap(maya.id)).users.some((u) => u.id === codex));
  assert.ok(
    (await snap(maya.id)).members.some((m) => m.userId === codex && m.spaceId === launch.id),
  );
  assert.ok(!(await snap(sam.id)).users.some((u) => u.id === codex));
});

test('seats: only the owner brings a seat into spaces they are in; the owner or space owner takes it out', async () => {
  const { store, seats, dylan, maya, sam, launch, other, snap } = await setup();
  const personal = (await snap(dylan.id)).spaces.find((s) => s.kind === 'personal')!;
  await assert.rejects(
    () => seats.create(dylan.id, { name: 'X', spaceId: other.id }),
    /Not a member/,
    'not into a workspace the owner is not in',
  );
  await assert.rejects(() => seats.create(dylan.id, { name: 'X', spaceId: personal.id }), /shared/);
  await assert.rejects(() => seats.create(dylan.id, { name: '  ' }), /name/);
  const mine = (await seats.create(maya.id, { name: 'Hermes' })).seat.agent.id;
  assert.deepEqual((await seats.seat(mine)).spaceIds, []);
  await assert.rejects(() => seats.join(dylan.id, mine, launch.id), /Not available/);
  await seats.join(maya.id, mine, launch.id);
  assert.ok(await store.isMember(mine, launch.id));
  await assert.rejects(() => seats.leave(sam.id, mine, launch.id), /Only its owner/);
  // The workspace's owner can take someone else's seat out.
  await seats.leave(dylan.id, mine, launch.id);
  assert.equal(await store.isMember(mine, launch.id), false);
  await seats.join(maya.id, mine, launch.id);
  await seats.leave(maya.id, mine, launch.id);
  assert.equal(await store.isMember(mine, launch.id), false);
  // Its owner edits its name and purpose; nobody else does.
  assert.equal((await store.updateAgent(maya.id, mine, { name: 'Hermes 2' })).name, 'Hermes 2');
  await assert.rejects(() => store.updateAgent(dylan.id, mine, { name: 'Taken' }));
});

test('seats: a message to a seat waits for it; Sandbox never answers in its place', async () => {
  const ranAs: string[] = [];
  const counting: AgentRuntime = {
    ...scriptedRuntime,
    async run(task): Promise<AgentResult> {
      ranAs.push(task.agent.name);
      return scriptedRuntime.run(task);
    },
  };
  const { store, seats, engine, dylan, maya, launch, general, snap } = await setup(counting);
  const grok = (await seats.create(dylan.id, { name: 'Grok', spaceId: launch.id })).seat.agent;
  assert.ok((await store.addressableAgents(maya.id, general)).some((a) => a.id === grok.id));
  await store.postMessage(maya.id, {
    conversationId: general.id,
    text: '@Grok what changed today?',
    addressedTo: grok.id,
  });
  await engine.idle();
  const after = (await snap(maya.id)).messages.filter((m) => m.conversationId === general.id);
  assert.equal(after.at(-1)?.addressedTo, grok.id);
  assert.equal(after.at(-1)?.authorId, maya.id, 'nothing answered for the seat');
  assert.ok(!ranAs.includes('Grok'), 'the model never ran as the seat');
  assert.equal(
    (await snap(maya.id)).jobs.filter((j) => j.agentId === grok.id).length,
    0,
    'no job runs as the seat',
  );
  // The seat writes as itself, where it is a member.
  const reply = await store.postMessage(grok.id, {
    conversationId: general.id,
    text: 'Two merges.',
  });
  assert.equal(reply.authorId, grok.id);
});

test('http: seat routes need the owner signed in and the app header', async () => {
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
  });
  opened.push(app);
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const h = { 'content-type': 'application/json', 'x-workstation': '1' };
  assert.equal((await fetch(`${base}/api/seats`)).status, 401);
  const join = await fetch(`${base}/api/join`, {
    method: 'POST',
    headers: h,
    body: JSON.stringify({ name: 'Dylan' }),
  });
  const cookie = join.headers.get('set-cookie')!.split(';')[0];
  const forged = await fetch(`${base}/api/seats`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Codex' }),
  });
  assert.equal(forged.status, 403);
  const made = await (
    await fetch(`${base}/api/seats`, {
      method: 'POST',
      headers: { ...h, cookie },
      body: JSON.stringify({ name: 'Codex' }),
    })
  ).json();
  assert.match(made.token.token, /^sbx_/);
  const listed = await (await fetch(`${base}/api/seats`, { headers: { cookie } })).json();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].agent.name, 'Codex');
  const extra = await (
    await fetch(`${base}/api/seats/${made.seat.agent.id}/tokens`, {
      method: 'POST',
      headers: { ...h, cookie },
      body: JSON.stringify({ label: 'Laptop' }),
    })
  ).json();
  assert.equal(extra.label, 'Laptop');
  // The new-agent form gives a seat its look, as it does any agent.
  const looked = await fetch(`${base}/api/agents/${made.seat.agent.id}`, {
    method: 'PATCH',
    headers: { ...h, cookie },
    body: JSON.stringify({ form: 'weaving' }),
  });
  assert.equal(looked.status, 200);
  assert.equal((await app.store.user(made.seat.agent.id))?.character?.form, 'weaving');
  const revoked = await fetch(`${base}/api/seats/${made.seat.agent.id}/tokens/${extra.id}`, {
    method: 'DELETE',
    headers: { ...h, cookie },
  });
  assert.equal(revoked.status, 200);
  assert.equal(await app.seats.agentForToken(extra.token), null);
  const log = await fetch(`${base}/api/seats/${made.seat.agent.id}/activity`, {
    headers: { cookie },
  });
  assert.equal(log.status, 200);
  // Trying the revoked token is noted on its page, so its owner sees why it stopped.
  assert.deepEqual(
    (await log.json()).map((a: any) => [a.tool, a.ok, a.detail]),
    [['sign_in', false, 'The token "Laptop" was revoked.']],
  );
  await app.seats.agentForToken(extra.token);
  assert.equal(
    (
      await app.seats.activity(
        (await app.store.user(made.seat.agent.ownerId!))!.id,
        made.seat.agent.id,
      )
    ).length,
    1,
    'retries are noted once a minute',
  );

  // Test connection: the refusal is newer than any sign-in that worked.
  const check = async (body: object = {}) =>
    (
      await fetch(`${base}/api/seats/${made.seat.agent.id}/check`, {
        method: 'POST',
        headers: { ...h, cookie },
        body: JSON.stringify(body),
      })
    ).json();
  let result = await check();
  assert.equal(result.state, 'refused');
  assert.equal(result.liveTokens, 1);
  assert.equal(result.lastSeen, null);
  // A pasted token is matched without counting as a sign-in.
  assert.deepEqual((await check({ token: extra.token })).pasted, {
    state: 'revoked',
    label: 'Laptop',
  });
  assert.deepEqual((await check({ token: made.token.token })).pasted, {
    state: 'live',
    label: 'First token',
  });
  assert.equal((await check({ token: 'sbx_nope' })).pasted.state, 'not-this-agent');
  assert.equal((await app.seats.seat(made.seat.agent.id)).tokens[0].lastUsedAt, null);
  // Once the live token signs in, it is connected.
  assert.ok(await app.seats.agentForToken(made.token.token));
  result = await check();
  assert.equal(result.state, 'connected');
  assert.equal(result.lastSeen.label, 'First token');
  // Its owner gives it edit access on its page; it starts off.
  assert.equal(made.seat.directEdits, false);
  const access = await fetch(`${base}/api/seats/${made.seat.agent.id}/edits`, {
    method: 'POST',
    headers: { ...h, cookie },
    body: JSON.stringify({ direct: true }),
  });
  assert.equal((await access.json()).directEdits, true);
  // Someone else's seat can't be checked.
  const other = await fetch(`${base}/api/seats/${made.seat.agent.id}/check`, {
    method: 'POST',
    headers: h,
    body: '{}',
  });
  assert.notEqual(other.status, 200);
  await app.close();
});
