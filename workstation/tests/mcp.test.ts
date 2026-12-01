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

async function setup() {
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
    maintenanceDelayMs: 5,
  });
  opened.push(app);
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const { store, seats } = app;
  const dylan = await store.createHuman('Dylan');
  const maya = await store.createHuman('Maya');
  const launch = await store.createProject(dylan.id, 'Launch');
  await store.addMember(dylan.id, launch.id, maya.id);
  const elsewhere = await store.createProject(maya.id, 'Elsewhere');
  const { seat, token } = await seats.create(dylan.id, { name: 'Codex', spaceId: launch.id });
  let n = 0;
  const rpc = async (method: string, params: unknown = {}, bearer = token.token) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${bearer}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }),
    });
    return { status: res.status, body: res.status === 202 ? null : await res.json() };
  };
  const call = async (name: string, args: unknown = {}) => {
    const { body } = await rpc('tools/call', { name, arguments: args });
    assert.ok(body.result, JSON.stringify(body));
    const text = body.result.content[0].text as string;
    return {
      isError: body.result.isError as boolean,
      text,
      data: body.result.isError ? null : JSON.parse(text),
    };
  };
  return { app, base, store, seats, dylan, maya, launch, elsewhere, seat, token, rpc, call };
}

test('mcp: signs in only with a live seat token, and speaks MCP', async () => {
  const { base, seats, dylan, seat, token, rpc } = await setup();
  assert.equal((await rpc('initialize', {}, 'sbx_wrong')).status, 401);
  const none = await fetch(`${base}/mcp`, { method: 'POST', body: '{}' });
  assert.equal(none.status, 401);
  assert.match(none.headers.get('www-authenticate') ?? '', /Bearer/);
  assert.equal(
    (await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${token.token}` } })).status,
    405,
  );
  const page = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token.token}`, origin: 'https://evil.example' },
    body: '{}',
  });
  assert.equal(page.status, 403, 'a web page elsewhere cannot use a token');
  // The xAI API sends the token as given, so it works without "Bearer " too.
  const bare = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { authorization: token.token, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' }),
  });
  assert.equal(bare.status, 200);

  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  });
  assert.equal(init.body.result.protocolVersion, '2025-06-18');
  assert.equal(init.body.result.serverInfo.name, 'sandbox');
  assert.ok(init.body.result.capabilities.tools);
  assert.match(init.body.result.instructions, /You are Codex/);
  const notified = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  assert.equal(notified.status, 202);
  assert.deepEqual((await rpc('ping')).body.result, {});
  const tools = (await rpc('tools/list')).body.result.tools.map((t: any) => t.name);
  for (const name of ['inbox', 'read_page', 'post_message', 'suggest_edit', 'working_on'])
    assert.ok(tools.includes(name), name);
  assert.equal((await rpc('nope')).body.error.code, -32601);

  // Revoked or retired, the token stops at once.
  await seats.retire(dylan.id, seat.agent.id);
  assert.equal((await rpc('ping')).status, 401);
});

