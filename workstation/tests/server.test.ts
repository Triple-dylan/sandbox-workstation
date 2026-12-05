import { keepOnlyValid, problemsWith } from '../server/agents/checks.ts';
import { cellEdits, evaluate } from '../shared/formula.ts';
import { readSheet } from '../shared/sheet.ts';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createApp, type GoogleAccount } from '../server/app.ts';
import { storeOnPostgres, testDatabase } from './postgres-helper.ts';
import { POSTGRES_BACKUPS } from '../server/backup.ts';
import { lastOccurrence } from '../server/store.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import { SHEET_WHOLE, wholeSheets } from '../server/agents/retrieve.ts';
import { createOpenAIRuntime } from '../server/agents/openai.ts';
import { selectRuntime } from '../server/env.ts';
import type { AgentResult, AgentRuntime, AgentTask } from '../server/agents/runtime.ts';

const PLACEHOLDER_KEY = 'placeholder-key-for-tests';

const opened: Awaited<ReturnType<typeof createApp>>[] = [];
// Each test's apps close when it ends, so a file's apps don't hold database connections at once.
afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

/**
 * A runtime whose answers wait until the test lets each one go. `started()` waits until an answer
 * is actually under way (a fixed pause is not enough on a slow database), and `release()` lets the
 * oldest one finish. Upkeep answers at once.
 */
function heldRuntime(reply: string) {
  const held: (() => void)[] = [];
  const runtime: AgentRuntime = {
    id: 'slow',
    label: 'Slow',
    async run(task) {
      if (task.kind === 'maintenance') return {};
      await new Promise<void>((resolve) => held.push(resolve));
      return { reply };
    },
  };
  const started = async () => {
    while (!held.length) await new Promise((r) => setTimeout(r, 5));
  };
  const release = async () => {
    await started();
    held.shift()!();
  };
  return { runtime, started, release };
}

async function setup(runtime: AgentRuntime = scriptedRuntime, env: NodeJS.ProcessEnv = {}) {
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime,
    maintenanceDelayMs: 5,
    env,
  });
  opened.push(app);
  const { store, engine } = app;
  const dylan = await store.createHuman('Dylan');
  const maya = await store.createHuman('Maya');
  const sam = await store.createHuman('Sam');
  const project = await store.createProject(dylan.id, 'Launch');
  await store.addMember(dylan.id, project.id, maya.id);
  const snap = (userId: string) =>
    store.snapshot(userId, [], { id: runtime.id, label: runtime.label });
  const general = (await snap(dylan.id)).conversations.find(
    (c) => c.kind === 'channel' && c.spaceId === project.id,
  )!;
  const agent = (await store.projectAgent(project.id))!;
  return { app, store, engine, dylan, maya, sam, project, general, agent, snap };
}

test('privacy: private notes, project membership and DMs are only visible to the right people', async () => {
  const { app, store, dylan, maya, sam, project, snap } = await setup();
  const personal = (await snap(dylan.id)).spaces.find((s) => s.kind === 'personal')!;
  const diary = await store.createResource(dylan.id, {
    spaceId: personal.id,
    kind: 'doc',
    body: 'pricing idea',
  });
  assert.equal(diary.visibility, 'private');
  const shared = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    body: 'Launch checklist',
  });
  const privateInProject = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    body: 'draft only for me',
    visibility: 'private',
  });
  const mayaIds = (await snap(maya.id)).resources.map((r) => r.id);
  assert.ok(mayaIds.includes(shared.id));
  assert.ok(!mayaIds.includes(diary.id));
  assert.ok(!mayaIds.includes(privateInProject.id));
  assert.equal(
    (await snap(sam.id)).spaces.some((s) => s.id === project.id),
    false,
  );
  await assert.rejects(
    () => store.updateResource(maya.id, diary.id, { body: 'x' }),
    /Not available/,
  );
  await assert.rejects(
    () => store.updateResource(maya.id, privateInProject.id, { visibility: 'space' }),
    /Not available/,
  );
  await store.updateResource(dylan.id, privateInProject.id, { visibility: 'space' });
  assert.ok(
    (await snap(maya.id)).resources.some((r) => r.id === privateInProject.id),
    'sharing keeps the original identity',
  );

  const dm = await store.openDm(dylan.id, maya.id);
  await store.postMessage(dylan.id, { conversationId: dm.id, text: 'Lunch?' });
  assert.equal((await store.openDm(maya.id, dylan.id)).id, dm.id);
  assert.ok((await snap(maya.id)).messages.some((m) => m.text === 'Lunch?'));
  assert.ok(!(await snap(sam.id)).messages.some((m) => m.text === 'Lunch?'));
  await assert.rejects(
    () => store.postMessage(sam.id, { conversationId: dm.id, text: 'hi' }),
    /Not available/,
  );
  await app.close();
});

test('situation 1: a workspace instruction runs a job and proposes shared work for approval', async () => {
  const { app, store, engine, dylan, maya, general, agent, snap } = await setup();
  const ask = await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: 'Create a doc called Launch brief',
    addressedTo: agent.id,
  });
  await engine.idle();
  const view = await snap(maya.id);
  const reply = view.messages.find((m) => m.authorId === agent.id && m.replyTo === ask.id)!;
  assert.ok(reply, 'agent replies in the thread of the instruction');
  assert.equal(reply.runtime, 'scripted');
  const approval = view.approvals.find((a) => a.id === reply.approvalId)!;
  assert.equal(approval.status, 'pending');
  assert.equal(view.jobs.find((j) => j.id === reply.jobId)!.status, 'awaiting_approval');
  assert.ok(
    !view.resources.some((r) => r.title === 'Launch brief'),
    'nothing changes before approval',
  );
  await store.decideApproval(maya.id, approval.id, 'approved');
  const doc = (await snap(dylan.id)).resources.find((r) => r.title === 'Launch brief')!;
  assert.equal(doc.visibility, 'space');
  assert.equal(doc.ownerId, agent.id);
  await assert.rejects(
    () => store.decideApproval(dylan.id, approval.id, 'declined'),
    /Already decided/,
  );
  await app.close();
});

test('two presses on the same suggestion at once apply it once', async () => {
  const { app, store, dylan, maya, project, general, agent } = await setup();
  const job = await store.createJob({
    agentId: agent.id,
    spaceId: project.id,
    conversationId: general.id,
    kind: 'instruction',
    request: 'Add a step',
    runtime: 'scripted',
  });
  const approval = await store.createApproval(job, {
    kind: 'add-step',
    title: 'Book the venue',
    body: '',
  });
  const [first, second] = await Promise.allSettled([
    store.decideApproval(dylan.id, approval.id, 'approved'),
    store.decideApproval(maya.id, approval.id, 'approved'),
  ]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.status, 'rejected');
  assert.equal(
    (await store.goals(project.id)).filter((g) => g.title === 'Book the venue').length,
    1,
  );
  assert.equal((await store.approval(approval.id))!.status, 'approved');
  await app.close();
});

test('a browser page keeps what it has open, quietly and only when it changes', async () => {
  const { store, engine, dylan, project } = await setup();
  const browser = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'browser',
    body: '',
  });
  const doc = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    body: 'Notes',
  });
  const body = { tabs: [{ url: 'https://example.com/', title: 'Example' }], active: 0, text: '' };
  // Counting changes from here: nothing the agents do about the new pages is still under way.
  await engine.idle();
  const before = store.version;
  await store.setBrowserBody(browser.id, body);
  assert.deepEqual(JSON.parse((await store.resource(browser.id))!.body).tabs, body.tabs);
  assert.equal(store.version, before + 1);
  await store.setBrowserBody(browser.id, body);
  assert.equal(store.version, before + 1, 'the same tabs again change nothing');
  await store.setBrowserBody(doc.id, body);
  assert.equal((await store.resource(doc.id))!.body, 'Notes', 'only a browser page takes it');
  assert.equal(
    (await store.revisions(dylan.id, browser.id)).length,
    1,
    'browsing is not a new version',
  );
});

test('a connection keeps its account and refresh token when a refresh leaves them out', async () => {
  const { store, dylan, maya } = await setup();
  await store.saveConnection(dylan.id, 'google', {
    account: 'dylan@example.com',
    access: 'a1',
    refresh: 'r1',
    expiresAt: 1,
  });
  await store.saveConnection(dylan.id, 'google', {
    account: '',
    access: 'a2',
    refresh: null,
    expiresAt: 2,
  });
  assert.deepEqual(await store.connection(dylan.id, 'google'), {
    account: 'dylan@example.com',
    access: 'a2',
    refresh: 'r1',
    expiresAt: 2,
  });
  assert.deepEqual(await store.connectionsOf(dylan.id), [
    { provider: 'google', account: 'dylan@example.com' },
  ]);
  assert.deepEqual(await store.connectionsOf(maya.id), [], 'only their own');
  await store.dropConnection(dylan.id, 'google');
  assert.equal(await store.connection(dylan.id, 'google'), null);
});

test('two people taking the same name at once: one gets it, the other is told it is taken', async () => {
  const { store } = await setup();
  const made = await Promise.allSettled([store.createHuman('Priya'), store.createHuman('priya')]);
  assert.deepEqual(made.map((m) => m.status).sort(), ['fulfilled', 'rejected']);
  const refused = made.find((m) => m.status === 'rejected') as PromiseRejectedResult;
  assert.match(refused.reason.message, /already on this server/);
  const priya = (made.find((m) => m.status === 'fulfilled') as PromiseFulfilledResult<any>).value;
  const own = await store.snapshot(priya.id, [], { id: 'x', label: 'x' });
  assert.ok(
    own.resources.some((r) => r.title === 'About you'),
    'with their About you page',
  );
});

test('two people opening the same chat or discussion at once get the same one', async () => {
  const { store, dylan, maya, project } = await setup();
  const [a, b] = await Promise.all([
    store.openDm(dylan.id, maya.id),
    store.openDm(maya.id, dylan.id),
  ]);
  assert.equal(a.id, b.id);
  const page = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    body: 'Plan',
  });
  const [c, d] = await Promise.all([
    store.openDiscussion(dylan.id, page.id),
    store.openDiscussion(maya.id, page.id),
  ]);
  assert.equal(c.id, d.id);
  assert.equal(
    (await store.sql.get(
      `select count(*) n from conversations where kind in ('dm', 'discussion')`,
    ))!.n,
    2,
  );
});

test('situation 2: a private ask is answered privately using what the asker can see', async () => {
  const { app, store, engine, dylan, maya, snap } = await setup();
  const personal = (await snap(dylan.id)).spaces.find((s) => s.kind === 'personal')!;
  await store.createResource(dylan.id, {
    spaceId: personal.id,
    kind: 'doc',
    body: 'Pricing experiment: tiered plans',
  });
  const mine = (await snap(dylan.id)).conversations.find((c) => c.kind === 'agent-private')!;
  await store.postMessage(dylan.id, { conversationId: mine.id, text: 'find pricing' });
  await engine.idle();
  const reply = (await snap(dylan.id)).messages.filter((m) => m.conversationId === mine.id).at(-1)!;
  assert.match(reply.text, /Pricing experiment/);
  assert.ok(!(await snap(maya.id)).conversations.some((c) => c.id === mine.id));
  assert.ok(!(await snap(maya.id)).messages.some((m) => m.id === reply.id));
  await app.close();
});

test('situation 4: discussing selected work anchors to the resource and respects its audience', async () => {
  const { app, store, dylan, maya, sam, project, general, snap } = await setup();
  const note = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    body: 'Ship on Friday',
  });
  const discussion = await store.openDiscussion(dylan.id, note.id);
  assert.equal((await store.openDiscussion(maya.id, note.id)).id, discussion.id);
  await store.postMessage(maya.id, {
    conversationId: discussion.id,
    text: 'Friday is tight',
    anchor: { resourceId: note.id, quote: 'Ship on Friday' },
  });
  const message = (await snap(dylan.id)).messages.find((m) => m.text === 'Friday is tight')!;
  assert.deepEqual(message.anchor, { resourceId: note.id, quote: 'Ship on Friday' });
  assert.ok(!(await snap(sam.id)).conversations.some((c) => c.id === discussion.id));
  const mine = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    body: 'mine',
    visibility: 'private',
  });
  await assert.rejects(
    () =>
      store.postMessage(dylan.id, {
        conversationId: general.id,
        text: 'see',
        anchor: { resourceId: mine.id, quote: 'mine' },
      }),
    /Share this item/,
  );
  await app.close();
});

test('situation 5: delegating ongoing work creates an assignment that keeps context current', async () => {
  const { app, store, engine, dylan, maya, project, general, agent, snap } = await setup();
  await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: 'Keep the orientation up to date',
    addressedTo: agent.id,
    delegate: true,
  });
  await engine.idle();
  const view = await snap(maya.id);
  const assignment = view.assignments.find((a) => a.agentId === agent.id)!;
  assert.ok(assignment.active);
  assert.ok(view.messages.some((m) => m.authorId === agent.id && /On it/.test(m.text)));
  const decision = await store.postMessage(maya.id, {
    conversationId: general.id,
    text: 'Launch in March',
  });
  await store.postMessage(maya.id, {
    conversationId: general.id,
    text: 'We decided on blue, I think',
  });
  await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'sheet',
    title: 'Budget',
    body: JSON.stringify({
      rows: [
        ['Item', 'Cost'],
        ['Travel', '3400'],
      ],
    }),
  });
  await engine.idle();
  // Marking a message Decided is enough on its own to bring the summary up to date.
  await store.resolveMessage(dylan.id, decision.id, true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await engine.idle();
  const orientation = (await snap(dylan.id)).resources.find((r) => r.role === 'orientation')!;
  // Only a message someone marked Decided counts as decided; saying "decided" does not.
  const decided = orientation.body.split('## Decided')[1].split('##')[0];
  assert.match(decided, /Launch in March · Maya/);
  assert.doesNotMatch(decided, /blue/);
  assert.match(orientation.body, /Maya: We decided on blue/);
  // A sheet is named, not dumped as a grid.
  assert.match(orientation.body, /\*\*Budget\*\* · sheet/);
  assert.doesNotMatch(orientation.body, /Travel|\| A \|/);
  assert.doesNotMatch(orientation.body, /project/i);
  assert.equal(orientation.updatedBy, agent.id);
  await store.stopAssignment(dylan.id, assignment.id);
  assert.equal((await snap(dylan.id)).assignments[0].active, false);
  await app.close();
});

test('unsolicited replies: the project agent may chip in on a relevant question, throttled', async () => {
  const { app, store, engine, dylan, maya, project, general, agent, snap } = await setup();
  await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'Pricing research',
    body: 'Tiers',
  });
  await store.postMessage(maya.id, {
    conversationId: general.id,
    text: 'Where did we land on pricing?',
  });
  await engine.idle();
  // Its introduction when the workspace was made is not an answer; only answers carry a job.
  const answers = async () =>
    (await snap(dylan.id)).messages.filter((m) => m.authorId === agent.id && m.jobId);
  const proactive = await answers();
  assert.equal(proactive.length, 1);
  assert.match(proactive[0].text, /Pricing research/);
  await store.postMessage(maya.id, {
    conversationId: general.id,
    text: 'And the pricing deadline?',
  });
  await engine.idle();
  assert.equal((await answers()).length, 1, 'cooldown holds');
  await app.close();
});

