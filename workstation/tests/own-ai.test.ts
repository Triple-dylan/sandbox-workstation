import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { sealer, scrub } from '../server/ai/secrets.ts';
import type { AgentRuntime } from '../server/agents/runtime.ts';

const opened: Awaited<ReturnType<typeof createApp>>[] = [];
afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

const SECRET = 'test-only-secret-'.padEnd(48, 'x');
const answer = (reply: string) =>
  JSON.stringify({
    reply,
    replies: [],
    sources: [],
    proposal: null,
    handoff: null,
    orientation: null,
    skip: false,
  });

/**
 * A stand-in for the providers' APIs on the fetch people's keys go through. Keys containing "bad"
 * are rejected (echoing the key back, as OpenAI does); every answer says which key paid for it.
 */
function providers() {
  const calls: { url: string; key: string }[] = [];
  const fetchFn = (async (input: any, init: any = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const headers = new Headers(init.headers ?? input.headers);
    const key =
      headers.get('x-api-key') ?? (headers.get('authorization') ?? '').replace(/^Bearer /, '');
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    if (url === 'https://openrouter.ai/api/v1/auth/keys') {
      const body = JSON.parse(init.body);
      if (body.code !== 'good-code' || !body.code_verifier) return json(403, { error: 'bad code' });
      return json(200, { key: 'sk-or-v1-made-by-sign-in-7777', user_id: 'u1' });
    }
    if (key.includes('bad'))
      return json(401, { error: { message: `Incorrect API key provided: ${key}` } });
    calls.push({ url, key });
    if (url.endsWith('/models') || url.includes('/v1/models') || url.endsWith('/key'))
      return json(200, { data: [{ id: 'model-a' }, { id: 'model-b' }] });
    if (url.endsWith('/chat/completions'))
      return json(200, {
        choices: [{ message: { content: answer(`paid by ${key}`) }, finish_reason: 'stop' }],
        usage: { total_tokens: 120 },
      });
    if (url.includes('/v1/messages'))
      return json(200, {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [{ type: 'text', text: answer(`paid by ${key}`) }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 90, output_tokens: 30 },
      });
    return json(404, { error: { message: 'no such thing' } });
  }) as typeof fetch;
  return { fetch: fetchFn, calls };
}

/** Four friends in one workspace, each with their own agent; the site's model answers "site". */
async function setup(env: Record<string, string> = {}) {
  const p = providers();
  const site: AgentRuntime = {
    id: 'site-model',
    label: 'Site model',
    run: async (task) =>
      task.kind === 'maintenance' ? {} : { reply: 'answered on the site key', tokens: 50 },
  };
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: site,
    maintenanceDelayMs: 5,
    env: { AI_KEYS_SECRET: SECRET, ...env },
    aiFetch: p.fetch,
  });
  opened.push(app);
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const { store, engine } = app;
  const [alex, sam, jo, kai] = await Promise.all(
    ['Alex', 'Sam', 'Jo', 'Kai'].map((n) => store.createHuman(n)),
  );
  const space = await store.createProject(alex.id, 'Friends');
  for (const f of [sam, jo, kai]) await store.addMember(alex.id, space.id, f.id);
  const as = async (userId: string) => {
    const cookie = `sw_session=${await store.createSession(userId)}`;
    const h = { 'content-type': 'application/json', 'x-workstation': '1', cookie };
    return {
      get: async (path: string) => {
        const r = await fetch(`${base}/api${path}`, { headers: { cookie }, redirect: 'manual' });
        return { status: r.status, text: await r.text(), headers: r.headers };
      },
      send: async (path: string, body: unknown, method = 'POST') => {
        const r = await fetch(`${base}/api${path}`, {
          method,
          headers: h,
          body: JSON.stringify(body),
        });
        const text = await r.text();
        return { status: r.status, text, data: text ? JSON.parse(text) : null };
      },
    };
  };
  /** Asks a person's own agent in their side panel, in the friends' workspace. */
  const askOwn = async (userId: string, text: string) => {
    const chat = await store.privateChat(userId);
    await store.postMessage(userId, {
      conversationId: chat!.id,
      text,
      context: { resourceIds: [], spaceId: space.id, conversationIds: [] },
    });
    await engine.idle();
    const msgs = (await store.snapshot(userId, [], { id: 'x', label: 'x' })).messages;
    return msgs.filter((m) => m.conversationId === chat!.id && m.authorId !== userId).at(-1)!;
  };
  const spaceAgent = (await store.snapshot(alex.id, [], { id: 'x', label: 'x' })).users.find(
    (u) => u.kind === 'agent' && u.role === 'project' && u.spaceId === space.id,
  )!.id;
  /** Asks the workspace's own agent in its main channel. */
  const askSpace = async (userId: string, text: string) => {
    const snap = await store.snapshot(userId, [], { id: 'x', label: 'x' });
    const channel = snap.conversations.find((c) => c.kind === 'channel' && c.spaceId === space.id)!;
    await store.postMessage(userId, {
      conversationId: channel.id,
      text,
      addressedTo: spaceAgent,
    });
    await engine.idle();
    const after = (await store.snapshot(userId, [], { id: 'x', label: 'x' })).messages;
    return after
      .filter((m) => m.conversationId === channel.id && m.authorId === spaceAgent)
      .at(-1)!;
  };
  return { app, store, engine, alex, sam, jo, kai, space, as, askOwn, askSpace, p };
}

