import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { exactOnPage } from '../shared/markdownQuote.ts';
import {
  describeCanvas,
  layoutAdds,
  pieceRefs,
  readCanvasOp,
  type CanvasPiece,
} from '../shared/canvasOps.ts';
import type { AgentResult, AgentRuntime, AgentTask } from '../server/agents/runtime.ts';
import type { Placement } from '../shared/types.ts';

const opened: Awaited<ReturnType<typeof createApp>>[] = [];
afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

/** One person in a workspace of their own, asking their agent from the side panel. */
async function setup(answer: (task: AgentTask) => AgentResult) {
  const tasks: AgentTask[] = [];
  const runtime: AgentRuntime = {
    id: 'fake-model',
    label: 'Fake model',
    run: async (task) => {
      if (task.kind === 'maintenance') return {};
      tasks.push(task);
      return answer(task);
    },
  };
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime,
    maintenanceDelayMs: 5,
    env: {},
  });
  opened.push(app);
  const { store, engine } = app;
  const dylan = await store.createHuman('Dylan');
  const space = await store.createProject(dylan.id, 'Test space');
  const snap = () => store.snapshot(dylan.id, [], { id: runtime.id, label: runtime.label });
  const mine = (await snap()).conversations.find((c) => c.kind === 'agent-private')!;
  const ask = async (text: string, extra: { anchor?: any; resourceIds: string[] }) => {
    const asked = await store.postMessage(dylan.id, {
      conversationId: mine.id,
      text,
      anchor: extra.anchor ?? null,
      context: { resourceIds: extra.resourceIds, spaceId: space.id },
    });
    await engine.idle();
    const reply = (await snap()).messages
      .filter((m) => m.conversationId === mine.id && m.authorId !== dylan.id)
      .at(-1)!;
    return { asked, reply };
  };
  return { store, engine, dylan, space, snap, ask, tasks };
}

const PLAN =
  '# Plan\n\nWe **ship** on Friday and [celebrate](https://example.com).\n\n- one\n- two';

test('a document selection is found in the page’s Markdown, formatting and all', () => {
  const md = `${PLAN}\n\nQ1\\_report is *due*.\n\n> quoted line`;
  assert.equal(
    exactOnPage(md, 'We ship on Friday and celebrate.'),
    'We **ship** on Friday and [celebrate](https://example.com).',
  );
  assert.equal(exactOnPage(md, 'one\ntwo'), 'one\n- two');
  assert.equal(exactOnPage(md, 'Plan\nWe ship'), 'Plan\n\nWe **ship**');
  assert.equal(exactOnPage(md, 'Q1_report is due.'), 'Q1\\_report is *due*.');
  assert.equal(exactOnPage(md, 'ship on'), '**ship** on');
  assert.equal(exactOnPage(md, 'quoted line'), 'quoted line');
  assert.equal(exactOnPage(md, 'not on the page'), null);
});

test('selected words with bold and a link: the edit the agent suggests applies', async () => {
  const s = await setup((task) => ({
    reply: 'Moved it to Monday.',
    // A model copies the selection it was shown.
    proposal: { kind: 'edit-doc', title: task.anchor!.quote, body: 'We ship on **Monday**.' },
  }));
  const page = await s.store.createResource(s.dylan.id, {
    spaceId: s.space.id,
    kind: 'doc',
    title: 'Plan',
    body: PLAN,
  });
  const quote = 'We ship on Friday and celebrate.';
  const { reply } = await s.ask('make it monday', {
    anchor: { resourceId: page.id, quote },
    resourceIds: [page.id],
  });
  assert.equal(
    s.tasks[0].anchor?.onPage,
    'We **ship** on Friday and [celebrate](https://example.com).',
    'the agent is shown the selection as the page has it',
  );
  assert.equal(s.tasks.length, 1, 'no retry needed');
  assert.ok(reply.approvalId, 'an edit is suggested');
  await s.store.decideApproval(s.dylan.id, reply.approvalId!, 'approved');
  assert.equal(
    (await s.store.resource(page.id))!.body,
    '# Plan\n\nWe ship on **Monday**.\n\n- one\n- two',
  );
});

test('a long selection is kept whole, not cut at 280 characters', async () => {
  const s = await setup(() => ({ reply: 'Read it.' }));
  const long = 'This sentence is part of a long paragraph. '.repeat(15).trim();
  const page = await s.store.createResource(s.dylan.id, {
    spaceId: s.space.id,
    kind: 'doc',
    title: 'Long',
    body: long,
  });
  const { asked } = await s.ask('shorten this', {
    anchor: { resourceId: page.id, quote: long },
    resourceIds: [page.id],
  });
  assert.ok(long.length > 600);
  assert.equal(asked.anchor?.quote, long);
});