test('openai runtime: parses replies, records usage and says so past the daily budget, answering nothing', async () => {
  const calls: any[] = [];
  const headers: string[] = [];
  let usage = 0;
  const fakeFetch = (async (_url: string, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)));
    headers.push(String((init.headers as Record<string, string>).authorization));
    return new Response(
      JSON.stringify({
        usage: { total_tokens: 120 },
        choices: [{ message: { content: JSON.stringify({ reply: 'Real model answer' }) } }],
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
  const runtime = createOpenAIRuntime({
    apiKey: PLACEHOLDER_KEY,
    dailyTokenLimit: 150,
    usageToday: () => usage,
    addUsage: (t) => void (usage += t),
    fetch: fakeFetch,
  });
  const { app, store, engine, dylan, snap } = await setup(runtime);
  const mine = (await snap(dylan.id)).conversations.find((c) => c.kind === 'agent-private')!;
  await store.postMessage(dylan.id, { conversationId: mine.id, text: 'hello' });
  await engine.idle();
  let last = (await snap(dylan.id)).messages.filter((m) => m.conversationId === mine.id).at(-1)!;
  assert.equal(last.text, 'Real model answer');
  assert.equal(last.runtime, 'openai');
  assert.equal(calls[0].model, 'gpt-6-luna', 'every agent uses gpt-6-luna');
  assert.equal(headers[0], `Bearer ${PLACEHOLDER_KEY}`);
  assert.ok(
    !JSON.stringify(calls[0]).includes(PLACEHOLDER_KEY),
    'the key only travels in the auth header',
  );
  // Your agent also keeps "About you" after a private chat, which is a second call.
  const before = calls.length;
  usage = 1000;
  await store.postMessage(dylan.id, { conversationId: mine.id, text: 'summarize' });
  await engine.idle();
  last = (await snap(dylan.id)).messages.filter((m) => m.conversationId === mine.id).at(-1)!;
  assert.equal(last.runtime, 'openai');
  assert.match(last.text, /^I couldn't finish that: .*Daily token budget of 150 reached/);
  assert.equal(calls.length, before, 'nothing reaches the model past the budget');
  await app.close();
});

test('openai runtime: waits and retries when rate limited, then says so plainly', async () => {
  const busy = (message: string, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify({ error: { message } }), { status: 429, headers });
  const ok = () =>
    new Response(
      JSON.stringify({
        usage: { total_tokens: 10 },
        choices: [{ message: { content: JSON.stringify({ reply: 'After the wait' }) } }],
      }),
      { status: 200 },
    );
  const task = { request: 'hi', context: {} } as unknown as AgentTask;
  const make = (answers: (() => Response)[], waits: number[]) => {
    let calls = 0;
    const runtime = createOpenAIRuntime({
      apiKey: PLACEHOLDER_KEY,
      dailyTokenLimit: 1e9,
      usageToday: () => 0,
      addUsage: () => {},
      fetch: (async () => answers[Math.min(calls++, answers.length - 1)]()) as typeof fetch,
      sleep: async (ms) => void waits.push(ms),
    });
    return { runtime, calls: () => calls };
  };
  const limited =
    'Rate limit reached for gpt-6-luna in organization org-Abc123 on tokens per min (TPM). Please try again in 1.5s.';

  // Told how long to wait: waits that long, then answers.
  const waits: number[] = [];
  const first = make(
    [() => busy(limited), () => busy('slow down', { 'retry-after': '2' }), ok],
    waits,
  );
  assert.equal((await first.runtime.run(task)).reply, 'After the wait');
  assert.deepEqual(waits, [1600, 2000]);

  // Still busy after every try: gives up in under a minute with a plain message and no account id.
  const always = make([() => busy(limited)], []);
  await assert.rejects(always.runtime.run(task), (error: Error) => {
    assert.match(error.message, /per-minute limit\)\. Try again in a minute/);
    assert.ok(!error.message.includes('org-'));
    return true;
  });
  assert.ok(always.calls() > 1 && always.calls() <= 6);

  // Out of credit: waiting won't help, so it is not retried.
  const broke = make([() => busy('You exceeded your current quota (insufficient_quota)')], []);
  await assert.rejects(broke.runtime.run(task), /out of credit/);
  assert.equal(broke.calls(), 1);
});

test('openai runtime: a whole-page draft has room, and one cut off at the limit says so', async () => {
  const sent: { max_completion_tokens: number }[] = [];
  let calls = 0;
  const runtime = createOpenAIRuntime({
    apiKey: PLACEHOLDER_KEY,
    dailyTokenLimit: 1e9,
    usageToday: () => 0,
    addUsage: () => {},
    fetch: (async (_url: string, init: RequestInit) => {
      calls++;
      sent.push(JSON.parse(String(init.body)));
      // What gpt-6-luna sent back on 2026-12-03 when its reasoning used up the allowance.
      return new Response(
        JSON.stringify({
          usage: { total_tokens: 900 },
          choices: [{ finish_reason: 'length', message: { content: '' } }],
        }),
        { status: 200 },
      );
    }) as typeof fetch,
  });
  const result = await runtime.run({ request: 'restructure this page', context: {} } as never);
  assert.ok(sent[0].max_completion_tokens >= 4000, 'room for a page rewritten as a suggestion');
  assert.match(result.reply ?? '', /ran past its length limit/);
  assert.equal(result.malformed, undefined, 'not retried: a retry would be cut off the same way');
  assert.equal(calls, 1);
});

test('fallback: Claude Sonnet 5.5 on Nous answers only when OpenAI cannot, labelled and counted', async () => {
  const answer = (reply: string, extra: Record<string, unknown> = {}) =>
    new Response(
      JSON.stringify({
        usage: { total_tokens: 40, ...extra },
        choices: [{ message: { content: JSON.stringify({ reply }) } }],
      }),
      { status: 200 },
    );
  const sent: { host: string; model: string; auth: string }[] = [];
  let openaiDown = true;
  const fakeFetch = (async (url: string, init: RequestInit) => {
    const host = new URL(url).host;
    sent.push({
      host,
      model: JSON.parse(String(init.body)).model,
      auth: String((init.headers as Record<string, string>).authorization),
    });
    if (host === 'api.openai.com')
      return openaiDown
        ? new Response(JSON.stringify({ error: { message: 'Rate limit reached' } }), {
            status: 429,
          })
        : answer('From OpenAI');
    return answer('From Sonnet', { cost: 0.002 });
  }) as unknown as typeof fetch;
  let tokens = 0;
  const fallbackUse: [number, number][] = [];
  const runtime = createOpenAIRuntime({
    apiKey: PLACEHOLDER_KEY,
    dailyTokenLimit: 1e9,
    usageToday: () => tokens,
    addUsage: (t) => void (tokens += t),
    fetch: fakeFetch,
    sleep: async () => {},
    fallback: {
      apiKey: 'nous-test-key',
      fetch: fakeFetch,
      addUsage: (t, dollars) => void fallbackUse.push([t, dollars]),
    },
  });
  assert.equal(runtime.fallback, 'Claude Sonnet 5.5');
  const { app, store, engine, dylan, snap } = await setup(runtime);
  const mine = (await snap(dylan.id)).conversations.find((c) => c.kind === 'agent-private')!;
  const lastReply = async () =>
    (await snap(dylan.id)).messages
      .filter((m) => m.conversationId === mine.id && m.authorId !== dylan.id)
      .at(-1)!;

  // OpenAI turns every try away: Sonnet answers through Nous, and the reply says who answered.
  await store.postMessage(dylan.id, { conversationId: mine.id, text: 'hello' });
  await engine.idle();
  assert.equal((await lastReply()).text, 'From Sonnet');
  assert.equal((await lastReply()).runtime, 'nous');
  const nous = sent.filter((c) => c.host === 'inference-api.nousresearch.com');
  assert.ok(nous.length >= 1);
  assert.ok(nous.every((c) => c.model === 'anthropic/claude-sonnet-5.5'));
  assert.ok(
    nous.every((c) => c.auth === 'Bearer nous-test-key'),
    "its own key, never OpenAI's",
  );
  const firstNous = sent.findIndex((c) => c.host === 'inference-api.nousresearch.com');
  assert.ok(firstNous > 1, 'only after OpenAI was retried');
  assert.ok(fallbackUse.length >= 1 && fallbackUse.every(([t, d]) => t === 40 && d === 0.002));
  assert.ok(tokens >= 40, 'fallback tokens count toward the daily budget too');

  // OpenAI works: Sonnet is never asked.
  openaiDown = false;
  sent.length = 0;
  fallbackUse.length = 0;
  await store.postMessage(dylan.id, { conversationId: mine.id, text: 'and now?' });
  await engine.idle();
  assert.equal((await lastReply()).text, 'From OpenAI');
  assert.equal((await lastReply()).runtime, 'openai');
  assert.ok(sent.length >= 1 && sent.every((c) => c.host === 'api.openai.com'));
  assert.equal(fallbackUse.length, 0);

  // A bad request is OpenAI answering, not OpenAI being down: no fallback.
  const badRequest = createOpenAIRuntime({
    apiKey: PLACEHOLDER_KEY,
    dailyTokenLimit: 1e9,
    usageToday: () => 0,
    addUsage: () => {},
    fetch: (async () =>
      new Response(JSON.stringify({ error: { message: 'bad' } }), {
        status: 400,
      })) as unknown as typeof fetch,
    fallback: { apiKey: 'nous-test-key', fetch: fakeFetch, addUsage: () => assert.fail() },
  });
  await assert.rejects(
    badRequest.run({ request: 'hi', context: {} } as unknown as AgentTask),
    /OpenAI request failed \(400\)/,
  );

  // The usage store keeps the fallback's tokens and dollars.
  await store.addProviderUsage('nous', 40, 0.002);
  await store.addProviderUsage('nous', 60, 0.003);
  const used = await store.providerUsage('nous');
  assert.equal(used.tokens, 100);
  assert.ok(Math.abs(used.dollars - 0.005) < 1e-9);
  await app.close();
});

test('no key: agents are not connected, say so, and nothing answers in their place', async () => {
  const { store, engine, dylan, snap } = await setup(selectRuntime({}, null!));
  const mine = (await snap(dylan.id)).conversations.find((c) => c.kind === 'agent-private')!;
  await store.postMessage(dylan.id, { conversationId: mine.id, text: 'hello' });
  await engine.idle();
  const replies = (await snap(dylan.id)).messages.filter(
    (m) => m.conversationId === mine.id && m.authorId !== dylan.id,
  );
  assert.equal(replies.length, 1);
  assert.equal(replies[0].runtime, 'none');
  assert.match(replies[0].text, /^I couldn't finish that: agents are not connected/);
});

test('http: sessions, CSRF header, auth and static path traversal', async () => {
  const app = await createApp({
    database: await testDatabase(),
    staticDir: fileURLToPath(new URL('../shared/', import.meta.url)),
    runtime: scriptedRuntime,
  });
  opened.push(app);
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const h = { 'content-type': 'application/json', 'x-workstation': '1' };
  assert.equal((await fetch(`${base}/api/snapshot`)).status, 401);
  const forged = await fetch(`${base}/api/join`, {
    method: 'POST',
    body: JSON.stringify({ name: 'Eve' }),
  });
  assert.equal(forged.status, 403, 'state-changing requests need the app header');
  const join = await fetch(`${base}/api/join`, {
    method: 'POST',
    headers: h,
    body: JSON.stringify({ name: 'Dylan' }),
  });
  const setCookie = join.headers.get('set-cookie')!;
  assert.match(setCookie, /HttpOnly/);
  const cookie = setCookie.split(';')[0];
  const snapshot = await (await fetch(`${base}/api/snapshot`, { headers: { cookie } })).json();
  assert.equal(snapshot.me.name, 'Dylan');
  assert.equal(snapshot.runtime.id, 'scripted');
  const traversal = await fetch(`${base}/..%2f..%2fpackage.json`);
  assert.ok(!(await traversal.text()).includes('devDependencies'));
  await app.close();
});

test('roster: project agents are shared, personal agents stay with their owner, and both can be edited', async () => {
  const { store, dylan, maya, sam, project, general, snap } = await setup();
  const scout = await store.newAgent(dylan.id, {
    name: 'Scout',
    purpose: 'Compare vendors',
    spaceId: project.id,
  });
  const mine = await store.newAgent(dylan.id, { name: 'Notebook', purpose: 'My own notes' });
  assert.equal(scout.role, 'project');
  assert.equal(mine.role, 'personal');
  // A teammate sees the shared agent and may address it; the private one is invisible to them.
  const mayaView = await snap(maya.id);
  assert.ok(mayaView.users.some((u) => u.id === scout.id));
  assert.ok(!mayaView.users.some((u) => u.id === mine.id));
  assert.ok((await store.addressableAgents(maya.id, general)).some((a) => a.id === scout.id));
  assert.ok(
    (await snap(dylan.id)).conversations.some(
      (c) => c.kind === 'agent-private' && c.participantIds.includes(mine.id),
    ),
  );
  // Any member edits a project agent; only the owner edits a personal one; outsiders edit neither.
  assert.equal(
    (await store.updateAgent(maya.id, scout.id, { name: 'Scout 2', hue: 400 })).name,
    'Scout 2',
  );
  assert.equal((await store.user(scout.id))!.character!.hue, 40);
  await assert.rejects(() => store.updateAgent(maya.id, mine.id, { name: 'Taken' }));
  await assert.rejects(() => store.updateAgent(sam.id, scout.id, { name: 'Taken' }));
  assert.equal(
    (await store.updateAgent(dylan.id, mine.id, { instructions: 'Be brief.' })).instructions,
    'Be brief.',
  );
});

test('an agent asked for in conversation joins the roster only after a person approves it', async () => {
  const { store, engine, dylan, project, general, agent, snap } = await setup();
  await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: 'create an agent called Courier to track deliveries',
    addressedTo: agent.id,
  });
  await engine.idle();
  const approval = (await snap(dylan.id)).approvals.find(
    (a) => a.proposal.kind === 'create-agent',
  )!;
  assert.equal(approval.proposal.title, 'Courier');
  assert.equal((await store.projectAgents(project.id)).length, 1);
  await store.decideApproval(dylan.id, approval.id, 'approved');
  const added = (await store.projectAgents(project.id)).find((a) => a.name === 'Courier')!;
  assert.equal(added.purpose, 'track deliveries');
});

test('goals: lightweight steps that only members can see or change', async () => {
  const { store, dylan, maya, sam, project, agent, snap } = await setup();
  const goal = await store.createGoal(dylan.id, { spaceId: project.id, title: 'Choose packaging' });
  const updated = await store.updateGoal(maya.id, goal.id, {
    ownerId: maya.id,
    agentId: agent.id,
    due: '2027-05-30',
    done: true,
  });
  assert.deepEqual(
    [updated.ownerId, updated.agentId, updated.due, updated.done],
    [maya.id, agent.id, '2027-05-30', true],
  );
  // People outside the project cannot be made owners, and cannot touch or see the goal.
  assert.equal((await store.updateGoal(dylan.id, goal.id, { ownerId: sam.id })).ownerId, null);
  await assert.rejects(() => store.updateGoal(sam.id, goal.id, { done: false }));
  assert.equal((await snap(sam.id)).goals.length, 0);
  assert.equal((await snap(maya.id)).goals.length, 1);
});

test('pins point at a message; a pin of a private conversation never becomes shared', async () => {
  const { store, dylan, maya, sam, project, general, snap } = await setup();
  const canvas = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'canvas',
    body: '',
  });
  const said = await store.postMessage(maya.id, {
    conversationId: general.id,
    text: 'Deposit due Friday',
  });
  const pin = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'pin',
    parentId: canvas.id,
    body: JSON.stringify({ messageId: said.id }),
  });
  assert.equal(pin.visibility, 'space');
  assert.equal(JSON.parse(pin.body).quote, 'Deposit due Friday');
  // A direct message pinned onto a shared canvas stays visible to its pinner only.
  const dm = await store.openDm(maya.id, dylan.id);
  const whisper = await store.postMessage(maya.id, { conversationId: dm.id, text: 'between us' });
  const privatePin = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'pin',
    parentId: canvas.id,
    body: JSON.stringify({ messageId: whisper.id }),
    visibility: 'space',
  });
  assert.equal(privatePin.visibility, 'private');
  assert.ok(!(await snap(maya.id)).resources.some((r) => r.id === privatePin.id));
  assert.ok((await snap(maya.id)).resources.some((r) => r.id === pin.id));
  // Someone who cannot read the conversation cannot pin from it, and it cannot feed a shared plan.
  const samSpace = (await snap(sam.id)).spaces[0].id;
  const samCanvas = await store.createResource(sam.id, {
    spaceId: samSpace,
    kind: 'canvas',
    body: '',
  });
  await assert.rejects(() =>
    store.createResource(sam.id, {
      spaceId: samSpace,
      kind: 'pin',
      parentId: samCanvas.id,
      body: JSON.stringify({ messageId: whisper.id }),
    }),
  );
  const step = await store.createGoal(dylan.id, {
    spaceId: project.id,
    title: 'between us',
    sourceMessageId: whisper.id,
  });
  assert.equal(step.sourceMessageId, null);
});