test('mcp: a seat reads what its workspaces share and nothing private', async () => {
  const { store, dylan, maya, launch, elsewhere, call } = await setup();
  const plan = await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Launch plan',
    body: '# Launch plan\n\nShip on Friday.',
  });
  const secret = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Salary notes',
    body: 'Friday raises',
    visibility: 'private',
  });
  const other = await store.createResource(maya.id, {
    spaceId: elsewhere.id,
    kind: 'doc',
    title: 'Other plan',
    body: 'Friday too',
  });
  const sheet = await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'sheet',
    title: 'Budget',
    body: '',
  });
  await store.setCells(maya.id, sheet.id, [
    { row: 0, col: 0, value: 'Item' },
    { row: 0, col: 1, value: 'Cost' },
    { row: 1, col: 0, value: 'Ads' },
    { row: 1, col: 1, value: '300' },
    { row: 2, col: 1, value: '=SUM(B2:B2)' },
  ]);
  const me = await call('whoami');
  assert.deepEqual(
    me.data.workspaces.map((w: any) => w.name),
    ['Launch'],
  );
  const ids = (await call('list_pages')).data.map((p: any) => p.id);
  assert.ok(ids.includes(plan.id));
  assert.ok(!ids.includes(secret.id));
  assert.ok(!ids.includes(other.id));
  const read = await call('read_page', { page_id: plan.id });
  assert.equal(read.data.format, 'markdown');
  assert.match(read.data.text, /Ship on Friday/);
  assert.ok((await call('read_page', { page_id: secret.id })).isError);
  assert.ok((await call('read_page', { page_id: other.id })).isError);
  const budget = await call('read_page', { page_id: sheet.id });
  assert.equal(budget.data.format, 'tsv');
  assert.match(budget.data.text, /Ads\t300/);
  assert.match(budget.data.text, /\t300$/m, 'formulas are read as their values');
  assert.deepEqual(budget.data.formulas, ['B3 =SUM(B2:B2)']);
  const found = (await call('search', { query: 'friday' })).data.map((r: any) => r.page.id);
  assert.ok(found.includes(plan.id));
  assert.ok(!found.includes(secret.id) && !found.includes(other.id));
  assert.ok((await call('list_pages', { workspace_id: elsewhere.id })).isError);
  // Opened to it by name, a private page can be read.
  await store.setGrant(dylan.id, secret.id, (await call('whoami')).data.id, true);
  assert.equal((await call('read_page', { page_id: secret.id })).isError, false);
});

test('mcp: messages to the seat reach its inbox, and it answers as itself', async () => {
  const { store, maya, launch, seat, call } = await setup();
  const chats = (await call('list_chats', { workspace_id: launch.id })).data;
  const general = chats.find((c: any) => c.title === '#general');
  assert.ok(general);
  const asked = await store.postMessage(maya.id, {
    conversationId: general.id,
    text: '@Codex can you check the plan?',
    addressedTo: seat.agent.id,
  });
  const inbox = (await call('inbox')).data;
  assert.equal(inbox[0].id, asked.id);
  assert.equal(inbox[0].from, 'Maya');
  const answer = await call('post_message', {
    chat_id: general.id,
    text: 'On it.',
    reply_to: asked.id,
  });
  assert.equal(answer.data.from, 'Codex');
  // A reply in its thread reaches it too, without a tag.
  const thanks = await store.postMessage(maya.id, {
    conversationId: general.id,
    text: 'Thanks',
    replyTo: answer.data.id,
  });
  assert.ok((await call('inbox')).data.some((m: any) => m.id === thanks.id));
  const history = (await call('read_chat', { chat_id: general.id })).data.messages;
  assert.ok(history.some((m: any) => m.text === 'On it.'));
});

test('mcp: page changes are suggestions a person accepts', async () => {
  const { store, maya, launch, seat, call } = await setup();
  const plan = await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Plan',
    body: '# Plan\n\nShip on Friday.',
  });
  const missing = await call('suggest_edit', { page_id: plan.id, find: 'Monday', replace: 'x' });
  assert.ok(missing.isError);
  const edit = await call('suggest_edit', {
    page_id: plan.id,
    find: 'Friday',
    replace: 'Thursday',
    note: 'The venue moved us a day earlier.',
  });
  assert.equal(
    (await store.resource(plan.id))!.body,
    '# Plan\n\nShip on Friday.',
    'nothing changes yet',
  );
  const approval = (await store.approval(edit.data.suggestionId))!;
  assert.equal(approval.agentId, seat.agent.id);
  const card = (await store.messages(edit.data.chatId)).find((m) => m.approvalId === approval.id)!;
  assert.equal(card.authorId, seat.agent.id);
  assert.equal(card.text, 'The venue moved us a day earlier.');
  assert.equal(
    (await call('suggestion_status', { suggestion_id: approval.id })).data.status,
    'waiting',
  );
  await store.decideApproval(maya.id, approval.id, 'approved');
  assert.equal((await store.resource(plan.id))!.body, '# Plan\n\nShip on Thursday.');
  const status = (await call('suggestion_status', { suggestion_id: approval.id })).data;
  assert.equal(status.status, 'approved');
  assert.equal(status.decidedBy, 'Maya');

  const page = await call('suggest_page', {
    workspace_id: launch.id,
    title: 'Notes from Codex',
    body: 'What I found.',
  });
  await store.decideApproval(maya.id, page.data.suggestionId, 'approved');
  const made = (await call('suggestion_status', { suggestion_id: page.data.suggestionId })).data;
  assert.equal((await store.resource(made.pageId))!.title, 'Notes from Codex');
  assert.equal((await store.resource(made.pageId))!.visibility, 'space');

  const sheet = await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'sheet',
    title: 'Budget',
    body: '',
  });
  assert.ok((await call('suggest_cells', { page_id: sheet.id, changes: 'nonsense' })).isError);
  const cells = await call('suggest_cells', { page_id: sheet.id, changes: 'B2 = 300' });
  await store.decideApproval(maya.id, cells.data.suggestionId, 'approved');
  assert.equal(JSON.parse((await store.resource(sheet.id))!.body).rows[1][1], '300');
});

