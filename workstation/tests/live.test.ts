import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import { applyChange, type Change } from '../shared/live.ts';
import type { Snapshot } from '../shared/types.ts';

const opened: Awaited<ReturnType<typeof createApp>>[] = [];
afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

type Heard = { event: string; id: string; data: string };

/** Reads one browser's live stream from `since`, every event in order. */
async function listen(base: string, cookie: string, since: string) {
  const controller = new AbortController();
  const res = await fetch(`${base}/api/events?since=${encodeURIComponent(since)}`, {
    headers: { cookie },
    signal: controller.signal,
  });
  const got: Heard[] = [];
  void (async () => {
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for await (const chunk of res.body!) {
        buffer += decoder.decode(chunk as Uint8Array, { stream: true });
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (data === undefined) continue;
          got.push({
            event: /^event: (.*)$/m.exec(block)?.[1] ?? 'message',
            id: /^id: (.*)$/m.exec(block)?.[1] ?? '',
            data,
          });
        }
      }
    } catch {
      // Closed by the test.
    }
  })();
  return { got, close: () => controller.abort() };
}

async function world() {
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
    env: {},
  });
  opened.push(app);
  const { store } = app;
  const dylan = await store.createHuman('Dylan');
  const maya = await store.createHuman('Maya');
  const sam = await store.createHuman('Sam');
  const launch = await store.createProject(dylan.id, 'Launch');
  await store.addMember(dylan.id, launch.id, maya.id);
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const h = { 'content-type': 'application/json', 'x-workstation': '1' };
  const signIn = async (userId: string) =>
    (
      await fetch(`${base}/api/join`, {
        method: 'POST',
        headers: h,
        body: JSON.stringify({ userId }),
      })
    ).headers
      .get('set-cookie')!
      .split(';')[0];
  const snapshotOf = async (cookie: string) =>
    (await (await fetch(`${base}/api/snapshot`, { headers: { cookie } })).json()) as Snapshot;
  /**
   * A browser as `src/data/client.ts` runs it: a snapshot, then the stream from its version, each
   * change applied, and a fresh snapshot only when told to (`resync`).
   */
  const browser = async (userId: string) => {
    const cookie = await signIn(userId);
    let state = await snapshotOf(cookie);
    const stream = await listen(base, cookie, `${state.epoch}:${state.version}`);
    let used = 0;
    let resyncs = 0;
    const catchUp = async () => {
      for (; used < stream.got.length; used++) {
        const e = stream.got[used];
        if (e.event === 'change') state = applyChange(state, JSON.parse(e.data) as Change);
        if (e.event === 'resync') {
          resyncs++;
          state = await snapshotOf(cookie);
        }
      }
      return state;
    };
    return {
      cookie,
      stream,
      catchUp,
      resyncs: () => resyncs,
      fresh: () => snapshotOf(cookie),
      changes: () => stream.got.filter((e) => e.event === 'change').map((e) => e.data),
    };
  };
  /** Everything changed so far has gone out and arrived. */
  const settle = async () => {
    await app.live.settled();
    await new Promise((r) => setTimeout(r, 30));
  };
  return { app, store, dylan, maya, sam, launch, base, h, browser, settle };
}

/**
 * Everything a snapshot holds that changes keep current (all but where people are, which has its
 * own events, and the version), in an order that doesn't depend on how it arrived.
 */
const held = (s: Snapshot) => {
  const byId = <T extends { id: string }>(items: T[]) =>
    [...items].sort((a, b) => a.id.localeCompare(b.id));
  const {
    version: _v,
    presence: _p,
    presenceSeq: _s,
    epoch: _e,
    resources,
    conversations,
    messages,
    jobs,
    approvals,
    ...rest
  } = s;
  return {
    ...rest,
    resources: byId(resources).map((r) => (r.grants ? { ...r, grants: [...r.grants].sort() } : r)),
    conversations: byId(conversations),
    messages: byId(messages),
    jobs: byId(jobs),
    approvals: byId(approvals),
  };
};