test('pages: documents, sheets, decks and canvases live in folders; a canvas has one plan', async () => {
  const { store, dylan, maya, project } = await setup();
  const folder = await store.createFolder(dylan.id, { spaceId: project.id, title: 'Vendors' });
  const doc = await store.createResource(maya.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'Shortlist',
    body: '# Shortlist',
    parentId: folder.id,
  });
  assert.equal(doc.parentId, folder.id);
  const sheet = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'sheet',
    body: '',
  });
  assert.equal(JSON.parse(sheet.body).rows.length, 8);
  const deck = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'deck',
    body: '',
  });
  assert.equal(JSON.parse(deck.body).slides.length, 1);
  const canvas = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'canvas',
    body: '',
  });
  // Pages move between folders; canvas pieces need a canvas.
  assert.equal(
    (await store.updateResource(dylan.id, sheet.id, { parentId: folder.id })).parentId,
    folder.id,
  );
  await assert.rejects(
    () => store.createResource(dylan.id, { spaceId: project.id, kind: 'sticky', body: 'x' }),
    /canvas/,
  );
  await assert.rejects(
    () =>
      store.createResource(dylan.id, {
        spaceId: project.id,
        kind: 'sticky',
        body: 'x',
        parentId: folder.id,
      }),
    /canvas/,
  );
  const first = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'plan',
    body: '',
    parentId: canvas.id,
  });
  const second = await store.createResource(maya.id, {
    spaceId: project.id,
    kind: 'plan',
    body: '',
    parentId: canvas.id,
    placement: { x: 24, y: 24, width: 384, height: 312 },
  });
  assert.equal(second.id, first.id);
  assert.equal(second.placement?.x, 24);
  // Renaming a folder is allowed; nothing else about it is.
  assert.equal(
    (await store.updateResource(dylan.id, folder.id, { title: 'Suppliers' })).title,
    'Suppliers',
  );
});

test('a canvas is arranged together, and its pieces follow who can open it', async () => {
  const { store, dylan, maya, project, snap } = await setup();
  const canvas = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'canvas',
    body: '',
  });
  const piece = (kind: 'sticky' | 'shape' | 'frame' | 'note', body: string, style?: string) =>
    store.createResource(dylan.id, {
      spaceId: project.id,
      kind,
      body,
      style,
      parentId: canvas.id,
      placement: { x: 96, y: 96, width: 168, height: 96 },
    });
  const sticky = await piece('sticky', 'Ask Jon', 'pink');
  const shape = await piece('shape', 'Decide', 'diamond');
  assert.equal(sticky.style, 'pink');
  assert.equal(shape.style, 'diamond');
  assert.equal((await piece('sticky', 'x', 'nonsense')).style, 'yellow');
  const seen = async (userId: string, id: string) =>
    (await snap(userId)).resources.find((r) => r.id === id);
  // Moving a piece moves it for everyone.
  await store.updateResource(maya.id, sticky.id, {
    placement: { x: 480, y: 240, width: 168, height: 96 },
  });
  assert.equal((await seen(dylan.id, sticky.id))!.placement?.x, 480);
  // Arrows join two pieces on the same canvas, and go when either end goes.
  const arrow = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'arrow',
    parentId: canvas.id,
    body: JSON.stringify({ from: sticky.id, to: shape.id }),
  });
  const other = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'canvas',
    body: '',
  });
  await assert.rejects(() =>
    store.createResource(dylan.id, {
      spaceId: project.id,
      kind: 'arrow',
      parentId: other.id,
      body: JSON.stringify({ from: sticky.id, to: shape.id }),
    }),
  );
  await store.deleteResource(dylan.id, shape.id);
  assert.equal(await seen(dylan.id, arrow.id), undefined);
  // A page placed on the canvas as a live card: a private page gives a private card.
  const mine = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'Draft',
    body: 'secret',
    visibility: 'private',
  });
  const card = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'embed',
    parentId: canvas.id,
    body: JSON.stringify({ resourceId: mine.id }),
  });
  assert.equal(card.visibility, 'private');
  assert.equal(await seen(maya.id, card.id), undefined);
  // Making the canvas private hides every piece on it.
  await store.updateResource(dylan.id, canvas.id, { visibility: 'private' });
  assert.equal(await seen(maya.id, sticky.id), undefined);
  assert.ok(await seen(dylan.id, sticky.id));
  await assert.rejects(
    () => store.updateResource(maya.id, sticky.id, { body: 'x' }),
    /Not available/,
  );
});

test('a private page can be opened to one person or agent without sharing it with everyone', async () => {
  const { store, dylan, maya, sam, project, agent, snap } = await setup();
  const page = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'Offer',
    body: 'numbers',
    visibility: 'private',
  });
  const can = async (userId: string) =>
    (await snap(userId)).resources.some((r) => r.id === page.id);
  assert.equal(await can(maya.id), false);
  await assert.rejects(() => store.setGrant(maya.id, page.id, maya.id, true), /owner/);
  await assert.rejects(() => store.setGrant(dylan.id, page.id, sam.id, true), /not in this space/);
  await store.setGrant(dylan.id, page.id, maya.id, true);
  assert.equal(await can(maya.id), true);
  assert.deepEqual((await snap(dylan.id)).resources.find((r) => r.id === page.id)!.grants, [
    maya.id,
  ]);
  assert.equal(await store.canReadResource(agent.id, page), false);
  await store.setGrant(dylan.id, page.id, agent.id, true);
  assert.equal(await store.canReadResource(agent.id, page), true);
  await store.setGrant(dylan.id, page.id, maya.id, false);
  assert.equal(await can(maya.id), false);
});

test('channels: pinned pages, reactions, live pieces of a page, and sheet cells', async () => {
  const { store, dylan, maya, sam, project, general, snap } = await setup();
  const sheet = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'sheet',
    title: 'Budget',
    body: JSON.stringify({
      rows: [
        ['Item', 'Cost'],
        ['Stall', '180'],
      ],
    }),
  });
  await store.setPin(maya.id, general.id, sheet.id, true);
  assert.deepEqual(
    (await snap(dylan.id)).conversations.find((c) => c.id === general.id)!.pinnedIds,
    [sheet.id],
  );
  const secret = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    body: 'x',
    visibility: 'private',
  });
  await assert.rejects(() => store.setPin(dylan.id, general.id, secret.id, true), /shared/);
  await assert.rejects(() => store.setPin(sam.id, general.id, sheet.id, true), /Not available/);
  // Part of a page inside a message; never a private page in a shared conversation.
  const said = await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: 'Rows here',
    embed: { resourceId: sheet.id, from: 0, to: 1 },
  });
  assert.deepEqual(said.embed, { resourceId: sheet.id, from: 0, to: 1 });
  await assert.rejects(
    () =>
      store.postMessage(dylan.id, {
        conversationId: general.id,
        text: 'x',
        embed: { resourceId: secret.id },
      }),
    /Share this page/,
  );
  await store.toggleReaction(maya.id, said.id, '👍');
  await store.toggleReaction(dylan.id, said.id, '👍');
  const reacted = async () =>
    (await snap(dylan.id)).messages.find((m) => m.id === said.id)!.reactions;
  assert.deepEqual(await reacted(), [{ emoji: '👍', userIds: [maya.id, dylan.id] }]);
  await store.toggleReaction(maya.id, said.id, '👍');
  assert.deepEqual(await reacted(), [{ emoji: '👍', userIds: [dylan.id] }]);
  await assert.rejects(() => store.toggleReaction(sam.id, said.id, '👍'), /Not available/);
  // Two people changing different cells at the same moment keep both changes; the sheet grows.
  await Promise.all([
    store.setCell(dylan.id, sheet.id, 1, 1, '200'),
    store.setCell(maya.id, sheet.id, 2, 0, 'Clay'),
  ]);
  assert.deepEqual(JSON.parse((await store.resource(sheet.id))!.body).rows, [
    ['Item', 'Cost'],
    ['Stall', '200'],
    ['Clay', ''],
  ]);
  await assert.rejects(() => store.setCell(sam.id, sheet.id, 0, 0, 'x'), /Not available/);
  // Removing the page takes its pin down.
  await store.deleteResource(dylan.id, sheet.id);
  assert.deepEqual(
    (await snap(dylan.id)).conversations.find((c) => c.id === general.id)!.pinnedIds,
    [],
  );
});

test('comments on a page: an agent suggests an edit to the highlighted text, a person accepts it', async () => {
  const { store, engine, dylan, maya, project, agent, snap } = await setup();
  const page = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'Shortlist',
    body: '# Shortlist\n\nPaperie costs $58 for 50 boxes.',
  });
  const feed = await store.openDiscussion(dylan.id, page.id);
  const comment = await store.postMessage(dylan.id, {
    conversationId: feed.id,
    text: 'replace this with: Paperie costs $61 for 50 boxes.',
    addressedTo: agent.id,
    anchor: { resourceId: page.id, quote: 'Paperie costs $58 for 50 boxes.' },
  });
  await engine.idle();
  const reply = (await snap(maya.id)).messages.find((m) => m.replyTo === comment.id)!;
  assert.ok(reply.approvalId);
  assert.deepEqual(reply.sourceIds, [page.id]);
  const approval = (await snap(maya.id)).approvals.find((a) => a.id === reply.approvalId)!;
  assert.equal(approval.proposal.kind, 'edit-doc');
  assert.equal(approval.proposal.resourceId, page.id);
  await store.decideApproval(maya.id, approval.id, 'approved');
  assert.match((await store.resource(page.id))!.body, /\$61 for 50 boxes/);
  assert.equal((await store.resource(page.id))!.updatedBy, agent.id);
  await store.resolveMessage(maya.id, comment.id, true);
  assert.equal((await snap(dylan.id)).messages.find((m) => m.id === comment.id)!.resolved, true);
  // If the text has moved on, the suggestion says so instead of guessing.
  const again = await store.postMessage(dylan.id, {
    conversationId: feed.id,
    text: 'replace this with: $70',
    addressedTo: agent.id,
    anchor: { resourceId: page.id, quote: '$61 for 50 boxes' },
  });
  await engine.idle();
  await store.updateResource(dylan.id, page.id, { body: '# Shortlist\n\nAll change.' });
  const second = (await snap(dylan.id)).messages.find((m) => m.replyTo === again.id)!;
  await assert.rejects(
    () => store.decideApproval(dylan.id, second.approvalId!, 'approved'),
    /changed/,
  );
});

test('your own agent: answers from what you are looking at, hands work on, and keeps it private', async () => {
  const seenTasks: any[] = [];
  const runtime: AgentRuntime = {
    id: 'probe',
    label: 'Probe',
    async run(task) {
      seenTasks.push(task);
      if (task.agent.role === 'personal' && /vendors/.test(task.request))
        return {
          reply: 'I handed that to the project agent.',
          handoff: { to: task.context.colleagues[0].name, request: 'Compare the vendors' },
        };
      if (task.conversation.kind === 'handoff')
        return {
          reply: 'Paperie is cheapest.',
          sources: ['Shortlist'],
          proposal: { kind: 'create-doc', title: 'Vendor comparison', body: '# Comparison' },
        };
      if (task.kind === 'maintenance') return {};
      return { reply: 'ok', sources: task.context.focus.map((f) => f.title) };
    },
  };
  const { store, engine, dylan, maya, project, general, agent, snap } = await setup(runtime);
  const page = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'Shortlist',
    body: 'Paperie $58. Boxwell $74.',
  });
  await store.postMessage(maya.id, { conversationId: general.id, text: 'We decided on Paperie' });
  const mine = (await snap(dylan.id)).conversations.find((c) => c.kind === 'agent-private')!;
  await store.postMessage(dylan.id, {
    conversationId: mine.id,
    text: 'what is this page',
    context: { resourceIds: [page.id], spaceId: project.id, conversationIds: [general.id] },
  });
  await engine.idle();
  const asked = seenTasks.find((t) => t.request === 'what is this page');
  assert.equal(asked.spaceName, 'Launch');
  assert.equal(asked.context.focus[0].body, 'Paperie $58. Boxwell $74.');
  assert.ok(asked.context.recent.some((m: any) => m.text === 'We decided on Paperie'));
  assert.equal(asked.context.colleagues[0].name, agent.name);
  assert.deepEqual(
    (await snap(dylan.id)).messages.filter((m) => m.conversationId === mine.id).at(-1)!.sourceIds,
    [page.id],
  );

  await store.postMessage(dylan.id, {
    conversationId: mine.id,
    text: 'compare the vendors',
    context: { resourceIds: [page.id], spaceId: project.id },
  });
  await engine.idle();
  const thread = (await snap(dylan.id)).messages.filter((m) => m.conversationId === mine.id);
  const relayed = thread.at(-1)!;
  assert.equal(relayed.authorId, agent.id, 'the colleague answers in the private conversation');
  assert.equal(relayed.text, 'Paperie is cheapest.');
  // The colleague never saw the private conversation itself.
  const handed = seenTasks.find((t) => t.conversation.kind === 'handoff');
  assert.deepEqual(handed.context.recent, []);
  // Nobody else sees the conversation, the job or the suggestion that came out of it.
  const other = await snap(maya.id);
  assert.ok(!other.messages.some((m) => m.conversationId === mine.id));
  assert.ok(!other.approvals.some((a) => a.id === relayed.approvalId));
  await assert.rejects(() => store.decideApproval(maya.id, relayed.approvalId!, 'approved'));
  // Accepting it makes a page that is private to the person who asked.
  const decided = await store.decideApproval(dylan.id, relayed.approvalId!, 'approved');
  const made = (await store.resource(decided.resultResourceId!))!;
  assert.equal(made.visibility, 'private');
  assert.equal(made.ownerId, dylan.id);
  assert.ok(!(await snap(maya.id)).resources.some((r) => r.id === made.id));
});

test('a removed item can be brought back by the person who removed it', async () => {
  const { store, dylan, maya, project, snap } = await setup();
  const note = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    body: 'Keep me',
  });
  await store.deleteResource(dylan.id, note.id);
  assert.ok(!(await snap(dylan.id)).resources.some((r) => r.id === note.id));
  await assert.rejects(() => store.restoreResource(maya.id, note.id));
  await store.restoreResource(dylan.id, note.id);
  assert.ok((await snap(maya.id)).resources.some((r) => r.id === note.id));
});

test('retiring an agent stops its work and keeps its history', async () => {
  const { store, dylan, project, general, snap } = await setup();
  const scout = await store.newAgent(dylan.id, { name: 'Scout', spaceId: project.id });
  const goal = await store.createGoal(dylan.id, { spaceId: project.id, title: 'Compare quotes' });
  await store.updateGoal(dylan.id, goal.id, { agentId: scout.id });
  await store.retireAgent(dylan.id, scout.id);
  assert.equal((await snap(dylan.id)).users.find((u) => u.id === scout.id)?.retired, true);
  assert.ok(!(await store.addressableAgents(dylan.id, general)).some((a) => a.id === scout.id));
  assert.equal((await snap(dylan.id)).goals[0].agentId, null);
});

