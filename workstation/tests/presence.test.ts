import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import { withPresence, type PresenceMove } from '../src/data/client.ts';
import type { Presence, Snapshot } from '../shared/types.ts';

const opened: Awaited<ReturnType<typeof createApp>>[] = [];
afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

/** Reads one browser's live stream: every event in order, as `{ event, data }`. */
async function listen(base: string, cookie: string) {
  const controller = new AbortController();
  const res = await fetch(`${base}/api/events`, { headers: { cookie }, signal: controller.signal });
  const got: { event: string; data: string }[] = [];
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
          const event = /^event: (.*)$/m.exec(block)?.[1] ?? 'message';
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (data !== undefined) got.push({ event, data });
        }
      }
    } catch {
      // Closed by the test.
    }
  })();
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 400 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(check(), 'the event arrived');
  };
  return { got, until, close: () => controller.abort() };
}

test('presence: a move goes out as its own event, to whom may know it, and nobody refetches', async () => {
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
  const secret = await store.createProject(dylan.id, 'Only Dylan');
  await store.addMember(dylan.id, launch.id, maya.id);
  const shared = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'doc',
    body: 'plan',
  });
  const mine = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'doc',
    body: 'draft',
    visibility: 'private',
  });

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
  const [dylanCookie, mayaCookie, samCookie] = [
    await signIn(dylan.id),
    await signIn(maya.id),
    await signIn(sam.id),
  ];
  const mayaHears = await listen(base, mayaCookie);
  const samHears = await listen(base, samCookie);
  await mayaHears.until(() => mayaHears.got.length > 0);
  await samHears.until(() => samHears.got.length > 0);
  // What setting up changed has gone out before counting.
  await app.live.settled();
  await new Promise((r) => setTimeout(r, 30));
  const moves = (heard: typeof mayaHears) =>
    heard.got
      .filter((e) => e.event === 'presence')
      .map((e) => JSON.parse(e.data) as PresenceMove & { userId: string })
      .filter((m) => m.userId === dylan.id);
  const changes = (heard: typeof mayaHears) => heard.got.filter((e) => e.event === 'message');
  const before = { maya: changes(mayaHears).length, sam: changes(samHears).length };
  const go = (body: object) =>
    fetch(`${base}/api/presence`, {
      method: 'POST',
      headers: { ...h, cookie: dylanCookie },
      body: JSON.stringify(body),
    });

  // Dylan opens a shared page: Maya sees where he is.
  assert.equal((await go({ spaceId: launch.id, resourceId: shared.id })).status, 200);
  await mayaHears.until(() => moves(mayaHears).some((m) => m.presence?.resourceId === shared.id));

  // His private page: Maya sees him in the space, not which page.
  await go({ spaceId: launch.id, resourceId: mine.id });
  await mayaHears.until(() => {
    const last = moves(mayaHears).at(-1);
    return !!last?.presence && last.presence.resourceId === null;
  });

  // A space she isn't in: she is told he is out of sight, and nothing more.
  await go({ spaceId: secret.id });
  await mayaHears.until(() => moves(mayaHears).at(-1)?.presence === null);

  // Sam shares no space with Dylan's moves and never learns where he went.
  assert.ok(moves(samHears).every((m) => m.presence === null || m.presence.spaceId === null));
  assert.ok(
    moves(samHears).every(
      (m) => !JSON.stringify(m).includes(launch.id) && !JSON.stringify(m).includes(secret.id),
    ),
  );

  // None of it made anyone fetch their snapshot again.
  assert.equal(changes(mayaHears).length, before.maya);
  assert.equal(changes(samHears).length, before.sam);

  // A snapshot says which moves it already holds, so an older one can't undo a newer move.
  const snap = (await (
    await fetch(`${base}/api/snapshot`, { headers: { cookie: mayaCookie } })
  ).json()) as Snapshot;
  const seqs = moves(mayaHears).map((m) => m.seq);
  assert.ok((snap.presenceSeq ?? 0) >= Math.max(...seqs));
  assert.ok(!snap.presence.some((p) => p.userId === dylan.id), 'he is out of her sight');

  mayaHears.close();
  samHears.close();
});

test('presence: newer moves replace a snapshot’s places, older ones do not', () => {
  const at = (userId: string, resourceId: string | null): Presence => ({
    userId,
    spaceId: 's',
    resourceId,
    conversationId: null,
    editing: false,
    online: true,
  });
  const snapshot = { presence: [at('maya', 'a'), at('sam', 'b')], presenceSeq: 10 } as Snapshot;
  const moves = new Map<string, PresenceMove>([
    ['maya', { seq: 9, presence: at('maya', 'old') }],
    ['sam', { seq: 11, presence: null }],
    ['lee', { seq: 12, presence: at('lee', 'c') }],
  ]);
  const shown = withPresence(snapshot, moves).presence;
  assert.deepEqual(
    shown.map((p) => [p.userId, p.resourceId]),
    [
      ['maya', 'a'],
      ['lee', 'c'],
    ],
  );
  assert.equal(withPresence(snapshot, new Map()), snapshot, 'nothing newer, nothing copied');
});