test('keys are sealed, bound to their record, and scrubbed from provider errors', () => {
  const s = sealer(SECRET)!;
  const sealed = s.seal('key-1', 'sk-live-abcdef123456');
  assert.ok(!sealed.includes('abcdef'), 'the key is not readable at rest');
  assert.equal(s.open('key-1', sealed), 'sk-live-abcdef123456');
  assert.throws(
    () => s.open('key-2', sealed),
    'a sealed key moved to another record does not open',
  );
  assert.throws(
    () => sealer('x'.repeat(40))!.open('key-1', sealed),
    'another secret does not open it',
  );
  assert.equal(sealer(undefined), null);
  assert.equal(sealer('short'), null);
  const text = scrub(
    'Incorrect API key provided: sk-proj-abcdefghijklmnop1234',
    'sk-proj-abcdefghijklmnop1234',
  );
  assert.ok(!text.includes('abcdefghijklmnop'), text);
});

test('your own key: added, checked, never shown, and not visible to anyone else', async () => {
  const s = await setup();
  const alex = await s.as(s.alex.id);
  const sam = await s.as(s.sam.id);

  const rejected = await alex.send('/ai/keys', { provider: 'openai', key: 'sk-bad-0000000000000' });
  assert.equal(rejected.status, 400);
  assert.match(rejected.data.error, /didn't accept/);
  assert.ok(!rejected.text.includes('sk-bad-0000000000000'), 'the rejected key is not echoed back');
  const wrong = await alex.send('/ai/keys', { provider: 'anthropic', key: 'sk-good-1234567890' });
  assert.equal(wrong.status, 400, 'a key that is not shaped like the provider’s is refused');

  const added = await alex.send('/ai/keys', {
    provider: 'openai',
    key: 'sk-alex-good-1234567890abcd',
  });
  assert.equal(added.status, 200, added.text);
  assert.equal(added.data.hint, '…abcd');
  assert.equal(added.data.status, 'ok');
  assert.equal(added.data.inUse, true);
  assert.equal(added.data.model, 'gpt-6-luna');
  assert.ok(!added.text.includes('sk-alex-good'), 'the key never comes back');

  const raw = await s.store.sql.get('select secret from ai_keys where id = ?', added.data.id);
  assert.ok(!String(raw!.secret).includes('sk-alex'), 'stored sealed, not as typed');

  const mine = await alex.get('/ai');
  assert.ok(!mine.text.includes('sk-alex-good'));
  assert.equal(JSON.parse(mine.text).mine.length, 1);
  const theirs = JSON.parse((await sam.get('/ai')).text);
  assert.equal(theirs.mine.length, 0, 'Sam sees none of Alex’s keys');
  assert.equal((await sam.send(`/ai/keys/${added.data.id}`, {}, 'DELETE')).status, 403);
  assert.equal((await sam.send(`/ai/keys/${added.data.id}`, { model: 'x' }, 'PATCH')).status, 403);

  const changed = await alex.send(
    `/ai/keys/${added.data.id}`,
    { model: 'gpt-6.2-sol', dailyTokens: 5000 },
    'PATCH',
  );
  assert.equal(changed.data.model, 'gpt-6.2-sol');
  assert.equal(changed.data.dailyTokens, 5000);
  const checked = await alex.send(`/ai/keys/${added.data.id}/check`, {});
  assert.deepEqual(checked.data.models, ['model-a', 'model-b']);

  assert.equal((await alex.send(`/ai/keys/${added.data.id}`, {}, 'DELETE')).status, 200);
  assert.equal(JSON.parse((await alex.get('/ai')).text).mine.length, 0);
  assert.equal(
    await s.store.sql.get('select id from ai_keys where id = ?', added.data.id),
    undefined,
  );
});

test('without AI_KEYS_SECRET no key can be stored', async () => {
  const s = await setup({ AI_KEYS_SECRET: '' });
  const alex = await s.as(s.alex.id);
  const info = JSON.parse((await alex.get('/ai')).text);
  assert.equal(info.canStore, false);
  const r = await alex.send('/ai/keys', { provider: 'openai', key: 'sk-alex-good-1234567890abcd' });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /AI_KEYS_SECRET/);
});