test('skills: written once, given to agents, shared ones stay with their space', async () => {
  const seen: any[] = [];
  const runtime: AgentRuntime = {
    id: 'probe',
    label: 'Probe',
    async run(task) {
      seen.push(task);
      if (/remember/.test(task.request))
        return {
          reply: 'Saved as a skill once approved.',
          proposal: { kind: 'create-skill', title: 'Price check', body: '1. Read the quotes.' },
        };
      return task.kind === 'maintenance' ? {} : { reply: 'ok' };
    },
  };
  const { store, engine, dylan, maya, sam, project, general, agent, snap } = await setup(runtime);
  const skill = await store.createSkill(maya.id, {
    spaceId: project.id,
    name: 'Launch copy',
    description: 'When asked to write announcement copy',
    body: 'Lead with the customer problem. No superlatives.',
  });
  assert.ok(
    (await snap(dylan.id)).skills.some((s) => s.id === skill.id),
    'shared with the space',
  );
  assert.ok(!(await snap(sam.id)).skills.some((s) => s.id === skill.id));
  await assert.rejects(() => store.updateSkill(sam.id, skill.id, { name: 'x' }), /Not available/);
  await store.setAgentSkill(dylan.id, agent.id, skill.id, true);
  assert.deepEqual((await snap(maya.id)).users.find((u) => u.id === agent.id)!.skillIds, [
    skill.id,
  ]);
  // A private skill belongs to its owner and cannot be put on a shared agent.
  const personal = (await snap(dylan.id)).spaces.find((s) => s.kind === 'personal')!;
  const own = await store.createSkill(dylan.id, {
    spaceId: personal.id,
    name: 'My voice',
    body: 'Short.',
  });
  assert.ok(!(await snap(maya.id)).skills.some((s) => s.id === own.id));
  await assert.rejects(
    () => store.setAgentSkill(dylan.id, agent.id, own.id, true),
    /shared with its space/,
  );
  const mine = (await snap(dylan.id)).users.find(
    (u) => u.role === 'personal' && u.ownerId === dylan.id,
  )!;
  await store.setAgentSkill(dylan.id, mine.id, own.id, true);
  await assert.rejects(
    () => store.setAgentSkill(maya.id, mine.id, skill.id, true),
    /Not available/,
  );
  // The agent is told its skills when it works.
  await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: 'draft it',
    addressedTo: agent.id,
  });
  await engine.idle();
  assert.deepEqual(seen.find((t) => t.request === 'draft it').agent.skills, [
    {
      name: 'Launch copy',
      when: 'When asked to write announcement copy',
      steps: 'Lead with the customer problem. No superlatives.',
    },
  ]);
  // An agent can propose a skill for itself; a person says yes.
  const ask = await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: 'remember how to check prices',
    addressedTo: agent.id,
  });
  await engine.idle();
  const reply = (await snap(dylan.id)).messages.find((m) => m.replyTo === ask.id)!;
  await store.decideApproval(maya.id, reply.approvalId!, 'approved');
  const learned = (await snap(dylan.id)).skills.find((s) => s.name === 'Price check')!;
  assert.equal(learned.spaceId, project.id);
  assert.ok(
    (await snap(dylan.id)).users.find((u) => u.id === agent.id)!.skillIds!.includes(learned.id),
  );
  await store.deleteSkill(dylan.id, skill.id);
  assert.ok(
    !(await snap(dylan.id)).users.find((u) => u.id === agent.id)!.skillIds!.includes(skill.id),
  );
});

test('retrieval and caching: the right passage is found, and a repeated question is not paid for twice', async () => {
  let calls = 0;
  const seen: any[] = [];
  const runtime: AgentRuntime = {
    id: 'probe',
    label: 'Probe',
    async run(task) {
      if (task.kind === 'maintenance') return {};
      calls++;
      seen.push(task);
      return { reply: `answer ${calls}` };
    },
  };
  const { store, engine, dylan, project, general, agent } = await setup(runtime);
  const filler = Array.from(
    { length: 30 },
    (_, i) => `Paragraph ${i} about onboarding and queues.`,
  ).join('\n\n');
  await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'Long notes',
    body: `# Long notes\n\n${filler}\n\n## Refunds\n\nRefunds are issued within 14 days to the original card.\n\n${filler}`,
  });
  const pricing = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'sheet',
    title: 'Pricing',
    body: JSON.stringify({
      rows: [
        ['Plan', 'Price'],
        ['Team', '32'],
      ],
    }),
  });
  const ask = (text: string) =>
    store.postMessage(dylan.id, { conversationId: general.id, text, addressedTo: agent.id });
  await ask('how long do refunds take');
  await engine.idle();
  const first = seen.at(-1);
  assert.match(
    first.context.passages[0].text,
    /within 14 days/,
    'the buried passage is ranked first',
  );
  assert.equal(first.context.passages[0].title, 'Long notes');
  assert.ok(first.context.resources.every((r: any) => r.excerpt.length <= 140));
  // The same question again: answered from the cache, no second model call.
  await ask('how long do refunds take');
  await engine.idle();
  assert.equal(calls, 1);
  assert.equal(engine.answers.hits, 1);
  // Unchanged pages are not split again.
  assert.ok(engine.retriever.hits > 0);
  // When a page the answer could depend on changes, the cache no longer applies.
  await ask('what is the team price');
  await engine.idle();
  await store.setCell(dylan.id, pricing.id, 1, 1, '35');
  await ask('what is the team price');
  await engine.idle();
  assert.equal(calls, 3);
  assert.match(seen.at(-1).context.passages[0].text, /35/);
});

test('retrieval: a sheet found relevant reaches the agent whole, header row and all', async () => {
  const seen: any[] = [];
  const runtime: AgentRuntime = {
    id: 'probe',
    label: 'Probe',
    async run(task) {
      if (task.kind !== 'maintenance') seen.push(task);
      return task.kind === 'maintenance' ? {} : { reply: 'ok' };
    },
  };
  const { store, engine, dylan, project, general, agent } = await setup(runtime);
  const rows = [['Workstream', 'Item', 'Gate', 'Status']];
  for (let i = 1; i <= 20; i++)
    rows.push(['Product', `Readiness item number ${i}`, 'Early access', i % 3 ? 'Open' : 'Done']);
  await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'sheet',
    title: 'Launch tracker',
    body: JSON.stringify({ rows }),
  });
  await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: 'where do we stand on the early access gate?',
    addressedTo: agent.id,
  });
  await engine.idle();
  const sheets = seen.at(-1).context.passages.filter((p: any) => p.title === 'Launch tracker');
  assert.equal(sheets.length, 1, 'the sheet comes once, not as fragments');
  assert.match(sheets[0].text, /Workstream \| Item \| Gate \| Status/, 'with its header row');
  assert.match(sheets[0].text, /Readiness item number 1 \|/);
  assert.match(sheets[0].text, /Readiness item number 20 \|/, 'and its last row');
});

test('retrieval: a very large sheet is cut at a limit that says how many rows were left out', () => {
  const text = Array.from(
    { length: 2000 },
    (_, i) => `${i + 1} | row ${i + 1} of a long sheet`,
  ).join('\n');
  const [one, doc] = wholeSheets(
    [
      { title: 'Big', kind: 'sheet', text: 'row 900' },
      { title: 'Big', kind: 'sheet', text: 'row 901' },
      { title: 'Notes', kind: 'doc', text: 'kept as it was' },
    ],
    [{ id: 'b', title: 'Big', kind: 'sheet', text }],
  );
  assert.ok(one.text.length <= SHEET_WHOLE + 60);
  assert.match(one.text, /^Big\n1 \| row 1 /);
  assert.match(one.text, /\(\d+ more rows not shown\)$/);
  assert.equal(doc.text, 'kept as it was');
});

test('hosting: a health check, an access code, and pages served with safe headers', async () => {
  const app = await createApp({
    database: await testDatabase(),
    staticDir: fileURLToPath(new URL('./', import.meta.url)),
    runtime: scriptedRuntime,
    env: { ACCESS_CODE: 'open-sesame' },
  });
  opened.push(app);
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-workstation': '1', ...headers },
      body: JSON.stringify(body),
    });
  assert.deepEqual(
    await (await fetch(`${base}/healthz`)).json(),
    storeOnPostgres
      ? {
          ok: true,
          version: 0,
          persistent: true,
          storage: 'postgres',
          files: 'disk',
          backups: POSTGRES_BACKUPS,
        }
      : { ok: true, version: 0, persistent: false, storage: 'memory', files: 'memory' },
  );
  assert.deepEqual(await (await fetch(`${base}/api/config`)).json(), {
    accessCode: true,
    mode: 'open',
    googleClientId: null,
    emailSignIn: true,
  });
  assert.equal((await post('/api/join', { name: 'Dylan' })).status, 403);
  const joined = await post(
    '/api/join',
    { name: 'Dylan', code: 'open-sesame' },
    { 'x-forwarded-proto': 'https' },
  );
  assert.equal(joined.status, 200);
  assert.match(
    joined.headers.get('set-cookie')!,
    /HttpOnly; SameSite=Lax; Path=\/; Max-Age=\d+; Secure/,
  );
  // People are not listed to someone outside, and come back by name.
  assert.deepEqual(await (await fetch(`${base}/api/profiles`)).json(), []);
  assert.equal((await post('/api/join', { name: 'dylan', code: 'open-sesame' })).status, 200);
  assert.equal((await app.store.profiles()).length, 1);
  const file = await fetch(`${base}/server.test.ts`);
  assert.match(file.headers.get('cache-control')!, /immutable/);
});

test('agent activity: teammates see that an agent is working and where, never what was asked', async () => {
  const { runtime, started, release } = heldRuntime('done');
  const { store, engine, dylan, maya, sam, project, snap } = await setup(runtime);
  const page = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'Brief',
    body: 'x',
  });
  const secret = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'Private',
    body: 'y',
    visibility: 'private',
  });
  // Everyone's own agent is known by name and look to the people they work with.
  const prime = (await snap(maya.id)).users.find(
    (u) => u.role === 'personal' && u.ownerId === dylan.id,
  )!;
  assert.equal(prime.name, "Dylan's agent");
  assert.equal(prime.instructions, '');
  assert.ok(!(await snap(sam.id)).users.some((u) => u.id === prime.id));
  const mine = (await snap(dylan.id)).conversations.find((c) => c.kind === 'agent-private')!;
  await store.postMessage(dylan.id, {
    conversationId: mine.id,
    text: 'rewrite the secret part',
    context: { resourceIds: [page.id], spaceId: project.id },
  });
  await started();
  const seen = (await snap(maya.id)).activity.find((a) => a.agentId === prime.id)!;
  assert.deepEqual(
    { resourceId: seen.resourceId, conversationId: seen.conversationId, status: seen.status },
    { resourceId: page.id, conversationId: null, status: 'working' },
  );
  assert.ok(!JSON.stringify(await snap(maya.id)).includes('rewrite the secret part'));
  assert.equal(
    (await snap(dylan.id)).activity.find((a) => a.agentId === prime.id)!.conversationId,
    mine.id,
  );
  await release();
  await engine.idle();
  assert.equal((await snap(maya.id)).activity.length, 0);
  // Working on a page the teammate cannot open shows the work, not the page.
  await store.postMessage(dylan.id, {
    conversationId: mine.id,
    text: 'again',
    context: { resourceIds: [secret.id], spaceId: project.id },
  });
  await started();
  assert.equal((await snap(maya.id)).activity[0].resourceId, null);
  await release();
  await engine.idle();
  // A channel can sit on a canvas as a live window.
  const canvas = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'canvas',
    body: '',
  });
  const general = (await snap(dylan.id)).conversations.find((c) => c.kind === 'channel')!;
  const win = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'embed',
    parentId: canvas.id,
    body: JSON.stringify({ conversationId: general.id }),
  });
  assert.equal(win.title, '#general');
  await assert.rejects(() =>
    store.createResource(dylan.id, {
      spaceId: project.id,
      kind: 'embed',
      parentId: canvas.id,
      body: JSON.stringify({ conversationId: mine.id }),
    }),
  );
});

test('the bar can put a question to one of the space agents privately', async () => {
  const seen: any[] = [];
  const runtime: AgentRuntime = {
    id: 'probe',
    label: 'Probe',
    async run(task) {
      if (task.kind === 'maintenance') return {};
      seen.push(task);
      return { reply: `from ${task.agent.name}` };
    },
  };
  const { store, engine, dylan, maya, project, agent, snap } = await setup(runtime);
  const mine = (await snap(dylan.id)).conversations.find((c) => c.kind === 'agent-private')!;
  await store.postMessage(dylan.id, { conversationId: mine.id, text: 'earlier, private' });
  await engine.idle();
  await store.postMessage(dylan.id, {
    conversationId: mine.id,
    text: 'compare the vendors',
    context: { resourceIds: [], spaceId: project.id, handTo: agent.id },
  });
  await engine.idle();
  const thread = (await snap(dylan.id)).messages.filter((m) => m.conversationId === mine.id);
  assert.equal(thread.at(-1)!.authorId, agent.id);
  assert.equal(seen.length, 2, 'your own agent was not also called');
  assert.deepEqual(
    seen.at(-1).context.recent,
    [],
    'the space agent did not see the private conversation',
  );
  assert.ok(!(await snap(maya.id)).messages.some((m) => m.text === 'from Launch agent'));
  // Someone else's agent, or an agent of a space you are not in, cannot be reached this way.
  const other = await store.createProject(maya.id, 'Other');
  await store.postMessage(dylan.id, {
    conversationId: mine.id,
    text: 'hello',
    context: {
      resourceIds: [],
      spaceId: project.id,
      handTo: (await store.projectAgent(other.id))!.id,
    },
  });
  await engine.idle();
  assert.notEqual(
    (await snap(dylan.id)).messages.filter((m) => m.conversationId === mine.id).at(-1)!.authorId,
    (await store.projectAgent(other.id))!.id,
  );
});

test('a space agent asked from the bar says so when it fails, instead of going silent', async () => {
  const runtime: AgentRuntime = {
    id: 'broken',
    label: 'Broken',
    async run(task) {
      if (task.kind === 'maintenance') return {};
      throw new Error('the model could not be reached');
    },
  };
  const { store, engine, dylan, project, agent, snap } = await setup(runtime);
  const mine = (await snap(dylan.id)).conversations.find((c) => c.kind === 'agent-private')!;
  await store.postMessage(dylan.id, {
    conversationId: mine.id,
    text: 'anything',
    context: { resourceIds: [], spaceId: project.id, handTo: agent.id },
  });
  await engine.idle();
  const reply = (await snap(dylan.id)).messages.filter((m) => m.conversationId === mine.id).at(-1)!;
  assert.equal(reply.authorId, agent.id);
  assert.match(reply.text, /could not be reached/);
});