test('an agent reads a canvas as its pieces, with what is selected marked', async () => {
  const s = await setup(() => ({ reply: 'Seen.' }));
  const canvas = await s.store.createResource(s.dylan.id, {
    spaceId: s.space.id,
    kind: 'canvas',
    title: 'Board',
    body: '',
  });
  const piece = (kind: any, body: string, placement: Placement, style?: string) =>
    s.store.createResource(s.dylan.id, {
      spaceId: s.space.id,
      kind,
      body,
      parentId: canvas.id,
      placement,
      style,
    });
  await piece('frame', 'Ideas', { x: 40, y: 40, width: 600, height: 400 });
  const sticky = await piece(
    'sticky',
    'Ship on Friday',
    { x: 80, y: 120, width: 168, height: 168 },
    'pink',
  );
  await s.ask('fill this in', { resourceIds: [canvas.id] });
  assert.deepEqual(s.tasks[0].context.focus, [
    {
      title: 'Board',
      kind: 'canvas',
      body: '#1 frame: Ideas\n#2 sticky (pink) in #1: Ship on Friday',
    },
  ]);
  await s.ask('change this', { resourceIds: [sticky.id, canvas.id] });
  assert.deepEqual(
    s.tasks[1].context.focus.map((f) => f.body),
    ['#1 frame: Ideas\n#2 sticky (pink) in #1: Ship on Friday [selected]'],
    'a selected piece is read in place on its canvas',
  );
});

test('an agent fills a canvas: frames, stickies in them and arrows, placed clear of what is there', async () => {
  let body = '';
  const s = await setup(() => ({
    reply: 'Here is a first draft.',
    proposal: { kind: 'edit-canvas', title: 'Board', body },
  }));
  const canvas = await s.store.createResource(s.dylan.id, {
    spaceId: s.space.id,
    kind: 'canvas',
    title: 'Board',
    body: '',
  });
  const old = await s.store.createResource(s.dylan.id, {
    spaceId: s.space.id,
    kind: 'sticky',
    body: 'Already here',
    parentId: canvas.id,
    placement: { x: 48, y: 48, width: 168, height: 168 },
  });
  body = JSON.stringify({
    add: [
      { kind: 'frame', text: 'Risks' },
      { kind: 'sticky', text: 'Supplier late', color: 'pink', in: '+1' },
      { kind: 'sticky', text: 'Budget over', in: '+1' },
      { kind: 'note', text: 'Loose thought' },
    ],
    connect: [{ from: '#1', to: '+2' }],
  });
  const { reply } = await s.ask('fill this canvas with risks', { resourceIds: [canvas.id] });
  assert.ok(reply.approvalId, 'a change is suggested');
  const approval = (await s.snap()).approvals.find((a) => a.id === reply.approvalId)!;
  assert.equal(approval.proposal.kind, 'edit-canvas');
  assert.equal(approval.proposal.resourceId, canvas.id);
  assert.equal(
    JSON.parse(approval.proposal.body).connect[0].from,
    old.id,
    'pieces are stored by id',
  );
  const before = (await s.store.resourcesIn(s.space.id)).filter((r) => r.parentId === canvas.id);
  assert.equal(before.length, 1, 'nothing changes before a yes');

  await s.store.decideApproval(s.dylan.id, approval.id, 'approved');
  const on = (await s.store.resourcesIn(s.space.id)).filter((r) => r.parentId === canvas.id);
  const by = (text: string) => on.find((r) => r.body === text)!;
  const frame = on.find((r) => r.kind === 'frame')!;
  assert.equal(frame.body, 'Risks');
  assert.equal(by('Supplier late').style, 'pink');
  for (const text of ['Supplier late', 'Budget over']) {
    const p = by(text).placement!;
    const f = frame.placement!;
    assert.ok(p.x >= f.x && p.x + p.width <= f.x + f.width, `${text} sits inside the frame`);
    assert.ok(p.y >= f.y && p.y + p.height <= f.y + f.height, `${text} sits inside the frame`);
  }
  for (const r of on.filter((r) => r.id !== old.id && r.placement))
    assert.ok(r.placement!.y >= 48 + 168, `${r.body} is below what was there`);
  const arrow = on.find((r) => r.kind === 'arrow')!;
  assert.deepEqual(JSON.parse(arrow.body), { from: old.id, to: by('Supplier late').id });
});