test('a workspace’s AI is set by its owner; members see only which provider it uses', async () => {
  const s = await setup();
  const alex = await s.as(s.alex.id);
  const sam = await s.as(s.sam.id);
  const denied = await sam.send('/ai/keys', {
    owner: 'space',
    spaceId: s.space.id,
    provider: 'anthropic',
    key: 'sk-ant-space-good-123456',
  });
  assert.equal(denied.status, 403);
  const added = await alex.send('/ai/keys', {
    owner: 'space',
    spaceId: s.space.id,
    provider: 'anthropic',
    key: 'sk-ant-space-good-123456',
  });
  assert.equal(added.status, 200, added.text);
  assert.equal(added.data.model, 'claude-opus-5-5');
  const seen = JSON.parse((await sam.get('/ai')).text).spaces[0];
  assert.deepEqual(seen.inUse, { provider: 'anthropic', model: 'claude-opus-5-5' });
  assert.deepEqual(seen.keys, [], 'a member sees no key details');
  const owner = JSON.parse((await alex.get('/ai')).text).spaces[0];
  assert.equal(owner.keys[0].hint, '…3456');

  // Handing the workspace over removes its AI: it was the old owner's money.
  const handed = await alex.send(`/projects/${s.space.id}/owner`, {
    userId: s.sam.id,
    confirm: 'Friends',
  });
  assert.equal(handed.status, 200, handed.text);
  assert.equal(
    await s.store.sql.get(
      `select id from ai_keys where owner = 'space' and owner_id = ?`,
      s.space.id,
    ),
    undefined,
  );
});