test('hosted by invitation: invite links, sign-in links, and nobody visible outside your spaces', async () => {
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
    env: { SIGN_IN: 'invite', ACCESS_CODE: 'first-in' },
  });
  opened.push(app);
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const client = () => {
    let jar = '';
    const call = async (path: string, body?: unknown) => {
      const res = await fetch(base + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json', 'x-workstation': '1', cookie: jar },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const set = res.headers.get('set-cookie');
      if (set) jar = set.split(';')[0];
      return { status: res.status, data: (await res.json().catch(() => ({}))) as any };
    };
    return call;
  };
  const dylan = client();
  assert.deepEqual((await dylan('/api/config')).data, {
    accessCode: true,
    mode: 'invite',
    googleClientId: null,
    emailSignIn: true,
  });
  assert.equal((await dylan('/api/join', { name: 'Dylan' })).status, 403, 'no invite, no code');
  assert.equal((await dylan('/api/join', { name: 'Dylan', code: 'first-in' })).status, 200);
  const space = (await dylan('/api/projects', { name: 'Launch' })).data;
  const invite = (await dylan('/api/invites', { spaceId: space.id })).data;
  assert.equal(
    (await dylan('/api/invites', { spaceId: space.id })).data.token,
    invite.token,
    'same link until replaced',
  );
  // Someone with the link sees where it leads, joins, and lands in the space.
  const maya = client();
  assert.deepEqual((await maya(`/api/invite/${invite.token}`)).data, {
    spaceName: 'Launch',
    invitedBy: 'Dylan',
  });
  assert.equal((await maya('/api/join', { name: 'Maya', invite: invite.token })).status, 200);
  const mayaView = (await maya('/api/snapshot')).data;
  assert.ok(mayaView.spaces.some((s: any) => s.id === space.id));
  assert.equal(mayaView.signIn, 'invite');
  // Someone in no shared space is invisible to them, and cannot be messaged or added by id.
  const sam = client();
  assert.equal((await sam('/api/join', { name: 'Sam', code: 'first-in' })).status, 200);
  const samId = (await sam('/api/snapshot')).data.me.id;
  assert.ok(!mayaView.users.some((u: any) => u.name === 'Sam'));
  assert.equal((await maya('/api/dms', { userId: samId })).status, 400);
  assert.equal((await maya(`/api/projects/${space.id}/members`, { userId: samId })).status, 400);
  assert.deepEqual((await sam('/api/profiles')).data, []);
  // A replaced link stops working.
  const fresh = (await dylan('/api/invites', { spaceId: space.id, fresh: true })).data;
  assert.notEqual(fresh.token, invite.token);
  assert.equal((await client()('/api/join', { name: 'Late', invite: invite.token })).status, 403);
  // Signing in on another device: once, then never again.
  const link = (await maya('/api/signin-links', {})).data;
  const phone = client();
  assert.equal((await phone('/api/join', { signin: link.token })).status, 200);
  assert.equal((await phone('/api/snapshot')).data.me.name, 'Maya');
  assert.equal((await client()('/api/join', { signin: link.token })).status, 403);
  // Signing out ends that session only.
  await phone('/api/logout', {});
  assert.equal((await phone('/api/snapshot')).status, 401);
  assert.equal((await maya('/api/snapshot')).status, 200);
  // An existing person accepts an invite from inside.
  const other = (await sam('/api/projects', { name: 'Other' })).data;
  const samInvite = (await sam('/api/invites', { spaceId: other.id })).data;
  assert.equal((await maya('/api/invites/accept', { token: samInvite.token })).status, 200);
  assert.ok((await maya('/api/snapshot')).data.users.some((u: any) => u.name === 'Sam'));
});

/** A signed-in client on a fresh server with these settings, for the shared-workspace cap. */
async function capServer(env: NodeJS.ProcessEnv) {
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
    env: { SIGN_IN: 'invite', ACCESS_CODE: 'first-in', ...env },
  });
  opened.push(app);
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const client = async (name: string) => {
    let jar = '';
    const call = async (path: string, body?: unknown, method?: string) => {
      const res = await fetch(base + path, {
        method: method ?? (body === undefined ? 'GET' : 'POST'),
        headers: { 'content-type': 'application/json', 'x-workstation': '1', cookie: jar },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const set = res.headers.get('set-cookie');
      if (set) jar = set.split(';')[0];
      return { status: res.status, data: (await res.json().catch(() => ({}))) as any };
    };
    assert.equal((await call('/api/join', { name, code: 'first-in' })).status, 200);
    return call;
  };
  return { app, client };
}

test('shared-workspace cap: each person owns at most WORKSPACES_PER_PERSON workspaces, and can still join others', async () => {
  const { app, client } = await capServer({ WORKSPACES_PER_PERSON: '2' });
  const dylan = await client('Dylan');
  const first = (await dylan('/api/projects', { name: 'One' })).data;
  assert.equal((await dylan('/api/snapshot')).data.mayStartWorkspace, true);
  assert.equal((await dylan('/api/projects', { name: 'Two' })).status, 200);
  // At the cap: the app is told why, and starting a third is refused with the same words.
  const atCap = (await dylan('/api/snapshot')).data;
  assert.equal(atCap.mayStartWorkspace, false);
  assert.match(atCap.startWorkspaceNote, /2 workspaces on this server/);
  const third = await dylan('/api/projects', { name: 'Three' });
  assert.equal(third.status, 403);
  assert.equal(third.data.error, atCap.startWorkspaceNote);
  // Joining someone else's workspace is never capped, and adds nothing to your count.
  const sam = await client('Sam');
  const samSpace = (await sam('/api/projects', { name: 'Sam space' })).data;
  const invite = (await sam('/api/invites', { spaceId: samSpace.id })).data;
  assert.equal((await dylan('/api/invites/accept', { token: invite.token })).status, 200);
  const joined = (await dylan('/api/snapshot')).data;
  assert.ok(joined.spaces.some((s: any) => s.id === samSpace.id));
  assert.equal(joined.mayStartWorkspace, false);
  // Deleting one of yours frees a place.
  assert.equal(
    (await dylan(`/api/projects/${first.id}`, { confirm: 'One' }, 'DELETE')).status,
    200,
  );
  const freed = (await dylan('/api/snapshot')).data;
  assert.equal(freed.mayStartWorkspace, true);
  assert.equal(freed.startWorkspaceNote, undefined);
  // Two quick starts for the last place: only one gets through.
  const both = await Promise.all([
    dylan('/api/projects', { name: 'Quick A' }),
    dylan('/api/projects', { name: 'Quick B' }),
  ]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 403]);
  assert.equal(await app.store.workspacesOwnedBy(freed.me.id), 2);
});

test('shared-workspace cap: unset, zero or not a whole number means no cap', async () => {
  for (const value of [undefined, '', '0', 'three', '1.5', '-1']) {
    const { client } = await capServer({ WORKSPACES_PER_PERSON: value });
    const dylan = await client('Dylan');
    for (const name of ['A', 'B', 'C'])
      assert.equal((await dylan('/api/projects', { name })).status, 200, `${value}: ${name}`);
    assert.equal((await dylan('/api/snapshot')).data.mayStartWorkspace, true);
  }
  // One is singular in the note.
  const { client } = await capServer({ WORKSPACES_PER_PERSON: '1' });
  const pat = await client('Pat');
  assert.equal((await pat('/api/projects', { name: 'Only' })).status, 200);
  assert.match((await pat('/api/snapshot')).data.startWorkspaceNote, /one workspace on this/);
});

test('agent guardrails: daily allowances per person and per space, and a per-minute rate', async () => {
  const model: AgentRuntime = {
    id: 'fake-model',
    label: 'Fake model',
    run: async () => ({ reply: 'Model answer', tokens: 100 }),
  };
  const ask = async (
    s: Awaited<ReturnType<typeof setup>>,
    who: string,
    conversationId: string,
    text: string,
    addressedTo?: string,
  ) => {
    await s.store.postMessage(who, {
      conversationId,
      text,
      ...(addressedTo ? { addressedTo } : {}),
    });
    await s.engine.idle();
    return (await s.snap(who)).messages.filter((m) => m.conversationId === conversationId).at(-1)!;
  };
  const privateChat = async (s: Awaited<ReturnType<typeof setup>>, who: string) =>
    (await s.snap(who)).conversations.find((c) => c.kind === 'agent-private')!.id;

  // One person's allowance: after it is used, the agent says so and nothing answers in its place.
  const a = await setup(model, {
    AGENT_PERSON_DAILY_TOKENS: '150',
    AGENT_SPACE_DAILY_TOKENS: '10000',
  });
  const mine = await privateChat(a, a.dylan.id);
  assert.equal((await ask(a, a.dylan.id, mine, 'first question')).runtime, 'fake-model');
  assert.equal((await ask(a, a.dylan.id, mine, 'second question')).runtime, 'fake-model');
  const over = await ask(a, a.dylan.id, mine, 'third question');
  assert.match(over.text, /^I couldn't finish that: .*used today's agent allowance/);
  // Someone else is unaffected.
  assert.equal(
    (await ask(a, a.maya.id, await privateChat(a, a.maya.id), 'hello')).runtime,
    'fake-model',
  );

  // A space's allowance is shared by everyone in it, including the agent's own background upkeep.
  const b = await setup(model, {
    AGENT_PERSON_DAILY_TOKENS: '10000',
    AGENT_SPACE_DAILY_TOKENS: '150',
  });
  const to = b.agent.id;
  assert.equal(
    (await ask(b, b.dylan.id, b.general.id, 'what is the plan', to)).runtime,
    'fake-model',
  );
  assert.ok(
    (await b.store.agentUsageToday('space', b.project.id)) >= 150,
    'answer plus upkeep counted',
  );
  assert.equal(await b.store.agentUsageToday('person', b.maya.id), 0, 'Maya has spent nothing');
  const spaceOver = await ask(b, b.maya.id, b.general.id, 'anything else', to);
  assert.match(
    spaceOver.text,
    /^I couldn't finish that: .*Launch has used today's agent allowance/,
  );

  // Asking too fast gets no answer either.
  const c = await setup(model, { AGENT_REQUESTS_PER_MINUTE: '2' });
  const fast = await privateChat(c, c.dylan.id);
  await ask(c, c.dylan.id, fast, 'one');
  await ask(c, c.dylan.id, fast, 'two');
  const tooFast = await ask(c, c.dylan.id, fast, 'three');
  assert.match(tooFast.text, /asked agents 2 times in the last minute/);
});

test("meaning search: finds a page by what it means, embeds each page once until it changes, and never shows another person's private page", async () => {
  // Stand-in embedder: words map to a few concepts, so "price" and "cost" land together.
  const concepts: Record<string, number> = {
    price: 0,
    cost: 0,
    pricing: 0,
    vehicle: 1,
    van: 1,
    truck: 1,
    driver: 2,
    drivers: 2,
    hiring: 2,
  };
  const embedded: string[] = [];
  const embedder = {
    id: 'fake-embed',
    async embed(texts: string[]) {
      embedded.push(...texts);
      return texts.map((t) => {
        // As long as real search vectors (512 numbers), which Postgres insists on.
        const v = new Float32Array(512);
        for (const w of t.toLowerCase().split(/[^a-z]+/)) v[concepts[w] ?? 3] += 1;
        const n = Math.hypot(...v) || 1;
        return v.map((x) => x / n);
      });
    },
  };
  const seen: AgentTask[] = [];
  const model: AgentRuntime = {
    id: 'fake-model',
    label: 'Fake model',
    run: async (task) => {
      if (task.kind !== 'maintenance') seen.push(task);
      return { reply: 'ok', tokens: 1 };
    },
  };
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: model,
    embedder,
    env: {},
  });
  opened.push(app);
  const { store, engine } = app;
  const dylan = await store.createHuman('Dylan');
  const maya = await store.createHuman('Maya');
  const project = await store.createProject(dylan.id, 'Launch');
  await store.addMember(dylan.id, project.id, maya.id);
  const budget = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'Budget',
    body: 'The van rental cost is $400 per day.',
    visibility: 'space',
  });
  await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'Team',
    body: 'We still need two drivers.',
    visibility: 'space',
  });
  await store.createResource(maya.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'Maya private',
    body: 'Vehicle price notes, only for Maya.',
    visibility: 'private',
  });
  const mine = (
    await store.snapshot(dylan.id, [], { id: 'fake-model', label: 'Fake model' })
  ).conversations.find((c) => c.kind === 'agent-private')!;
  const ask = async (text: string) => {
    await store.postMessage(dylan.id, { conversationId: mine.id, text });
    await engine.idle();
    return seen.at(-1)!.context.passages.map((p) => p.title);
  };
  // The first question embeds the pages. (This used to read the background upkeep's task, which
  // has no passages, and so passed whatever the search found.)
  await ask('what is the price of the vehicle');
  const once = embedded.length;
  assert.ok(once > 0);
  // Asked again in other words: found by meaning, and nothing re-embedded but the question.
  const found = await ask('how much does the vehicle price come to');
  assert.equal(found[0], 'Budget');
  assert.ok(!found.includes('Maya private'), "never another person's private page");
  assert.equal(embedded.length, once + 1, 'only the question was embedded');
  // Changing the page embeds it again.
  await store.updateResource(dylan.id, budget.id, {
    body: 'The truck rental cost is $450 per day.',
  });
  await ask('vehicle price today');
  await engine.idle();
  assert.ok(embedded.some((t) => t.includes('$450')));
});

test('answer checks: a fixable mistake gets one retry with the problem spelled out, and what is still wrong is left out and said', async () => {
  const tasks: AgentTask[] = [];
  let script: ((task: AgentTask) => AgentResult)[] = [];
  const model: AgentRuntime = {
    id: 'fake-model',
    label: 'Fake model',
    run: async (task) => {
      // Background orientation upkeep also calls the model; it is not what is being tested here.
      if (task.kind === 'maintenance') return {};
      tasks.push(task);
      return { ...script.shift()!(task), tokens: 10 };
    },
  };
  const { store, engine, dylan, project, agent, snap } = await setup(model);
  const page = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'Shortlist',
    body: '# Shortlist\n\nPaperie costs $58 for 50 boxes.',
  });
  const feed = await store.openDiscussion(dylan.id, page.id);
  const ask = async (text: string) => {
    const m = await store.postMessage(dylan.id, {
      conversationId: feed.id,
      text,
      addressedTo: agent.id,
      anchor: { resourceId: page.id, quote: 'Paperie costs $58 for 50 boxes.' },
    });
    await engine.idle();
    return (await snap(dylan.id)).messages.find((x) => x.replyTo === m.id)!;
  };

  // An edit quoting text that isn't on the page: retried with the reason, then right.
  script = [
    () => ({
      reply: 'Suggested.',
      proposal: { kind: 'edit-doc', title: 'Paperie costs $85 for 50 boxes.', body: 'x' },
    }),
    () => ({
      reply: 'Suggested.',
      proposal: {
        kind: 'edit-doc',
        title: 'Paperie costs $58 for 50 boxes.',
        body: 'Paperie costs $61 for 50 boxes.',
      },
    }),
  ];
  const fixed = await ask('make it $61');
  assert.equal(tasks.length, 2);
  assert.match(tasks[1].feedback!, /does not appear on "Shortlist" exactly/);
  assert.ok(fixed.approvalId, 'the corrected edit is proposed');
  assert.equal(engine.retries, 1);

  // Still wrong after the retry: no edit is proposed, the reply says so, and invented sources go.
  tasks.length = 0;
  script = [
    () => ({
      reply: 'Done.',
      sources: ['Shortlist', 'Made-up page'],
      proposal: { kind: 'edit-doc', title: 'nope', body: 'x' },
    }),
    () => ({
      reply: 'Done.',
      sources: ['Made-up page'],
      proposal: { kind: 'edit-doc', title: 'still nope', body: 'x' },
    }),
  ];
  const failed = await ask('make it $70');
  assert.equal(tasks.length, 2, 'only one retry');
  assert.match(tasks[1].feedback!, /"Made-up page"/);
  assert.equal(failed.approvalId ?? null, null);
  assert.match(failed.text, /couldn't match the text to change on "Shortlist"/);
  assert.deepEqual(failed.sourceIds, []);

  // A handoff to someone who doesn't exist is not claimed as done.
  script = [
    () => ({ reply: 'Handing this to Nobody.', handoff: { to: 'Nobody', request: 'x' } }),
    () => ({ reply: 'Handing this to Nobody.', handoff: { to: 'Nobody', request: 'x' } }),
  ];
  const handoff = await ask('who should do this?');
  assert.match(handoff.text, /couldn't hand this to "Nobody"/);

  // An unreadable answer is retried; a good answer needs no retry.
  script = [() => ({ reply: '', malformed: true }), () => ({ reply: 'Here it is.' })];
  assert.equal((await ask('summarise')).text, 'Here it is.');
  const before = engine.retries;
  script = [() => ({ reply: 'Fine first time.', sources: ['Shortlist'] })];
  assert.equal((await ask('anything else')).text, 'Fine first time.');
  assert.equal(engine.retries, before);
});