test('mcp: edit tools change pages only once its owner gives edit access', async () => {
  const { store, seats, dylan, maya, launch, seat, rpc, call } = await setup();
  const plan = await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Plan',
    body: 'Ship on Friday.',
  });
  const sheet = await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'sheet',
    body: JSON.stringify({ rows: [['Item', 'Cost']] }),
  });
  const intro = async () =>
    (await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {} })).body.result
      .instructions as string;
  assert.match(await intro(), /until your owner gives you edit access/);

  // Without it, the same tools suggest, and renaming is refused.
  const asked = await call('edit_page', { page_id: plan.id, find: 'Friday', replace: 'Monday' });
  assert.equal(asked.data.suggested, true);
  assert.match(asked.data.why, /edit access/);
  assert.equal((await store.resource(plan.id))!.body, 'Ship on Friday.');
  assert.equal((await call('edit_page', { page_id: plan.id, title: 'New' })).isError, true);
  assert.equal(
    (await call('set_cells', { page_id: sheet.id, changes: 'B2 = 9' })).data.suggested,
    true,
  );
  const shared = await call('create_page', { workspace_id: launch.id, title: 'Notes' });
  assert.equal(shared.data.suggested, true);
  const mine = await call('create_page', {
    workspace_id: launch.id,
    title: 'Scratch',
    private: true,
  });
  assert.equal(mine.data.changed, true, 'its own private page is just made');
  assert.equal(
    (await call('edit_page', { page_id: mine.data.id, title: 'Scratch 2' })).data.title,
    'Scratch 2',
  );

  // With it, changes land at once under its name.
  await seats.setDirectEdits(dylan.id, seat.agent.id, true);
  assert.match(await intro(), /You have edit access/);
  const done = await call('edit_page', {
    page_id: plan.id,
    find: 'Friday',
    replace: 'Monday',
    title: 'Plan v2',
  });
  assert.equal(done.data.changed, true);
  const after = (await store.resource(plan.id))!;
  assert.equal(after.body, 'Ship on Monday.');
  assert.equal(after.title, 'Plan v2');
  assert.equal(after.updatedBy, seat.agent.id);
  assert.equal(
    (await call('edit_page', { page_id: plan.id, find: 'Tuesday', replace: 'x' })).isError,
    true,
    'it must quote text that is there',
  );
  assert.equal(
    (await call('set_cells', { page_id: sheet.id, changes: 'A2 = Domain\nB2 = 12' })).data.changed,
    true,
  );
  assert.deepEqual(JSON.parse((await store.resource(sheet.id))!.body).rows[1], ['Domain', '12']);
  assert.equal((await call('set_cells', { page_id: plan.id, changes: 'B2 = 1' })).isError, true);
  const made = await call('create_page', {
    workspace_id: launch.id,
    title: 'Release',
    body: '# Hi',
  });
  assert.equal(made.data.changed, true);
  assert.ok(await store.canReadResource(maya.id, (await store.resource(made.data.id))!));

  // Still never someone's private page.
  const secret = await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'doc',
    body: 'secret',
    visibility: 'private',
  });
  assert.equal(
    (await call('edit_page', { page_id: secret.id, find: 'secret', replace: 'x' })).isError,
    true,
  );
  assert.equal((await store.resource(secret.id))!.body, 'secret');
});