test('four friends’ agents in one workspace: each answer is paid by its own agent’s owner', async () => {
  const s = await setup();
  const keys: Record<string, string> = {
    [s.alex.id]: 'sk-alex-good-1111111111',
    [s.sam.id]: 'sk-ant-sam-good-2222222222',
    [s.jo.id]: 'sk-or-jo-good-3333333333',
  };
  const providerOf: Record<string, string> = {
    [s.alex.id]: 'openai',
    [s.sam.id]: 'anthropic',
    [s.jo.id]: 'openrouter',
  };
  for (const [id, key] of Object.entries(keys)) {
    const r = await (await s.as(id)).send('/ai/keys', { provider: providerOf[id], key });
    assert.equal(r.status, 200, r.text);
  }
  await (
    await s.as(s.alex.id)
  ).send('/ai/keys', {
    owner: 'space',
    spaceId: s.space.id,
    provider: 'xai',
    key: 'xai-space-good-4444444444',
    model: 'grok-test',
  });

  const a = await s.askOwn(s.alex.id, 'What is on today?');
  assert.equal(a.text, 'paid by sk-alex-good-1111111111');
  assert.match(a.runtime!, new RegExp(`^ai:person:${s.alex.id}:openai:gpt-6-luna$`));
  const b = await s.askOwn(s.sam.id, 'And for me?');
  assert.equal(
    b.text,
    'paid by sk-ant-sam-good-2222222222',
    'Sam’s agent runs on Anthropic, Sam’s key',
  );
  const c = await s.askOwn(s.jo.id, 'Me too');
  assert.equal(c.text, 'paid by sk-or-jo-good-3333333333');
  // Kai has no key: Kai's agent uses the site's, as the operator allows by default.
  const d = await s.askOwn(s.kai.id, 'Kai here');
  assert.equal(d.text, 'answered on the site key');
  // Anyone asking the workspace's agent: the workspace pays, not whoever asked.
  const e = await s.askSpace(s.sam.id, 'Summarise the week');
  assert.equal(e.text, 'paid by xai-space-good-4444444444');

  // Alex's agent asks Sam's agent through Sam; Sam's agent drafts on Sam's key.
  const alexAgent = await s.store.personalAgent(s.alex.id);
  const req = await s.store.createAgentRequest(alexAgent!.id, {
    toUserId: s.sam.id,
    spaceId: s.space.id,
    request: 'When is Sam free?',
  });
  const before = s.p.calls.filter((c) => c.url.includes('/v1/messages')).length;
  const sam = await s.as(s.sam.id);
  assert.equal((await sam.send(`/agent-requests/${req.id}/draft`, {})).status, 200);
  await s.engine.idle();
  const samCalls = s.p.calls.filter((c) => c.url.includes('/v1/messages'));
  assert.ok(samCalls.length > before, 'the draft is a call on Sam’s Anthropic key');
  assert.ok(samCalls.every((c) => c.key === keys[s.sam.id]));

  // Nobody's model call ever used someone else's key.
  const chats = s.p.calls.filter((c) => !c.url.endsWith('/models') && !c.url.endsWith('/key'));
  assert.ok(
    chats.every((c) => Object.values(keys).includes(c.key) || c.key.startsWith('xai-space')),
  );

  // Usage: each payer sees their own; the site's allowance only counts site-paid calls.
  const alexUsage = JSON.parse((await (await s.as(s.alex.id)).get('/ai/usage')).text);
  assert.ok(alexUsage.mine.today.tokens > 0);
  assert.equal(alexUsage.site.today, 0, 'Alex’s own key does not use the site allowance');
  assert.equal(
    alexUsage.spaces[0].spaceId,
    s.space.id,
    'Alex owns the workspace and sees its key’s use',
  );
  assert.ok(
    alexUsage.spaces[0].byAsker.some((r: any) => r.askerId === s.sam.id && r.tokens > 0),
    'by who asked',
  );
  const samUsage = JSON.parse((await sam.get('/ai/usage')).text);
  assert.ok(samUsage.mine.month.calls >= 2);
  assert.deepEqual(samUsage.spaces, [], 'Sam does not own the workspace');
  const kaiUsage = JSON.parse((await (await s.as(s.kai.id)).get('/ai/usage')).text);
  assert.equal(kaiUsage.mine.today.tokens, 0);
  assert.equal(kaiUsage.site.today, 50, 'Kai’s ask counted against the site allowance');
});