test('openai runtime asks for the strict answer schema, and falls back to plain JSON if the model refuses it', async () => {
  const formats: any[] = [];
  const fakeFetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    formats.push(body.response_format);
    if (body.response_format.type === 'json_schema')
      return new Response(
        JSON.stringify({
          error: {
            message:
              "Invalid parameter: 'response_format' of type 'json_schema' is not supported with this model.",
          },
        }),
        { status: 400 },
      );
    return new Response(
      JSON.stringify({
        usage: { total_tokens: 5 },
        choices: [{ message: { content: '{"reply":"ok"}' } }],
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
  const runtime = createOpenAIRuntime({
    apiKey: PLACEHOLDER_KEY,
    dailyTokenLimit: 1000,
    usageToday: () => 0,
    addUsage: () => {},
    fetch: fakeFetch,
  });
  const task = {
    kind: 'ask',
    request: 'hi',
    agent: { name: 'A', role: 'project' },
    spaceName: 'S',
    context: {
      resources: [],
      members: [],
      colleagues: [],
      orientation: null,
      plan: [],
      passages: [],
      recent: [],
    },
  } as unknown as AgentTask;
  assert.equal((await runtime.run(task)).reply, 'ok');
  assert.equal(formats[0].type, 'json_schema');
  assert.equal(formats[0].json_schema.strict, true);
  assert.equal(formats[1].type, 'json_object');
  await runtime.run(task);
  assert.equal(formats[2].type, 'json_object', 'remembered for later requests');
  // Prose instead of JSON is flagged so the engine can retry, and kept as the reply.
  const prose = createOpenAIRuntime({
    apiKey: PLACEHOLDER_KEY,
    dailyTokenLimit: 1000,
    usageToday: () => 0,
    addUsage: () => {},
    fetch: (async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: 'Just text.' } }] }), {
        status: 200,
      })) as unknown as typeof fetch,
  });
  const r = await prose.run(task);
  assert.equal(r.malformed, true);
  assert.equal(r.reply, 'Just text.');
});

test('routines: the schedule maths across timezones and day types', () => {
  // Chicago in winter: getTimezoneOffset() is 360. 9:00 there is 15:00 UTC.
  const at = (iso: string) => new Date(iso);
  const daily = { cadence: 'daily' as const, weekday: null, time: '09:00', tzOffset: 360 };
  assert.equal(
    lastOccurrence(daily, at('2026-11-24T15:00:00Z'))!.toISOString(),
    '2026-11-24T15:00:00.000Z',
  );
  assert.equal(
    lastOccurrence(daily, at('2026-11-24T14:59:00Z'))!.toISOString(),
    '2026-11-23T15:00:00.000Z',
  );
  // Weekdays skip the weekend: on Monday morning before 9, the last one was Friday.
  const weekdays = { ...daily, cadence: 'weekdays' as const };
  assert.equal(
    lastOccurrence(weekdays, at('2026-11-23T14:00:00Z'))!.toISOString(),
    '2026-11-20T15:00:00.000Z',
  );
  // Weekly on Wednesday (3).
  const weekly = { ...daily, cadence: 'weekly' as const, weekday: 3 };
  assert.equal(
    lastOccurrence(weekly, at('2026-11-24T20:00:00Z'))!.toISOString(),
    '2026-11-18T15:00:00.000Z',
  );
  // East of UTC: Berlin, offset -60. 08:30 there is 07:30 UTC.
  const berlin = { cadence: 'daily' as const, weekday: null, time: '08:30', tzOffset: -60 };
  assert.equal(
    lastOccurrence(berlin, at('2026-11-24T07:30:00Z'))!.toISOString(),
    '2026-11-24T07:30:00.000Z',
  );
});

test('routines: who can set them up, where they answer, and each runs once when due', async () => {
  const asked: AgentTask[] = [];
  const model: AgentRuntime = {
    id: 'fake-model',
    label: 'Fake model',
    run: async (task) => {
      if (task.kind !== 'maintenance') asked.push(task);
      return { reply: `Done: ${task.request}`, tokens: 1 };
    },
  };
  const { store, engine, dylan, maya, sam, project, general, agent, snap } = await setup(model);
  const mine = (await snap(dylan.id)).users.find(
    (u) => u.role === 'personal' && u.ownerId === dylan.id,
  )!;
  const myChat = (await snap(dylan.id)).conversations.find((c) => c.kind === 'agent-private')!;
  const base = { cadence: 'daily', time: '09:00', tzOffset: 0 };
  // Your own agent: only you, and it answers in your conversation with it.
  await assert.rejects(
    async () => store.createRoutine(maya.id, { ...base, agentId: mine.id, instruction: 'x' }),
    /Not available/,
  );
  const personal = await store.createRoutine(dylan.id, {
    ...base,
    agentId: mine.id,
    instruction: 'Summarise my week',
  });
  assert.equal(personal.conversationId, myChat.id);
  // A workspace agent: members only, posting in a channel of that workspace (#general by default).
  await assert.rejects(
    async () => store.createRoutine(sam.id, { ...base, agentId: agent.id, instruction: 'x' }),
    /Not available/,
  );
  const shared = await store.createRoutine(maya.id, {
    ...base,
    agentId: agent.id,
    instruction: 'Post what changed',
  });
  assert.equal(shared.conversationId, general.id);
  await assert.rejects(
    async () =>
      store.createRoutine(dylan.id, {
        ...base,
        agentId: agent.id,
        instruction: 'x',
        time: '25:00',
      }),
    /time/,
  );
  // Others see only the routines in conversations they can read.
  assert.equal((await snap(maya.id)).routines.length, 1);
  assert.equal((await snap(dylan.id)).routines.length, 2);
  // Set up after today's 9:00, so nothing runs until tomorrow's.
  const created = Date.parse(shared.createdAt);
  const tomorrow9 = new Date(
    Date.UTC(
      new Date(created).getUTCFullYear(),
      new Date(created).getUTCMonth(),
      new Date(created).getUTCDate() + 1,
      9,
      0,
    ),
  );
  // Set up just now: tomorrow at 9:00 is due for both, once.
  asked.length = 0;
  await engine.runDueRoutines(tomorrow9);
  await engine.idle();
  assert.deepEqual(asked.map((t) => t.request).sort(), ['Post what changed', 'Summarise my week']);
  assert.ok(
    (await snap(maya.id)).messages.some(
      (m) => m.conversationId === general.id && m.text === 'Done: Post what changed',
    ),
  );
  // Not again until the next day, even when two checks (or two servers) look at once.
  const later = new Date(tomorrow9.getTime() + 60_000);
  await Promise.all([engine.runDueRoutines(later), engine.runDueRoutines(later)]);
  await engine.idle();
  assert.equal(asked.length, 2);
  // The day after, two checks at the same moment still run each routine once.
  const routineJobs = async () =>
    Number(
      (await store.sql.get(
        `select count(*) as n from jobs where request in (?, ?)`,
        'Post what changed',
        'Summarise my week',
      ))!.n,
    );
  assert.equal(await routineJobs(), 2);
  const dayAfter = new Date(tomorrow9.getTime() + 24 * 3_600_000);
  await Promise.all([engine.runDueRoutines(dayAfter), engine.runDueRoutines(dayAfter)]);
  await engine.idle();
  assert.equal(await routineJobs(), 4);
  // Deleting stops it.
  await store.deleteRoutine(maya.id, shared.id);
  assert.equal((await snap(dylan.id)).routines.length, 1);
  void project;
});

test('google sign-in: anyone with a verified Google account can sign up, the same account comes back as the same person, and starting workspaces can be limited', async () => {
  // Stand-in for Google: the credential names the account.
  const accounts: Record<string, GoogleAccount> = {
    'dylan-cred': { subject: 'g-1', name: 'Dylan', email: 'd@example.com', verified: true },
    'pat-cred': { subject: 'g-5', name: 'Pat', email: 'pat@team.example', verified: true },
    'lee-cred': { subject: 'g-6', name: 'Lee', email: 'lee@elsewhere.example', verified: true },
    'maya-cred': { subject: 'g-2', name: 'Maya', email: 'm@example.com', verified: true },
    'other-dylan': { subject: 'g-3', name: 'Dylan', email: 'x@example.com', verified: true },
    unverified: { subject: 'g-4', name: 'Nope', email: 'n@example.com', verified: false },
  };
  const audiences: string[] = [];
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
    env: {
      SIGN_IN: 'invite',
      GOOGLE_CLIENT_ID: 'client-123',
      WORKSPACE_CREATORS: 'd@example.com, @team.example',
    },
    verifyGoogle: async (credential, clientId) => {
      audiences.push(clientId);
      const account = accounts[credential];
      if (!account) throw new Error('bad token');
      return account;
    },
  });
  opened.push(app);
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const client = () => {
    let jar = '';
    return async (path: string, body?: unknown) => {
      const res = await fetch(base + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json', 'x-workstation': '1', cookie: jar },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const set = res.headers.get('set-cookie');
      if (set) jar = set.split(';')[0];
      return { status: res.status, data: (await res.json().catch(() => ({}))) as any };
    };
  };
  const dylan = client();
  assert.equal((await dylan('/api/config')).data.googleClientId, 'client-123');
  assert.equal(
    (await dylan('/api/join', { name: 'Dylan', code: 'first-in' })).status,
    403,
    'Google only',
  );
  assert.equal((await dylan('/api/auth/google', { credential: 'forged' })).status, 403);
  assert.equal((await dylan('/api/auth/google', { credential: 'unverified' })).status, 403);
  assert.equal(
    (await dylan('/api/auth/google', { credential: 'dylan-cred' })).status,
    200,
    'a new person signs up with Google alone',
  );
  assert.equal((await dylan('/api/snapshot')).data.mayStartWorkspace, true);
  assert.ok(
    audiences.every((a) => a === 'client-123'),
    "checked against this server's client id",
  );
  const me = (await dylan('/api/snapshot')).data.me;
  assert.equal(me.name, 'Dylan');
  // The same Google account on another device is the same person, without any code.
  const laptop = client();
  assert.equal((await laptop('/api/auth/google', { credential: 'dylan-cred' })).status, 200);
  assert.equal((await laptop('/api/snapshot')).data.me.id, me.id);
  // Someone invited joins with Google and lands in the space.
  const space = (await dylan('/api/projects', { name: 'Launch' })).data;
  const invite = (await dylan('/api/invites', { spaceId: space.id })).data;
  const maya = client();
  assert.equal(
    (await maya('/api/auth/google', { credential: 'maya-cred', invite: invite.token })).status,
    200,
  );
  assert.ok((await maya('/api/snapshot')).data.spaces.some((x: any) => x.id === space.id));
  // A second Google account with the same name gets its own person, not Dylan's.
  const twin = client();
  assert.equal(
    (await twin('/api/auth/google', { credential: 'other-dylan', invite: invite.token })).status,
    200,
  );
  const twinMe = (await twin('/api/snapshot')).data.me;
  assert.notEqual(twinMe.id, me.id);
  assert.equal(twinMe.name, 'Dylan 2');
  // Only listed emails and domains may start workspaces; anyone may still join by invite.
  const pat = client();
  await pat('/api/auth/google', { credential: 'pat-cred' });
  assert.equal((await pat('/api/projects', { name: 'Pat space' })).status, 200, 'listed domain');
  const lee = client();
  assert.equal((await lee('/api/auth/google', { credential: 'lee-cred' })).status, 200);
  assert.equal((await lee('/api/snapshot')).data.mayStartWorkspace, false);
  assert.equal((await lee('/api/projects', { name: 'Nope' })).status, 403);
  assert.equal((await lee('/api/invites/accept', { token: invite.token })).status, 200);
  assert.ok((await lee('/api/snapshot')).data.spaces.some((x: any) => x.id === space.id));
  // Device links still sign you in.
  const link = (await maya('/api/signin-links', {})).data;
  const phone = client();
  assert.equal((await phone('/api/join', { signin: link.token })).status, 200);
  assert.equal((await phone('/api/snapshot')).data.me.name, 'Maya');
});

test('sharing from your agent: it says whose agent said it, keeps only sources others can open, and can be taken back', async () => {
  const { store, dylan, maya, sam, project, general, snap } = await setup();
  const mine = (await snap(dylan.id)).conversations.find((c) => c.kind === 'agent-private')!;
  const myAgent = (await snap(dylan.id)).users.find(
    (u) => u.role === 'personal' && u.ownerId === dylan.id,
  )!;
  const brief = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'Brief',
    body: 'Boxes cost $58.',
  });
  const notes = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'My notes',
    body: 'private',
    visibility: 'private',
  });
  const answer = await store.postMessage(
    myAgent.id,
    { conversationId: mine.id, text: 'Boxes went up to $61.' },
    { sourceIds: [brief.id, notes.id] },
  );
  const shared = await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: 'Boxes went up to $61.',
    sharedFrom: answer.id,
  });
  assert.deepEqual(shared.sharedFrom, { agentId: myAgent.id, ownerId: dylan.id });
  assert.deepEqual(shared.sourceIds, [brief.id], 'a page only Dylan can open is left out');
  const seen = (await snap(maya.id)).messages.find((m) => m.id === shared.id)!;
  assert.equal(seen.sharedFrom?.agentId, myAgent.id);
  // Only your own private conversation can be shared from, and only by you.
  await assert.rejects(() =>
    store.postMessage(maya.id, { conversationId: general.id, text: 'x', sharedFrom: answer.id }),
  );
  const dm = await store.openDm(dylan.id, sam.id);
  await assert.rejects(() =>
    store.postMessage(dylan.id, { conversationId: general.id, text: 'x', sharedFrom: shared.id }),
  );
  assert.ok(dm);
  // Taken back: gone for everyone. Nobody else can take it back.
  await assert.rejects(() => store.deleteMessage(maya.id, shared.id));
  const reply = await store.postMessage(maya.id, {
    conversationId: general.id,
    text: 'Noted',
    replyTo: shared.id,
  });
  await store.toggleReaction(dylan.id, reply.id, '👍');
  await store.deleteMessage(dylan.id, shared.id);
  assert.ok(!(await snap(maya.id)).messages.some((m) => m.id === shared.id || m.id === reply.id));
  assert.equal(
    (await store.sql.get('select count(*) n from reactions where message_id = ?', reply.id))!.n,
    0,
    'reactions on its replies go with them',
  );
});

test('stopping your agent mid-answer: nothing is said or changed, and only people who can see it may stop it', async () => {
  const { runtime, started, release } = heldRuntime('too late');
  const { store, engine, dylan, maya, snap } = await setup(runtime);
  const mine = (await snap(dylan.id)).conversations.find((c) => c.kind === 'agent-private')!;
  await store.postMessage(dylan.id, { conversationId: mine.id, text: 'take your time' });
  await started();
  const job = (await snap(dylan.id)).jobs.find(
    (j) => j.conversationId === mine.id && j.status === 'running',
  )!;
  assert.ok(job);
  await assert.rejects(() => store.stopJob(maya.id, job.id), 'not Maya’s to stop');
  await store.stopJob(dylan.id, job.id);
  await release();
  await engine.idle();
  assert.ok(!(await snap(dylan.id)).messages.some((m) => m.text === 'too late'));
  assert.match((await store.job(job.id))!.error ?? '', /^Stopped by Dylan/);
});