test('live: changes rebuild exactly what a fresh snapshot shows, for each person, with no refetch', async () => {
  const { store, dylan, maya, sam, launch, browser, settle } = await world();
  const [d, m, s] = [await browser(dylan.id), await browser(maya.id), await browser(sam.id)];
  await settle();
  const first = await d.fresh();
  const general = first.conversations.find((c) => c.kind === 'channel' && c.spaceId === launch.id)!;
  const agentId = first.spaces.find((x) => x.id === launch.id)!.agentId!;

  // Two people and the workspace's agent at once: pages, edits, messages, reactions, channels.
  const plan = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Plan',
    body: 'first',
  });
  const draft = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Secret draft',
    body: 'only mine',
    visibility: 'private',
  });
  const [said] = await Promise.all([
    store.postMessage(dylan.id, { conversationId: general.id, text: 'Morning' }),
    store.updateResource(maya.id, plan.id, { body: 'first, then second' }),
    store.updateResource(dylan.id, draft.id, { body: 'still only mine' }),
    store.postMessage(agentId, { conversationId: general.id, text: 'Hello from the agent' }),
  ]);
  await store.toggleReaction(maya.id, said.id, '👍');
  const room = await store.createChannel(maya.id, launch.id, 'design');
  await store.postMessage(maya.id, { conversationId: room.id, text: 'Sketches here' });
  const talk = await store.openDiscussion(maya.id, plan.id);
  await store.postMessage(maya.id, { conversationId: talk.id, text: 'Is the second part right?' });
  const oops = await store.postMessage(dylan.id, { conversationId: general.id, text: 'typo' });
  await store.deleteMessage(dylan.id, oops.id);
  // The workspace agent works in #general and suggests a step; Dylan's own agent works privately.
  const job = await store.createJob({
    agentId,
    spaceId: launch.id,
    conversationId: general.id,
    kind: 'instruction',
    request: 'Add a step',
    targetResourceId: draft.id,
    runtime: 'scripted',
  });
  const suggestion = await store.createApproval(job, {
    kind: 'add-step',
    title: 'Book the venue',
    body: '',
  });
  const mine = await store.privateChat(dylan.id);
  const own = first.users.find((u) => u.role === 'personal' && u.ownerId === dylan.id)!;
  const quiet = await store.createJob({
    agentId: own.id,
    spaceId: launch.id,
    conversationId: mine!.id,
    kind: 'instruction',
    request: 'Look over my secret draft',
    targetResourceId: draft.id,
    runtime: 'scripted',
  });
  await store.setJob(quiet.id, 'running');
  await store.decideApproval(maya.id, suggestion.id, 'approved');
  // Goals, initiatives and a new teammate's agent: the small lists.
  await store.createGoal(maya.id, { spaceId: launch.id, title: 'Ship by Friday' });
  await store.createInitiative(dylan.id, { spaceId: launch.id, title: 'Spring launch' });
  // Dylan opens #design and reads it; Maya says something in #general, so she has read it.
  await store.markRead(dylan.id, room.id);
  await store.postMessage(maya.id, { conversationId: general.id, text: 'Read up to here' });
  await settle();

  for (const b of [d, m, s]) {
    assert.deepEqual(held(await b.catchUp()), held(await b.fresh()));
    assert.equal(b.resyncs(), 0, 'nothing was fetched again');
  }
  const seenByMaya = await m.catchUp();
  assert.ok(seenByMaya.jobs.some((j) => j.id === job.id && j.targetResourceId === null));
  assert.ok(!seenByMaya.jobs.some((j) => j.id === quiet.id), 'his private job is his');
  assert.ok(
    seenByMaya.activity.some((a) => a.agentId === own.id && a.conversationId === null),
    'she sees his agent at work, not where',
  );
  assert.ok(seenByMaya.goals.some((g) => g.title === 'Book the venue'));
  assert.ok(m.changes().every((data) => !data.includes(mine!.id)));
  // Each saw what they may, and only that.
  const dState = await d.catchUp();
  const mState = await m.catchUp();
  assert.ok(dState.resources.some((r) => r.id === draft.id && r.body === 'still only mine'));
  assert.ok(mState.resources.some((r) => r.id === plan.id && r.body === 'first, then second'));
  assert.ok(!mState.resources.some((r) => r.id === draft.id));
  assert.ok(mState.messages.some((x) => x.conversationId === talk.id));
  assert.ok(!mState.messages.some((x) => x.id === oops.id));

  // Nobody is sent a change they can't see: not Maya Dylan's private page, not Sam anything.
  assert.ok(m.changes().every((data) => !data.includes(draft.id) && !data.includes('only mine')));
  assert.deepEqual(s.changes(), [], 'Sam is in none of it and is sent nothing');
  for (const b of [d, m, s]) b.stream.close();
});

test('live: someone typing in a page costs the others one small change each, never a refetch', async () => {
  const { store, dylan, maya, launch, browser, settle } = await world();
  const page = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Notes',
    body: '',
  });
  const d = await browser(dylan.id);
  await settle();
  let text = '';
  for (const word of 'the quick brown fox jumps over the lazy dog'.split(' ')) {
    text += `${word} `;
    await store.updateResource(maya.id, page.id, { body: text });
    await settle();
  }
  const state = await d.catchUp();
  assert.equal(d.resyncs(), 0, 'Dylan never fetched his snapshot again');
  assert.equal(state.resources.find((r) => r.id === page.id)!.body, text);
  assert.ok(
    d.changes().every((data) => data.length < 2000),
    'each change is small',
  );
  d.stream.close();
});