test('with SITE_AI_FOR=spaces a personal agent without its owner’s AI says so; a key that fails is never retried on someone else’s', async () => {
  const s = await setup({ SITE_AI_FOR: 'spaces' });
  const kai = await s.askOwn(s.kai.id, 'hello?');
  assert.match(kai.text, /no AI connected for Kai's agents/);
  const space = await s.askSpace(s.kai.id, 'hello workspace');
  assert.equal(space.text, 'answered on the site key', 'workspace agents still fall back');

  // A key that later stops working: the agent says whose key failed, without the key.
  const alex = await s.as(s.alex.id);
  const added = await alex.send('/ai/keys', { provider: 'openai', key: 'sk-alex-good-9999999999' });
  const sealed = sealer(SECRET)!.seal(added.data.id, 'sk-alex-bad-now-revoked-1234');
  await s.store.sql.run('update ai_keys set secret = ? where id = ?', sealed, added.data.id);
  const failed = await s.askOwn(s.alex.id, 'still there?');
  assert.match(failed.text, /Alex's OpenAI couldn't answer: OpenAI request failed \(401\)/);
  assert.ok(!failed.text.includes('revoked-1234'), 'the key is scrubbed from the reply');
  assert.ok(!failed.text.includes('site key'), 'not retried on the site');
});

test('a key’s own daily cap stops its agent; nothing else pays instead', async () => {
  const s = await setup();
  const alex = await s.as(s.alex.id);
  await alex.send('/ai/keys', {
    provider: 'openai',
    key: 'sk-alex-good-1111111111',
    dailyTokens: 100,
  });
  const first = await s.askOwn(s.alex.id, 'one');
  assert.equal(first.text, 'paid by sk-alex-good-1111111111');
  const second = await s.askOwn(s.alex.id, 'two');
  assert.match(second.text, /Alex's key has reached the daily limit its owner set/);
});

test('connecting OpenRouter by signing in there stores the key it makes, sealed', async () => {
  const s = await setup();
  const alex = await s.as(s.alex.id);
  const start = await alex.send('/ai/openrouter', {});
  assert.equal(start.status, 200, start.text);
  const url = new URL(start.data.url);
  assert.equal(url.origin + url.pathname, 'https://openrouter.ai/auth');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(url.searchParams.get('code_challenge'));
  const callback = new URL(url.searchParams.get('callback_url')!);
  const state = callback.searchParams.get('state')!;
  const back = await alex.get(`/ai/openrouter/callback?state=${state}&code=good-code`);
  assert.equal(back.status, 302);
  assert.equal(back.headers.get('location'), '/?connected=ai');
  const info = JSON.parse((await alex.get('/ai')).text);
  assert.equal(info.mine[0].provider, 'openrouter');
  assert.equal(info.mine[0].via, 'sign-in');
  assert.equal(info.mine[0].hint, '…7777');
  // The same state can't be used twice, and nobody else can finish Alex's sign-in.
  const again = await alex.get(`/ai/openrouter/callback?state=${state}&code=good-code`);
  assert.match(again.headers.get('location')!, /connect-error=/);
});

test('deleting your data removes your keys and what they paid for', async () => {
  const s = await setup();
  const alex = await s.as(s.alex.id);
  await alex.send('/ai/keys', { provider: 'openai', key: 'sk-alex-good-1111111111' });
  await s.askOwn(s.alex.id, 'one');
  // Alex owns the shared workspace, so it goes to Sam first; then Alex can delete everything.
  await alex.send(`/projects/${s.space.id}/owner`, { userId: s.sam.id, confirm: 'Friends' });
  const { deleteMyData } = await import('../server/erase.ts');
  await deleteMyData(s.store, s.alex.id, 'Alex');
  const left = await s.store.sql.get(
    `select count(*) as n from ai_keys where owner_id = ?`,
    s.alex.id,
  );
  assert.equal(Number(left!.n), 0, 'no keys left');
  const paid = await s.store.sql.get(
    `select count(*) as n from ai_usage where payer_id = ?`,
    s.alex.id,
  );
  assert.equal(Number(paid!.n), 0, 'no usage left');
});