test('a message marked decided reaches the agent as settled', async () => {
  const seen: any[] = [];
  const runtime: AgentRuntime = {
    id: 'probe',
    label: 'Probe',
    async run(task) {
      if (task.kind === 'maintenance') return {};
      seen.push(task);
      return { reply: 'noted' };
    },
  };
  const { store, engine, dylan, general, agent } = await setup(runtime);
  const price = await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: 'Team is $32.',
  });
  await store.resolveMessage(dylan.id, price.id, true);
  await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: 'what did we decide?',
    addressedTo: agent.id,
  });
  await engine.idle();
  assert.ok(seen.at(-1).context.recent.some((m: any) => m.text === '[decided] Team is $32.'));
});

test('pinned pages: every agent in the space reads them in full, and unpinning takes them out', async () => {
  const seen: any[] = [];
  const runtime: AgentRuntime = {
    id: 'probe',
    label: 'Probe',
    async run(task) {
      if (task.kind !== 'maintenance') seen.push(task);
      return task.kind === 'maintenance' ? {} : { reply: 'ok' };
    },
  };
  const { store, engine, dylan, general, agent, project } = await setup(runtime);
  const rules = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'Brand rules',
    body: 'Always write "Sandbox" with a capital S.',
  });
  assert.equal((await store.updateResource(dylan.id, rules.id, { pinned: true })).pinned, true);
  await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: 'hi',
    addressedTo: agent.id,
  });
  await engine.idle();
  assert.deepEqual(
    seen.at(-1).context.pinned.map((p: any) => p.body),
    ['Always write "Sandbox" with a capital S.'],
  );
  await store.updateResource(dylan.id, rules.id, { pinned: false });
  await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: 'again',
    addressedTo: agent.id,
  });
  await engine.idle();
  assert.deepEqual(seen.at(-1).context.pinned, []);
});

test('sheet ranges: the agent gets the chosen cells as a table with column names, read fresh', async () => {
  const seen: any[] = [];
  const runtime: AgentRuntime = {
    id: 'probe',
    label: 'Probe',
    async run(task) {
      if (task.kind !== 'maintenance') seen.push(task);
      return {};
    },
  };
  const { store, engine, dylan, general, agent, project } = await setup(runtime);
  const sheet = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'sheet',
    title: 'Sales',
    body: JSON.stringify({
      rows: [['Q1 sales'], ['Region', 'Amount'], ['North', '1200'], ['South', '=B3/2']],
    }),
  });
  const range = { top: 1, left: 0, bottom: 3, right: 1 };
  const message = await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: 'pivot this by region',
    addressedTo: agent.id,
    anchor: { resourceId: sheet.id, quote: 'A2:B4: stale', range },
  });
  assert.deepEqual(message.anchor?.range, range);
  await engine.idle();
  const anchor = seen.at(-1).anchor;
  assert.equal(anchor.range, 'A2:B4');
  assert.equal(anchor.header, 2);
  assert.deepEqual(anchor.columns, [
    { letter: 'A', name: 'Region' },
    { letter: 'B', name: 'Amount' },
  ]);
  assert.equal(
    anchor.cells,
    'row | Region (A) | Amount (B)\n3 | North | 1200\n4 | South | 600 (=B3/2)',
  );
});

test('sheet ops: an agent asks for a pivot of the chosen cells; code writes it; a bad one is sent back once', async () => {
  const seen: any[] = [];
  const runtime: AgentRuntime = {
    id: 'probe',
    label: 'Probe',
    async run(task) {
      if (task.kind === 'maintenance') return {};
      seen.push(task);
      // First try names a column that is not there; the retry fixes it.
      const of = task.feedback ? 'Amount' : 'Revenue';
      return {
        reply: 'A pivot of amount by region.',
        proposal: {
          kind: 'sheet-ops',
          title: 'Sales',
          body: JSON.stringify({ op: 'pivot', rows: ['Region'], values: [{ fn: 'sum', of }] }),
        },
      };
    },
  };
  const { store, engine, dylan, general, agent, project, snap } = await setup(runtime);
  const rows = [
    ['Region', 'Amount'],
    ['North', '100'],
    ['South', '50'],
    ['North', '25'],
  ];
  const sheet = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'sheet',
    title: 'Sales',
    body: JSON.stringify({ rows }),
  });
  await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: 'pivot this by region',
    addressedTo: agent.id,
    anchor: {
      resourceId: sheet.id,
      quote: 'A1:B4',
      range: { top: 0, left: 0, bottom: 3, right: 1 },
    },
  });
  await engine.idle();
  assert.match(seen[1].feedback, /no column "Revenue"/);
  const approval = (await snap(dylan.id)).approvals.find((a) => a.proposal.kind === 'sheet-ops')!;
  assert.equal(approval.proposal.resourceId, sheet.id);
  assert.equal(
    JSON.parse(approval.proposal.body).range,
    'A1:B4',
    'the chosen cells are stored by name',
  );
  assert.equal(
    readSheet((await store.resource(sheet.id))!.body).rows[0][3] ?? '',
    '',
    'nothing written yet',
  );

  await store.decideApproval(dylan.id, approval.id, 'approved');
  const made = readSheet((await store.resource(sheet.id))!.body).rows;
  assert.deepEqual(
    [0, 1, 2, 3].map((r) => [made[r][3], evaluate(made, r, 4)]),
    [
      ['Region', 'Sum of Amount'],
      ['North', '125'],
      ['South', '50'],
      ['Total', '175'],
    ],
  );
  await store.undoApproval(dylan.id, approval.id);
  const undone = readSheet((await store.resource(sheet.id))!.body).rows;
  assert.deepEqual(
    undone.map((r) => r.slice(0, 2)),
    rows,
  );
  assert.ok(
    undone.every((r) => r.slice(2).every((c) => c === '')),
    'the pivot is gone',
  );
});

test('sheet ops: a suggested filter is set for everyone when kept, and undo clears it', async () => {
  const runtime: AgentRuntime = {
    id: 'probe',
    label: 'Probe',
    async run(task) {
      if (task.kind === 'maintenance') return {};
      return {
        reply: 'Showing North only.',
        proposal: {
          kind: 'sheet-ops',
          title: 'Sales',
          body: JSON.stringify({ op: 'filter', range: 'A1:B4', column: 'Region', test: 'North' }),
        },
      };
    },
  };
  const { store, engine, dylan, general, agent, project, snap } = await setup(runtime);
  const sheet = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'sheet',
    title: 'Sales',
    body: JSON.stringify({
      rows: [
        ['Region', 'Amount'],
        ['North', '1'],
        ['South', '2'],
        ['North', '3'],
      ],
    }),
  });
  await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: 'north only',
    addressedTo: agent.id,
  });
  await engine.idle();
  const approval = (await snap(dylan.id)).approvals.find((a) => a.proposal.kind === 'sheet-ops')!;
  await store.decideApproval(dylan.id, approval.id, 'approved');
  assert.deepEqual(readSheet((await store.resource(sheet.id))!.body).filter, {
    range: { top: 1, left: 0, bottom: 3, right: 1 },
    col: 0,
    test: 'North',
  });
  await store.undoApproval(dylan.id, approval.id);
  assert.equal(readSheet((await store.resource(sheet.id))!.body).filter, null);
});

test('sheet changes: an agent proposes cells by sheet title, a person applies them, and bad ones are dropped', async () => {
  const runtime: AgentRuntime = {
    id: 'probe',
    label: 'Probe',
    async run(task) {
      if (task.kind === 'maintenance') return {};
      return {
        reply: 'Travel down to 2,800.',
        proposal: { kind: 'edit-cells', title: 'Q1 Budget', body: 'B3 = 2800\nA5 = Note' },
      };
    },
  };
  const { store, engine, dylan, general, agent, project, snap } = await setup(runtime);
  const sheet = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'sheet',
    title: 'Q1 Budget',
    body: JSON.stringify({
      rows: [
        ['Item', 'Cost'],
        ['Software', '1200'],
        ['Travel', '3400'],
      ],
    }),
  });
  await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: 'cut travel to 2800',
    addressedTo: agent.id,
  });
  await engine.idle();
  const approval = (await snap(dylan.id)).approvals.find((a) => a.proposal.kind === 'edit-cells')!;
  assert.equal(approval.proposal.resourceId, sheet.id);
  await store.decideApproval(dylan.id, approval.id, 'approved');
  const rows = JSON.parse((await store.resource(sheet.id))!.body).rows;
  assert.equal(rows[2][1], '2800');
  assert.equal(rows[4][0], 'Note');

  // The checks: a sheet that does not exist, or a body that is not cells, never becomes a proposal.
  const ctx = {
    kind: 'ask' as const,
    titles: new Set(['q1 budget']),
    editTarget: null,
    colleagues: [],
    sheets: new Set(['q1 budget']),
  };
  const bad = {
    reply: 'ok',
    proposal: { kind: 'edit-cells' as const, title: 'Nope', body: 'travel is 2800' },
  };
  assert.equal(problemsWith(bad, ctx).length, 2);
  assert.equal(keepOnlyValid(bad, ctx).proposal, undefined);
  assert.deepEqual(cellEdits('B5 = =SUM(B2:B4)'), [{ row: 4, col: 1, value: '=SUM(B2:B4)' }]);
});

test('talking to agents: follow-ups reach them untagged, the workspace agent introduces itself and stays', async () => {
  const asked: string[] = [];
  const runtime: AgentRuntime = {
    id: 'probe',
    label: 'Probe',
    async run(task) {
      if (task.kind === 'maintenance' || task.kind === 'proactive') return {};
      asked.push(task.request);
      return { reply: 'Which sheet do you mean?' };
    },
  };
  const { store, engine, dylan, maya, general, agent, project, snap } = await setup(runtime);
  // A new workspace opens with its agent saying what it does.
  const fresh = await store.createProject(dylan.id, 'Northwind');
  const freshAgent = (await store.projectAgent(fresh.id))!;
  const intro = (await snap(dylan.id)).messages.find((m) => m.authorId === freshAgent.id);
  assert.match(intro!.text, /Tag @Northwind agent/);
  await assert.rejects(() => store.retireAgent(dylan.id, freshAgent.id), /keeps its own agent/);

  const q = await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: 'change the budget',
    addressedTo: agent.id,
  });
  await engine.idle();
  // Answering its question in the channel, untagged, reaches it.
  const answer = await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: 'the Q1 one',
  });
  assert.equal(answer.addressedTo, agent.id);
  await engine.idle();
  assert.deepEqual(asked, ['change the budget', 'the Q1 one']);
  // So does a reply in its thread.
  const inThread = await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: 'and travel too',
    replyTo: q.id,
  });
  assert.equal(inThread.addressedTo, agent.id);
  await engine.idle();
  // Someone else talking, or a statement after an agent that asked nothing, stays between people.
  assert.equal(
    (await store.postMessage(maya.id, { conversationId: general.id, text: 'morning all' }))
      .addressedTo,
    null,
  );
  void project;
});

test('agents asking agents: exchanges say who asked, and a teammate’s agent answers only through them', async () => {
  const runtime: AgentRuntime = {
    id: 'probe',
    label: 'Probe',
    async run(task) {
      if (task.kind === 'maintenance' || task.kind === 'proactive') return {};
      if (task.agent.front && /budget/.test(task.request))
        return {
          reply: 'Asking Finance.',
          handoff: { to: 'Finance', request: 'Is the budget on plan?' },
        };
      if (task.agent.name === 'Finance') return { reply: 'Yes, $100 under.' };
      return { reply: `Draft: the vendor quoted $2,100.` };
    },
  };
  const { store, engine, dylan, maya, general, agent, project, snap } = await setup(runtime);
  const finance = await store.newAgent(dylan.id, {
    name: 'Finance',
    purpose: 'Budget',
    spaceId: project.id,
  });

  // The workspace agent brings in Finance; Finance's answer says who asked it and what.
  await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: 'how is the budget?',
    addressedTo: agent.id,
  });
  await engine.idle();
  const fromFinance = (await snap(dylan.id)).messages.find((m) => m.authorId === finance.id)!;
  assert.deepEqual(fromFinance.asked, { agentId: agent.id, request: 'Is the budget on plan?' });

  // Dylan's agent asks Maya's agent: it becomes a request to Maya, not a reply from her agent.
  const mine = (await store.privateChat(dylan.id))!;
  const mayaAgent = (await store.personalAgent(maya.id))!;
  await store.postMessage(dylan.id, {
    conversationId: mine.id,
    text: 'what did the vendor quote for travel?',
    context: { resourceIds: [], spaceId: project.id, conversationIds: [], handTo: mayaAgent.id },
  });
  await engine.idle();
  const request = (await snap(maya.id)).agentRequests.find((r) => r.toUserId === maya.id)!;
  assert.equal(request.status, 'pending');
  assert.equal(request.fromUserId, dylan.id);
  assert.ok(
    !(await snap(dylan.id)).messages.some((m) => m.authorId === mayaAgent.id),
    'nothing from Maya’s agent yet',
  );
  await assert.rejects(
    () => store.sendAgentRequest(dylan.id, request.id, 'sneaky'),
    /Not available/,
  );

  // Maya has her agent draft it, in her own conversation, then sends it as she chooses.
  await store.draftAgentRequest(maya.id, request.id);
  await engine.idle();
  assert.equal((await store.agentRequest(request.id))!.status, 'drafting');
  await store.sendAgentRequest(maya.id, request.id, 'The vendor quoted $2,100.');
  const arrived = (await snap(dylan.id)).messages.find(
    (m) => m.conversationId === mine.id && m.authorId === mayaAgent.id,
  )!;
  assert.equal(arrived.text, 'The vendor quoted $2,100.');
  assert.deepEqual(arrived.sharedFrom, { agentId: mayaAgent.id, ownerId: maya.id });
  assert.equal((await store.agentRequest(request.id))!.status, 'sent');
});

test('your private chat: answers say what they read, offer replies to tap, and a follow-up revises the waiting draft', async () => {
  const seen: (string | undefined)[] = [];
  const runtime: AgentRuntime = {
    id: 'probe',
    label: 'Probe',
    async run(task) {
      if (task.kind === 'maintenance') return {};
      seen.push(task.context.pendingProposal?.body);
      if (/3,?800/.test(task.request))
        return {
          reply: 'Changed it to 3,800.',
          proposal: { kind: 'edit-cells', title: 'Q1 Budget', body: 'B3 = 3800' },
        };
      return {
        reply: 'Travel could drop to 2,800. Want me to apply it?',
        replies: ['Yes, apply it', 'Make it 3,800', '  '],
        proposal: { kind: 'edit-cells', title: 'Q1 Budget', body: 'B3 = 2800' },
      };
    },
  };
  const { store, engine, dylan, project, general, snap } = await setup(runtime);
  const sheet = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'sheet',
    title: 'Q1 Budget',
    body: JSON.stringify({
      rows: [
        ['Item', 'Cost'],
        ['Software', '1200'],
        ['Travel', '3400'],
      ],
    }),
  });
  const mine = (await snap(dylan.id)).conversations.find((c) => c.kind === 'agent-private')!;
  const askMine = (text: string) =>
    store.postMessage(dylan.id, {
      conversationId: mine.id,
      text,
      context: { resourceIds: [sheet.id], conversationIds: [general.id], spaceId: project.id },
    });
  await askMine('can travel come down?');
  await engine.idle();
  const first = (await store.messages(mine.id, 10)).at(-1)!;
  assert.deepEqual(first.replies, ['Yes, apply it', 'Make it 3,800']);
  assert.deepEqual(first.read, ['Q1 Budget', '#general', 'About you']);

  await askMine('make it 3,800 instead');
  await engine.idle();
  assert.equal(seen.at(-1), 'B3 = 2800', 'the follow-up sees the draft it is changing');
  const drafts = (await snap(dylan.id)).approvals
    .filter((a) => a.proposal.kind === 'edit-cells')
    .sort((a, b) => a.proposal.body.localeCompare(b.proposal.body));
  assert.deepEqual(
    drafts.map((a) => [a.proposal.body, a.status]),
    [
      ['B3 = 2800', 'replaced'],
      ['B3 = 3800', 'pending'],
    ],
  );

  // Edited before accepting: what the person wrote is what is applied.
  await assert.rejects(
    () => store.decideApproval(dylan.id, drafts[1].id, 'approved', 'travel 3700'),
    /one change per line/,
  );
  await store.decideApproval(dylan.id, drafts[1].id, 'approved', 'B3 = 3700');
  assert.equal(JSON.parse((await store.resource(sheet.id))!.body).rows[2][1], '3700');
  assert.equal((await store.approval(drafts[1].id))!.proposal.body, 'B3 = 3700');
});