test('mcp: a seat reads and answers its direct messages, and starts one', async () => {
  const { store, seats, dylan, maya, launch, elsewhere, seat, call } = await setup();
  const dm = await store.openDm(maya.id, seat.agent.id);
  await store.postMessage(maya.id, { conversationId: dm.id, text: 'Can you check the plan?' });

  const inbox = await call('inbox');
  assert.ok(
    inbox.data.some((m: any) => m.text === 'Can you check the plan?'),
    'a direct message is to it, tagged or not',
  );
  const chats = (await call('list_chats')).data;
  assert.equal(chats.find((c: any) => c.id === dm.id)?.with, 'Maya');
  assert.equal(
    (await call('list_chats', { workspace_id: launch.id })).data.some((c: any) => c.id === dm.id),
    false,
  );
  assert.equal((await call('read_chat', { chat_id: dm.id })).isError, false);
  await call('post_message', { chat_id: dm.id, text: 'On it.' });
  assert.equal((await store.messages(dm.id)).at(-1)!.text, 'On it.');

  // It starts one with someone it works with, and nobody else.
  const sent = await call('message_person', { person_id: dylan.id, text: 'Plan checked.' });
  assert.equal(sent.isError, false);
  const toDylan = await store.openDm(dylan.id, seat.agent.id);
  assert.equal(sent.data.chatId, toDylan.id);
  assert.equal((await store.messages(toDylan.id)).at(-1)!.authorId, seat.agent.id);
  const stranger = await store.createHuman('Stranger');
  await store.addMember(maya.id, elsewhere.id, stranger.id);
  assert.equal(
    (await call('message_person', { person_id: stranger.id, text: 'hi' })).isError,
    true,
  );

  // A DM between two people stays out of reach.
  const between = await store.openDm(maya.id, dylan.id);
  assert.equal((await call('read_chat', { chat_id: between.id })).isError, true);

  // Out of the workspace, its DMs with the people there close.
  await seats.leave(dylan.id, seat.agent.id, launch.id);
  assert.equal((await call('read_chat', { chat_id: dm.id })).isError, true);
  assert.equal(
    (await call('list_chats')).data.some((c: any) => c.kind === 'dm'),
    false,
  );
});

test('mcp: a seat catches up on what changed from a cursor, once each, and only what it can see', async () => {
  const { store, maya, launch, elsewhere, call } = await setup();
  const start = (await call('changes')).data;
  assert.deepEqual(start.changes, [], 'with no cursor it starts now');
  assert.ok(start.cursor);

  const general = (await store.allConversations()).find(
    (c) => c.kind === 'channel' && c.spaceId === launch.id,
  )!;
  await store.postMessage(maya.id, { conversationId: general.id, text: 'Morning' });
  const plan = await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Plan',
    body: 'v1',
  });
  await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Diary',
    body: 'mine',
    visibility: 'private',
  });
  await store.createResource(maya.id, {
    spaceId: elsewhere.id,
    kind: 'doc',
    title: 'Other',
    body: '',
  });

  const next = (await call('changes', { cursor: start.cursor })).data;
  const seen = next.changes.map((c: any) =>
    c.type === 'message.created' ? c.message.text : c.page.title,
  );
  assert.ok(seen.includes('Morning'));
  assert.ok(seen.includes('Plan'));
  assert.equal(seen.includes('Diary'), false, 'never a private page');
  assert.equal(seen.includes('Other'), false, 'never a workspace it is not in');
  assert.equal(next.changes.find((c: any) => c.page?.id === plan.id).page.body, undefined);

  // The workspace's own agent may still be writing its About page; nothing already seen comes back.
  const key = (c: any) => c.message?.id ?? `${c.page.id}@${c.page.updatedAt}`;
  const before = new Set(next.changes.map(key));
  const again = (await call('changes', { cursor: next.cursor })).data;
  assert.equal(again.changes.filter((c: any) => before.has(key(c))).length, 0, 'nothing twice');
  assert.equal((await call('changes', { cursor: 'nonsense' })).isError, true);
});