test('an agent changes the selected sticky, even when it misnames the canvas', async () => {
  const s = await setup(() => ({
    reply: 'Reworded.',
    proposal: {
      kind: 'edit-canvas',
      title: 'board ',
      body: JSON.stringify({ change: [{ piece: '#1', text: 'Ship on Monday' }] }),
    },
  }));
  const canvas = await s.store.createResource(s.dylan.id, {
    spaceId: s.space.id,
    kind: 'canvas',
    title: 'Launch board',
    body: '',
  });
  const sticky = await s.store.createResource(s.dylan.id, {
    spaceId: s.space.id,
    kind: 'sticky',
    body: 'Ship on Friday',
    parentId: canvas.id,
    placement: { x: 48, y: 48, width: 168, height: 168 },
  });
  const { reply } = await s.ask('make this monday', { resourceIds: [sticky.id, canvas.id] });
  assert.ok(reply.approvalId);
  await s.store.decideApproval(s.dylan.id, reply.approvalId!, 'approved');
  assert.equal((await s.store.resource(sticky.id))!.body, 'Ship on Monday');
});

test('a canvas change that names a piece that is not there is sent back once, then left out', async () => {
  const s = await setup(() => ({
    reply: 'Done.',
    proposal: {
      kind: 'edit-canvas',
      title: 'Board',
      body: JSON.stringify({ change: [{ piece: '#9', text: 'x' }] }),
    },
  }));
  const canvas = await s.store.createResource(s.dylan.id, {
    spaceId: s.space.id,
    kind: 'canvas',
    title: 'Board',
    body: '',
  });
  const { reply } = await s.ask('change it', { resourceIds: [canvas.id] });
  assert.equal(s.tasks.length, 2);
  assert.match(s.tasks[1].feedback!, /no piece #9/);
  assert.equal(reply.approvalId ?? null, null);
  assert.match(reply.text, /couldn't put that change to the canvas together/);
});

test('canvas pieces are named in reading order; changes are read against those names', () => {
  const at = (x: number, y: number, w = 168, h = 168): Placement => ({ x, y, width: w, height: h });
  const pieces: CanvasPiece[] = [
    { id: 'b', kind: 'sticky', title: '', body: 'Second', style: 'blue', placement: at(300, 100) },
    {
      id: 'a',
      kind: 'note',
      title: '',
      body: 'First',
      style: 'heading',
      placement: at(40, 20, 240, 48),
    },
    { id: 'c', kind: 'arrow', title: 'Arrow', body: '{"from":"a","to":"b"}', placement: null },
  ];
  assert.deepEqual([...pieceRefs(pieces).keys()], ['#1', '#2']);
  assert.equal(
    describeCanvas(pieces),
    '#1 heading: First\n#2 sticky (blue): Second\nArrows: #1 → #2',
  );
  const refs = pieceRefs(pieces);
  assert.match(String(readCanvasOp('{}', refs)), /changes nothing/);
  assert.match(
    String(readCanvasOp('{"add":[{"kind":"sticky","text":"x","in":"#2"}]}', refs)),
    /not a frame/,
  );
  assert.match(String(readCanvasOp('{"change":[{"piece":"#3","text":"x"}]}', refs)), /no piece #3/);
  assert.deepEqual(readCanvasOp('{"change":[{"piece":"2","color":"pink"}]}', refs), {
    add: [],
    change: [{ piece: 'b', color: 'pink' }],
    connect: [],
  });
});

test('new pieces never overlap each other or what is on the canvas, and stay on it', () => {
  const existing: CanvasPiece[] = [
    {
      id: 'f',
      kind: 'frame',
      title: '',
      body: 'Old',
      placement: { x: 48, y: 48, width: 600, height: 300 },
    },
    {
      id: 's',
      kind: 'sticky',
      title: '',
      body: 'in',
      placement: { x: 72, y: 104, width: 168, height: 168 },
    },
  ];
  const adds = [
    { kind: 'sticky' as const, text: 'into old frame', in: 'f' },
    { kind: 'frame' as const, text: 'New' },
    ...Array.from({ length: 7 }, (_, i) => ({ kind: 'sticky' as const, text: `n${i}`, in: '+2' })),
    ...Array.from({ length: 5 }, (_, i) => ({ kind: 'note' as const, text: `loose ${i}` })),
  ];
  const { placements, grow } = layoutAdds(existing, adds);
  const overlap = (a: Placement, b: Placement) =>
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  const grown = grow.get('f') ?? existing[0].placement!;
  const all = [existing[1].placement!, ...placements];
  // Frames hold pieces, so only pieces outside frames are checked against frames.
  const solid = all.filter((_, i) => i === 0 || adds[i - 1].kind !== 'frame');
  for (let i = 0; i < solid.length; i++)
    for (let j = i + 1; j < solid.length; j++)
      assert.ok(!overlap(solid[i], solid[j]), `pieces ${i} and ${j} overlap`);
  assert.ok(grown.y + grown.height >= placements[0].y + placements[0].height, 'the old frame grew');
  for (const p of placements) {
    assert.ok(p.x >= 0 && p.x + p.width <= 4800);
    assert.ok(p.y >= 0 && p.y + p.height <= 3200);
  }
  assert.ok(!overlap(placements[1], grown), 'the new frame is clear of the old one');
});