test('agents look after pages: a line about a cell is said once when crossed and once when back, and small fixes can be undone', async () => {
  const runtime: AgentRuntime = {
    id: 'probe',
    label: 'Probe',
    async run(task) {
      if (task.kind !== 'ask' && task.kind !== 'instruction') return {};
      return {
        reply: 'Done.',
        proposal: { kind: 'edit-cells', title: 'Q1 Budget', body: 'B3 = 3000' },
      };
    },
  };
  const { store, engine, dylan, maya, project, agent, snap } = await setup(runtime);
  const sheet = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'sheet',
    title: 'Q1 Budget',
    body: JSON.stringify({
      rows: [
        ['Item', 'Cost'],
        ['Software', '1200'],
        ['Travel', '3400'],
        ['Total', '=SUM(B2:B3)'],
      ],
    }),
  });
  await store.setWatch(
    maya.id,
    agent.id,
    sheet.id,
    'Tell us when the total in B4 goes over $5,000',
  );
  assert.deepEqual(
    (await snap(dylan.id)).watches.map((w) => [w.agentId, w.resourceId]),
    [[agent.id, sheet.id]],
  );
  const feed = async () => {
    const talk = (await snap(dylan.id)).conversations.find(
      (c) => c.kind === 'discussion' && c.resourceId === sheet.id,
    );
    return talk ? (await store.messages(talk.id, 20)).map((m) => m.text) : [];
  };
  await store.setCell(dylan.id, sheet.id, 2, 1, '3600');
  await engine.idle();
  assert.deepEqual(await feed(), [], 'under the line: nothing said');
  await store.setCell(dylan.id, sheet.id, 2, 1, '4100');
  await engine.idle();
  await store.setCell(dylan.id, sheet.id, 1, 1, '1300');
  await engine.idle();
  assert.deepEqual(
    await feed(),
    ['Heads up on Q1 Budget: Total (B4) is now 5300, above 5,000.'],
    'said once when crossed, not again while still over',
  );
  await store.setCell(dylan.id, sheet.id, 2, 1, '3000');
  await engine.idle();
  assert.deepEqual((await feed()).at(-1), 'Q1 Budget: Total (B4) is back to 4300, within 5,000.');
  assert.equal((await feed()).length, 2);

  // "Small fixes without asking": made at once, and undone by a person.
  await store.updateAgent(dylan.id, agent.id, { approvals: 'small' });
  const general = (await snap(dylan.id)).conversations.find((c) => c.kind === 'channel')!;
  await store.postMessage(dylan.id, {
    conversationId: general.id,
    text: 'set travel to 3000',
    addressedTo: agent.id,
  });
  await store.setCell(dylan.id, sheet.id, 2, 1, '2500');
  await engine.idle();
  const applied = (await snap(dylan.id)).approvals.find((a) => a.proposal.body === 'B3 = 3000')!;
  assert.equal(applied.status, 'approved');
  assert.equal(JSON.parse((await store.resource(sheet.id))!.body).rows[2][1], '3000');
  await store.undoApproval(dylan.id, applied.id);
  assert.equal(JSON.parse((await store.resource(sheet.id))!.body).rows[2][1], '2500');
  assert.equal((await store.approval(applied.id))!.status, 'undone');

  // Only people who direct the agent can change what it looks after.
  const sam = await store.createHuman('Sam2');
  await assert.rejects(() => store.setWatch(sam.id, agent.id, sheet.id, 'x'), /Not available/);
  await store.dropWatch(dylan.id, agent.id, sheet.id);
  assert.equal((await snap(dylan.id)).watches.length, 0);
});

test('a workspace agent can be talked to one to one: it answers in that chat without a tag', async () => {
  const runtime: AgentRuntime = {
    id: 'probe',
    label: 'Probe',
    async run(task) {
      if (task.kind === 'maintenance') return {};
      return { reply: `Answering: ${task.request}` };
    },
  };
  const { store, engine, dylan, sam, agent } = await setup(runtime);
  const chat = await store.openDm(dylan.id, agent.id);
  assert.equal((await store.openDm(dylan.id, agent.id)).id, chat.id, 'the same chat comes back');
  await store.postMessage(dylan.id, { conversationId: chat.id, text: 'what is due this week?' });
  await engine.idle();
  const answer = (await store.messages(chat.id, 10)).at(-1)!;
  assert.equal(answer.authorId, agent.id);
  assert.equal(answer.replyTo, null, 'a chat, not a thread');
  assert.match(answer.text, /what is due this week/);
  // Someone outside the workspace cannot open a chat with its agent.
  await assert.rejects(() => store.openDm(sam.id, agent.id), /Choose another person/);
  // Your own agent stays in the rail.
  const own = (await store.personalAgent(dylan.id))!;
  await assert.rejects(() => store.openDm(dylan.id, own.id));
});

test('workspaces: the owner renames, removes people and deletes; anyone else can only leave', async () => {
  const { store, dylan, maya, sam, project, general, snap } = await setup();
  await store.addMember(dylan.id, project.id, sam.id);
  const budget = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'Budget notes',
    body: 'Travel is capped.',
  });

  // Only the owner manages the workspace.
  await assert.rejects(
    () => store.renameProject(maya.id, project.id, 'Mine now'),
    /Only the person/,
  );
  await assert.rejects(() => store.removeMember(maya.id, project.id, sam.id), /Only the person/);
  await assert.rejects(() => store.deleteProject(maya.id, project.id, 'Launch'), /Only the person/);

  // Renaming carries the names made from the old one.
  await store.renameProject(dylan.id, project.id, 'Spring launch');
  const renamed = await snap(maya.id);
  assert.equal(renamed.spaces.find((x) => x.id === project.id)?.name, 'Spring launch');
  assert.ok(renamed.users.some((u) => u.name === 'Spring launch agent'));
  assert.ok(renamed.resources.some((r) => r.title === 'About Spring launch'));

  // Removed: nothing in the workspace is readable any more.
  await store.removeMember(dylan.id, project.id, sam.id);
  const gone = await snap(sam.id);
  assert.ok(!gone.spaces.some((x) => x.id === project.id));
  assert.ok(!gone.resources.some((r) => r.id === budget.id));
  assert.ok(!gone.conversations.some((c) => c.id === general.id));
  await assert.rejects(() =>
    store.postMessage(sam.id, { conversationId: general.id, text: 'still here?' }),
  );

  // Leaving is open to members; the owner deletes instead.
  await assert.rejects(
    () => store.removeMember(dylan.id, project.id, dylan.id),
    /Delete it instead/,
  );
  await store.removeMember(maya.id, project.id, maya.id);
  assert.ok(!(await snap(maya.id)).spaces.some((x) => x.id === project.id));

  // Deleting needs the exact name, then closes it to everyone and stops its invite link.
  const { token } = await store.invite(dylan.id, project.id);
  await assert.rejects(
    () => store.deleteProject(dylan.id, project.id, 'spring'),
    /Type Spring launch/,
  );
  await store.deleteProject(dylan.id, project.id, 'Spring launch');
  assert.ok(!(await snap(dylan.id)).spaces.some((x) => x.id === project.id));
  assert.equal(await store.projectAgent(project.id), null);
  await assert.rejects(() => store.acceptInvite(sam.id, token));
});

test('your private space: your agent keeps "About you" from it, brings that to private chats in every workspace, and turns a brought-in file into a page you accept', async () => {
  const tasks: AgentTask[] = [];
  const runtime: AgentRuntime = {
    id: 'probe',
    label: 'Probe',
    async run(task) {
      tasks.push(task);
      if (task.kind === 'maintenance' && task.agent.role === 'personal')
        return { orientation: '# About you\n\nPrefers short replies. Works on the Launch budget.' };
      if (task.kind === 'maintenance') return {};
      if (task.kind === 'proactive')
        return {
          reply: 'I made a page from the supplier notes.',
          proposal: { kind: 'create-doc', title: 'Suppliers', body: '# Suppliers\n\nPaperie.' },
        };
      return { reply: 'ok' };
    },
  };
  const { store, engine, dylan, maya, project, general, snap } = await setup(runtime);
  const personal = (await store.personalSpace(dylan.id))!;
  const about = (await snap(dylan.id)).resources.find(
    (r) => r.spaceId === personal && r.role === 'orientation',
  )!;
  assert.equal(about.title, 'About you');
  assert.equal(about.visibility, 'private');
  assert.ok(!(await store.canReadResource(maya.id, about)), 'nobody else reads it');

  await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'Plan',
    body: 'x',
  });
  await store.createResource(dylan.id, {
    spaceId: personal,
    kind: 'doc',
    title: 'Running notes',
    body: 'Keep travel under 3,000.',
  });
  const mine = (await snap(dylan.id)).conversations.find((c) => c.kind === 'agent-private')!;
  await store.postMessage(dylan.id, { conversationId: mine.id, text: 'I prefer short replies' });
  await engine.idle();
  // Upkeep waits for edits to settle (5 ms here): a page and then a message can each start one, so
  // the latest is the one that has seen both.
  const upkeep = tasks.findLast((t) => t.kind === 'maintenance' && t.agent.role === 'personal')!;
  assert.ok(upkeep, 'your agent keeps your private space, as a workspace agent keeps its own');
  const titles = upkeep.context.resources.map((r) => r.title);
  assert.ok(titles.includes('Running notes'));
  assert.ok(!titles.includes('Plan'), 'built from your private space, not from workspaces');
  assert.ok(upkeep.context.recent.some((m) => m.text === 'I prefer short replies'));
  assert.ok(
    upkeep.context.focus.some((f) => f.title === 'Running notes' && /3,000/.test(f.body)),
    'it reads your private pages in full',
  );
  assert.ok(!upkeep.context.focus.some((f) => f.title === 'About you'));
  assert.match((await store.resource(about.id))!.body, /Prefers short replies/);

  // Asked privately while in the workspace: it brings what it keeps about you.
  await store.postMessage(dylan.id, {
    conversationId: mine.id,
    text: 'what should I do next',
    context: { spaceId: project.id, resourceIds: [], conversationIds: [general.id] },
  });
  await engine.idle();
  const asked = tasks.find((t) => t.request === 'what should I do next')!;
  assert.equal(asked.spaceName, 'Launch');
  assert.match(asked.context.aboutYou ?? '', /Prefers short replies/);
  // The workspace's agent, asked in the open, never gets it.
  await store.postMessage(maya.id, {
    conversationId: general.id,
    text: '@Launch agent what is the plan',
    addressedTo: (await store.projectAgent(project.id))!.id,
  });
  await engine.idle();
  const shared = tasks.find((t) => t.request.includes('what is the plan'))!;
  assert.ok(!shared.context.aboutYou);
  assert.ok(!JSON.stringify(shared).includes('Prefers short replies'));

  // A file brought into the private space is raw material: your agent offers a page made from it.
  const file = await store.createResource(dylan.id, {
    spaceId: personal,
    kind: 'doc',
    title: 'supplier-notes.txt',
    body: 'Paperie is reliable. Boxwell was late twice.',
    source: { name: 'supplier-notes.txt', type: 'Text' },
  });
  await engine.idle();
  const read = tasks.find((t) => t.kind === 'proactive')!;
  assert.deepEqual(
    read.context.focus.map((f) => f.title),
    [file.title],
  );
  const offer = (await store.messages(mine.id, 20)).find((m) => m.approvalId)!;
  assert.equal(offer.text, 'I made a page from the supplier notes.');
  await store.decideApproval(dylan.id, offer.approvalId!, 'approved');
  const made = (await snap(dylan.id)).resources.find((r) => r.title === 'Suppliers')!;
  assert.equal(made.spaceId, personal);
  assert.equal(made.visibility, 'private');
  assert.ok(!(await store.canReadResource(maya.id, made)));
});

test('your private space: a file your agent could not read is said in your private chat, not dropped', async () => {
  const runtime: AgentRuntime = {
    id: 'probe',
    label: 'Probe',
    async run(task) {
      if (task.kind === 'proactive') throw new Error('The model is busy.');
      return {};
    },
  };
  const { store, engine, dylan } = await setup(runtime);
  await store.createResource(dylan.id, {
    spaceId: (await store.personalSpace(dylan.id))!,
    kind: 'doc',
    title: 'notes.txt',
    body: 'Paperie is reliable.',
    source: { name: 'notes.txt', type: 'Text' },
  });
  await engine.idle();
  const said = (await store.messages((await store.privateChat(dylan.id))!.id, 10)).at(-1)!;
  assert.match(said.text, /couldn't finish that: The model is busy/);
});

test('restructuring a long page: the agent reads all of it and suggests the whole page, which Accept applies', async () => {
  const sections = Array.from(
    { length: 12 },
    (_, i) => `## Section ${i + 1}\n\n${`Point ${i + 1} costs $${i + 10}. `.repeat(40)}`,
  );
  const original = `# Field notes\n\n${sections.join('\n\n')}`;
  assert.ok(original.length > 8000);
  // "$$" and "$&" are written as they are, not read as replacement patterns.
  const restructured = `# Field notes\n\n${[...sections].reverse().join('\n\n')}\n\nTotal $$ and $& kept.`;
  let seen = '';
  const runtime: AgentRuntime = {
    id: 'probe',
    label: 'Probe',
    async run(task) {
      if (task.kind === 'maintenance' || task.kind === 'proactive') return {};
      seen = JSON.stringify(task.context.focus);
      return {
        reply: 'Reordered the sections.',
        proposal: { kind: 'edit-doc', title: '(whole page)', body: restructured },
      };
    },
  };
  const { store, engine, dylan, project, agent, snap } = await setup(runtime);
  const page = await store.createResource(dylan.id, {
    spaceId: project.id,
    kind: 'doc',
    title: 'Field notes',
    body: original,
  });
  const feed = await store.openDiscussion(dylan.id, page.id);
  await store.postMessage(dylan.id, {
    conversationId: feed.id,
    text: 'restructure this page',
    addressedTo: agent.id,
  });
  await engine.idle();
  // The whole page reached the agent, not its first 6,000 characters.
  assert.ok(seen.includes('## Section 12'));
  const approval = (await snap(dylan.id)).approvals.find((a) => a.proposal.kind === 'edit-doc')!;
  assert.ok(approval, 'a suggestion was made');
  assert.equal(approval.proposal.whole, true);
  assert.equal(approval.proposal.title, original);
  await store.decideApproval(dylan.id, approval.id, 'approved');
  assert.equal((await store.resource(page.id))!.body, restructured);
  await store.undoApproval(dylan.id, approval.id);
  assert.equal((await store.resource(page.id))!.body, original);
});