test("mcp: a seat asks the workspace's own agent within its allowance, and hears the answer", async () => {
  const { app, store, dylan, maya, launch, seat, call } = await setup();
  const general = (await store.allConversations()).find(
    (c) => c.kind === 'channel' && c.spaceId === launch.id,
  )!;
  const workspaceAgent = (await store.projectAgent(launch.id))!;
  const listed = (await call('list_agents', { chat_id: general.id })).data;
  assert.deepEqual(
    listed.agents.map((a: any) => a.id),
    [workspaceAgent.id],
  );
  assert.equal(listed.allowance.tokensPerDay, 40_000);

  const asked = await call('ask_agent', {
    chat_id: general.id,
    agent_id: workspaceAgent.id,
    text: 'When does the launch ship?',
  });
  assert.equal(asked.data.asked, true);
  await app.engine.idle();
  const answer = (await store.messages(general.id)).find((m) => m.replyTo === asked.data.messageId);
  assert.ok(answer, 'answered in the thread of its question');
  assert.equal(answer.authorId, workspaceAgent.id);
  assert.ok(
    (await call('inbox')).data.some((m: any) => m.id === answer.id),
    'the answer is in its inbox',
  );

  // Not a person, not in a DM, and not once its owner turns asking off.
  assert.equal(
    (await call('ask_agent', { chat_id: general.id, agent_id: maya.id, text: 'hi' })).isError,
    true,
  );
  const dm = await store.openDm(maya.id, seat.agent.id);
  assert.equal(
    (await call('ask_agent', { chat_id: dm.id, agent_id: workspaceAgent.id, text: 'hi' })).isError,
    true,
  );
  await app.asks.setAllowance(dylan.id, seat.agent.id, 0);
  const off = await call('ask_agent', {
    chat_id: general.id,
    agent_id: workspaceAgent.id,
    text: 'Again?',
  });
  assert.equal(off.isError, true);
  assert.match(off.text, /turned off/);
});

test('mcp: a seat at work shows on the page it says, and stops when done', async () => {
  const { store, maya, launch, seat, call } = await setup();
  const plan = await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'doc',
    body: 'Plan',
  });
  const activity = async () =>
    (await store.snapshot(maya.id, [], { id: 'scripted', label: 'Scripted' })).activity.filter(
      (a) => a.agentId === seat.agent.id,
    );
  assert.equal((await activity()).length, 0);
  await call('working_on', { page_id: plan.id, note: 'Reading the plan' });
  assert.deepEqual(
    (await activity()).map((a) => [a.resourceId, a.status]),
    [[plan.id, 'working']],
  );
  // Saying it again moves it rather than adding a second.
  const other = await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'doc',
    body: 'Other',
  });
  await call('working_on', { page_id: other.id });
  assert.deepEqual(
    (await activity()).map((a) => a.resourceId),
    [other.id],
  );
  await call('working_on', { done: true });
  assert.equal((await activity()).length, 0);
  assert.ok((await call('working_on', {})).isError);
});