test('live: a page made private is taken back from whoever loses sight of it', async () => {
  const { store, dylan, maya, launch, browser, settle } = await world();
  const page = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Roadmap',
    body: 'v1',
  });
  const m = await browser(maya.id);
  await settle();
  await store.updateResource(dylan.id, page.id, { visibility: 'private' });
  // Sharing changed: she starts over from her snapshot, which no longer has it.
  await store.updateResource(dylan.id, page.id, { body: 'v2, private now' });
  await settle();
  const state = await m.catchUp();
  assert.ok(m.resyncs() >= 1);
  assert.ok(!state.resources.some((r) => r.id === page.id));
  assert.ok(m.changes().every((data) => !data.includes('v2, private now')));
  assert.deepEqual(held(state), held(await m.fresh()));
  m.stream.close();
});

test('live: a reconnect is sent what it missed; an unknown or too-old place starts over', async () => {
  const { app, store, dylan, launch, base, browser, settle } = await world();
  const d = await browser(dylan.id);
  await settle();
  const last = d.stream.got.at(-1)!.id;
  d.stream.close();
  // Changes while the line was down.
  const page = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'While away',
    body: 'missed',
  });
  await settle();
  const back = await listen(base, d.cookie, last);
  await settle();
  const change = back.got.find((e) => e.event === 'change');
  assert.ok(change && (JSON.parse(change.data) as Change).resources?.some((r) => r.id === page.id));
  back.close();

  // A server that restarted since (another epoch), or a place it no longer keeps: fetch it all.
  for (const since of ['someone-else:1', `${app.live.epoch}:${app.store.version + 10}`]) {
    const fresh = await listen(base, d.cookie, since);
    await settle();
    assert.equal(fresh.got[0]?.event, 'resync');
    fresh.close();
  }
});

test('live: an answer tells the browser which change to wait for, instead of fetching', async () => {
  const { dylan, launch, base, h, browser, settle } = await world();
  const d = await browser(dylan.id);
  await settle();
  const res = await fetch(`${base}/api/resources`, {
    method: 'POST',
    headers: { ...h, cookie: d.cookie },
    body: JSON.stringify({ spaceId: launch.id, kind: 'doc', title: 'New', body: '' }),
  });
  assert.equal(res.status, 200);
  const tag = res.headers.get('x-version')!;
  // A large answer goes out compressed and still says where it stands.
  const big = await fetch(`${base}/api/snapshot`, {
    headers: { cookie: d.cookie, 'accept-encoding': 'gzip' },
  });
  assert.equal(big.headers.get('content-encoding'), 'gzip');
  assert.match(big.headers.get('x-version') ?? '', /^[^:]+:\d+$/);
  await settle();
  const [epoch, v] = tag.split(':');
  const reached = d.stream.got.filter((e) => e.event === 'change' || e.event === 'v').at(-1)!;
  assert.equal(reached.id.split(':')[0], epoch);
  assert.ok(Number(reached.id.split(':')[1]) >= Number(v), 'the stream reached the answer');
  d.stream.close();
});

test('live: joining or leaving a workspace starts the people it concerns over, nobody else', async () => {
  const { store, dylan, maya, sam, launch, browser, settle } = await world();
  const lee = await store.createHuman('Lee');
  const page = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'doc',
    title: 'Launch plan',
    body: 'for the team',
  });
  const [d, m, s, l] = [
    await browser(dylan.id),
    await browser(maya.id),
    await browser(sam.id),
    await browser(lee.id),
  ];
  await settle();
  await store.addMember(dylan.id, launch.id, sam.id);
  await store.removeMember(dylan.id, launch.id, maya.id);
  await settle();
  const samNow = await s.catchUp();
  const mayaNow = await m.catchUp();
  assert.ok(
    samNow.resources.some((r) => r.id === page.id),
    'Sam has the workspace now',
  );
  assert.ok(!mayaNow.resources.some((r) => r.id === page.id), 'Maya no longer does');
  for (const b of [d, m, s]) {
    assert.deepEqual(held(await b.catchUp()), held(await b.fresh()));
    assert.ok(b.resyncs() >= 1, 'who may see what changed: they start over');
  }
  assert.equal(l.resyncs(), 0, 'Lee is in none of it');
  assert.deepEqual(l.changes(), []);
  for (const b of [d, m, s, l]) b.stream.close();
});