test('mcp: its owner sees what the seat read and wrote, and nothing they could not see', async () => {
  const { store, seats, dylan, maya, launch, seat, call } = await setup();
  const plan = await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Plan',
    body: 'Ship on Friday.',
  });
  const notes = await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Maya only',
    body: 'Private',
    visibility: 'private',
  });
  await store.setGrant(maya.id, notes.id, seat.agent.id, true);
  const general = (await call('list_chats', { workspace_id: launch.id })).data.find(
    (c: any) => c.title === '#general',
  );
  await call('read_page', { page_id: plan.id });
  await call('read_page', { page_id: notes.id });
  await call('search', { query: 'friday' });
  await call('post_message', { chat_id: general.id, text: 'Read the plan.' });
  await call('read_page', { page_id: 'nope' });

  const log = await seats.activity(dylan.id, seat.agent.id);
  assert.deepEqual(
    log.map((a) => a.tool),
    ['read_page', 'post_message', 'search', 'read_page', 'read_page', 'list_chats'],
    'newest first',
  );
  const [failed, posted, searched, secret, read] = log;
  assert.equal(failed.ok, false);
  assert.match(failed.detail, /\w/);
  assert.equal(posted.wrote, true);
  assert.equal(posted.chat?.id, general.id);
  assert.equal(searched.detail, 'friday');
  assert.equal(searched.wrote, false);
  // Maya opened her page to the seat alone: its owner sees that it read something, not what.
  assert.equal(secret.hidden, true);
  assert.equal(secret.page, null);
  assert.deepEqual(read.page, { id: plan.id, title: 'Plan' });
  assert.ok(!JSON.stringify(log).includes('Ship on Friday'), 'never what it read');
  // Only its owner sees the log.
  await assert.rejects(() => seats.activity(maya.id, seat.agent.id), /Not available/);
});

test('mcp: a seat comments on pages it can read, pinned to text, and resolves them', async () => {
  const { store, seats, dylan, maya, launch, seat, call } = await setup();
  const plan = await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Launch plan',
    body: '# Launch plan\n\nShip on **Friday**.',
  });
  const secret = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Salary notes',
    body: 'Friday raises',
    visibility: 'private',
  });
  assert.deepEqual((await call('list_comments', { page_id: plan.id })).data, []);
  const off = await call('comment_on_page', { page_id: plan.id, text: 'Hm', quote: 'Monday' });
  assert.ok(off.isError);
  assert.match(off.text, /not on the page/);
  const made = await call('comment_on_page', {
    page_id: plan.id,
    text: 'Friday clashes with the offsite.',
    quote: 'Ship on Friday',
  });
  assert.equal(made.isError, false);
  assert.equal(made.data.from, 'Codex');
  assert.deepEqual(made.data.about, { pageId: plan.id, quote: 'Ship on Friday' });
  // It lands in the page's own discussion, where people see it beside the page.
  const discussion = await store.openDiscussion(maya.id, plan.id);
  assert.equal(made.data.chatId, discussion.id);
  const answer = await store.postMessage(maya.id, {
    conversationId: discussion.id,
    text: 'Moved to Monday.',
    replyTo: made.data.id,
  });
  const thanks = await call('comment_on_page', {
    page_id: plan.id,
    text: 'Thanks.',
    reply_to: answer.id,
  });
  assert.equal(thanks.data.replyTo, answer.id);
  assert.equal((await call('resolve_comment', { comment_id: made.data.id })).isError, false);
  const listed = (await call('list_comments', { page_id: plan.id })).data;
  assert.deepEqual(
    listed.map((c: any) => [c.from, c.resolved]),
    [
      ['Codex', true],
      ['Maya', false],
      ['Codex', false],
    ],
  );
  // Comments change nothing on the page, and a private page stays out of reach.
  assert.equal((await store.resource(plan.id))!.body, '# Launch plan\n\nShip on **Friday**.');
  assert.ok((await call('comment_on_page', { page_id: secret.id, text: 'x' })).isError);
  assert.ok((await call('list_comments', { page_id: secret.id })).isError);
  // Its owner sees the comments in What it did.
  const did = (await seats.activity(dylan.id, seat.agent.id)).filter(
    (a) => a.tool === 'comment_on_page',
  );
  assert.equal(did.length, 4);
  assert.ok(did.every((a) => a.wrote));
});

test('mcp: a batch is answered in order, without its notifications', async () => {
  const { base, token } = await setup();
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token.token}`,
    },
    body: JSON.stringify([
      { jsonrpc: '2.0', id: 'a', method: 'tools/list', params: {} },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 'b', method: 'tools/call', params: { name: 'whoami', arguments: {} } },
    ]),
  });
  assert.equal(res.status, 200);
  const answers = await res.json();
  assert.deepEqual(
    answers.map((a: { id: string }) => a.id),
    ['a', 'b'],
  );
  assert.ok(answers[0].result.tools.length > 0);
});
