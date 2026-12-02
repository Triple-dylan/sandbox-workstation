import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import { SandboxClient } from '../sync/client.ts';
import { describe, syncOnce, writeConfig } from '../sync/sync.ts';
import {
  formatFile,
  frontFields,
  mergeFields,
  parseFile,
  replaceFront,
  withFields,
} from '../sync/files.ts';

const opened: Awaited<ReturnType<typeof createApp>>[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function setup(options: { edit?: boolean; folder?: boolean } = {}) {
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
  });
  opened.push(app);
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const { store, seats } = app;
  const dylan = await store.createHuman('Dylan');
  const maya = await store.createHuman('Maya');
  const well = await store.createProject(dylan.id, 'Well');
  await store.addMember(dylan.id, well.id, maya.id);
  const { seat, token } = await seats.create(dylan.id, { name: 'Mimir', spaceId: well.id });
  if (options.edit !== false) await seats.setDirectEdits(dylan.id, seat.agent.id, true);
  const root = await store.createFolder(dylan.id, { spaceId: well.id, title: 'Well' });
  const dir = await mkdtemp(join(tmpdir(), 'sync-test-'));
  dirs.push(dir);
  await writeConfig(dir, {
    url,
    spaceId: well.id,
    folderId: options.folder === false ? null : root.id,
    visibility: 'space',
    ignore: [],
  });
  const sync = (client?: SandboxClient) => syncOnce(dir, token.token, { client });
  const file = (path: string) => readFile(join(dir, path), 'utf8');
  const put = async (path: string, text: string) => {
    await mkdir(join(dir, path, '..'), { recursive: true });
    await writeFile(join(dir, path), text);
  };
  const doc = (title: string, body: string, parentId: string | null = root.id) =>
    store.createResource(dylan.id, { spaceId: well.id, kind: 'doc', title, body, parentId });
  const pagesIn = async (parentId: string | null) =>
    (await store.readableResources(dylan.id, well.id)).filter(
      (r) => r.parentId === parentId && r.kind === 'doc' && !r.archived,
    );
  return {
    app,
    url,
    store,
    seats,
    dylan,
    maya,
    well,
    seat,
    token,
    root,
    dir,
    sync,
    file,
    put,
    doc,
    pagesIn,
  };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

test('sync files: front matter stays in the file and a first heading is the title', () => {
  const parsed = parseFile('---\ntags: [family]\n---\n\n# Samye Henry\n\nGrandma.\r\n\n');
  assert.deepEqual(parsed, {
    front: '---\ntags: [family]\n---\n',
    title: 'Samye Henry',
    body: 'Grandma.',
  });
  assert.equal(
    formatFile(parsed.front, 'Samye', 'Grandma.'),
    '---\ntags: [family]\n---\n# Samye\n\nGrandma.\n',
  );
  assert.deepEqual(parseFile('Just text\n'), { front: '', title: null, body: 'Just text' });
  assert.equal(parseFile('## Not a title\nx').title, null);
});

test('sync: pages come down as files by folder, and files go up as pages', async () => {
  const { store, dylan, well, root, seat, sync, file, put, doc, pagesIn } = await setup();
  const people = await store.createFolder(dylan.id, {
    spaceId: well.id,
    title: 'People',
    parentId: root.id,
  });
  await doc('Lucas', 'Brother. Runs RETS.ai.', people.id);
  await doc('Plan', '- Ship sync');
  await doc('Outside the folder', 'not synced', null);
  await store.createResource(dylan.id, {
    spaceId: well.id,
    kind: 'sheet',
    title: 'Budget',
    body: '{"rows":[]}',
    parentId: root.id,
  });

  const first = await sync();
  assert.deepEqual(first.pulled.sort(), ['People/Lucas.md', 'Plan.md']);
  assert.match(first.notes.join(' '), /stay in Sandbox only/);
  assert.equal(await file('People/Lucas.md'), '# Lucas\n\nBrother. Runs RETS.ai.\n');
  assert.equal(describe(await sync()), 'Already in step.');

  // Edits and new files go up as the seat, new directories as folders.
  await put('People/Lucas.md', '# Lucas Dahl\n\nBrother. Runs RETS.ai with Dylan.\n');
  await put('Ideas/Graph orbits.md', '---\nstatus: idea\n---\n# Orbits\n\nAgents orbit pages.\n');
  const second = await sync();
  assert.deepEqual(second.pushed, ['People/Lucas.md']);
  assert.deepEqual(second.created, ['Ideas/Graph orbits.md']);
  const lucas = (await pagesIn(people.id))[0];
  assert.equal(lucas.title, 'Lucas Dahl');
  assert.equal(lucas.body, 'Brother. Runs RETS.ai with Dylan.');
  assert.equal(lucas.updatedBy, seat.agent.id);
  const ideas = (await store.readableResources(dylan.id, well.id)).find(
    (r) => r.title === 'Ideas',
  )!;
  assert.equal(ideas.kind, 'folder');
  assert.equal(ideas.parentId, root.id);
  const orbits = (await pagesIn(ideas.id))[0];
  assert.equal(orbits.title, 'Orbits');
  assert.equal(orbits.body, 'Agents orbit pages.');

  // A Sandbox edit comes down, and the file keeps its front matter.
  await store.updateResource(dylan.id, orbits.id, { body: 'Agents orbit the pages they read.' });
  assert.deepEqual((await sync()).pulled, ['Ideas/Graph orbits.md']);
  assert.equal(
    await file('Ideas/Graph orbits.md'),
    '---\nstatus: idea\n---\n# Orbits\n\nAgents orbit the pages they read.\n',
  );
  assert.equal(describe(await sync()), 'Already in step.');
});

test('sync: a doc changed on both sides is merged, and clashing lines wait for a person', async () => {
  const { store, dylan, sync, file, put, doc } = await setup();
  const page = await doc('Notes', 'one\ntwo\nthree\nfour\nfive');
  await sync();
  await put('Notes.md', '# Notes\n\nONE\ntwo\nthree\nfour\nfive\n');
  await tick();
  await store.updateResource(dylan.id, page.id, { body: 'one\ntwo\nthree\nfour\nFIVE' });
  const merged = await sync();
  assert.deepEqual(merged.conflicts, []);
  assert.equal(await file('Notes.md'), '# Notes\n\nONE\ntwo\nthree\nfour\nFIVE\n');
  assert.equal((await store.resource(page.id))!.body, 'ONE\ntwo\nthree\nfour\nFIVE');

  await put('Notes.md', '# Notes\n\nONE\ntwo\nthree (file)\nfour\nFIVE\n');
  await tick();
  await store.updateResource(dylan.id, page.id, { body: 'ONE\ntwo\nthree (Sandbox)\nfour\nFIVE' });
  const clash = await sync();
  assert.deepEqual(clash.conflicts, ['Notes.md']);
  const marked = await file('Notes.md');
  assert.match(
    marked,
    /<<<<<<< yours\nthree \(file\)\n=======\nthree \(Sandbox\)\n>>>>>>> Sandbox/,
  );
  // Nothing goes up while the markers are there.
  assert.deepEqual((await sync()).conflicts, ['Notes.md (still to settle)']);
  assert.equal((await store.resource(page.id))!.body, 'ONE\ntwo\nthree (Sandbox)\nfour\nFIVE');

  await put('Notes.md', '# Notes\n\nONE\ntwo\nthree (both)\nfour\nFIVE\n');
  assert.deepEqual((await sync()).pushed, ['Notes.md']);
  assert.equal((await store.resource(page.id))!.body, 'ONE\ntwo\nthree (both)\nfour\nFIVE');
});

test('sync: an edit that meets a newer save is merged with it, not written over it', async () => {
  const { url, store, dylan, token, sync, file, put, doc } = await setup();
  const page = await doc('Log', 'a\nb\nc\nd');
  await sync();
  await put('Log.md', '# Log\n\nA\nb\nc\nd\n');
  // Someone saves in Sandbox just before the sync's edit lands.
  const client = new SandboxClient(url, token.token);
  const edit = client.editPage.bind(client);
  let once = true;
  client.editPage = async (id, input) => {
    if (once && input.body) {
      once = false;
      await tick();
      await store.updateResource(dylan.id, page.id, { body: 'a\nb\nc\nD' });
    }
    return edit(id, input);
  };
  const report = await sync(client);
  assert.deepEqual(report.pushed, ['Log.md']);
  assert.equal((await store.resource(page.id))!.body, 'A\nb\nc\nD');
  assert.equal(await file('Log.md'), '# Log\n\nA\nb\nc\nD\n');
});

test('sync: moves, renames and deletes follow both ways', async () => {
  const { store, dylan, well, root, sync, file, doc, dir, pagesIn } = await setup();
  const people = await store.createFolder(dylan.id, {
    spaceId: well.id,
    title: 'People',
    parentId: root.id,
  });
  const samye = await doc('Samye', 'Grandma.');
  const rachel = await doc('Rachel', 'Partner.', people.id);
  const gone = await doc('Old idea', 'Scrap.');
  await sync();

  // Moved on disk: the page moves into the folder.
  await rename(join(dir, 'Samye.md'), join(dir, 'People', 'Samye.md'));
  const moved = await sync();
  assert.deepEqual(moved.moved, ['Samye.md → People/Samye.md']);
  assert.equal((await store.resource(samye.id))!.parentId, people.id);

  // Moved and renamed in Sandbox: the file and the folder's directory follow.
  await store.updateResource(dylan.id, rachel.id, { parentId: root.id });
  await store.updateResource(dylan.id, people.id, { title: 'Family' });
  const followed = await sync();
  assert.ok(existsSync(join(dir, 'Rachel.md')));
  assert.ok(existsSync(join(dir, 'Family', 'Samye.md')));
  assert.ok(!existsSync(join(dir, 'People')));
  assert.deepEqual(followed.pushed, []);

  // Deleted on disk: archived in Sandbox. Archived in Sandbox: removed on disk.
  await rm(join(dir, 'Old idea.md'));
  assert.deepEqual((await sync()).archived, ['Old idea.md']);
  assert.equal((await store.resource(gone.id))!.archived, true);
  await store.updateResource(dylan.id, rachel.id, { archived: true });
  assert.deepEqual((await sync()).removed, ['Rachel.md']);
  assert.ok(!existsSync(join(dir, 'Rachel.md')));
  assert.equal((await pagesIn(root.id)).length, 0);
  assert.equal(await file('Family/Samye.md'), '# Samye\n\nGrandma.\n');
  assert.equal(describe(await sync()), 'Already in step.');
});

test('sync: a file and a page of the same name are linked the first time, not doubled', async () => {
  const { sync, put, doc, pagesIn, root, file } = await setup();
  await doc('Same', 'Identical text.');
  await doc('Differs', 'Sandbox text.');
  await put('Same.md', '# Same\n\nIdentical text.\n');
  await put('Differs.md', 'File text.\n');
  const report = await sync();
  assert.deepEqual(report.created, []);
  assert.deepEqual(report.conflicts, ['Differs.md']);
  assert.equal((await pagesIn(root.id)).length, 2);
  assert.match(
    await file('Differs.md'),
    /<<<<<<< yours\nFile text\.\n=======\nSandbox text\.\n>>>>>>> Sandbox/,
  );
});

test('sync: without edit access, edits and new files are suggested once and wait', async () => {
  const { store, maya, dylan, well, sync, put, doc, dir } = await setup({ edit: false });
  const page = await doc('Rules', 'Be kind.');
  await sync();
  await put('Rules.md', '# Rules\n\nBe kind. Be brief.\n');
  await put('New.md', '# New\n\nA new page.\n');
  const first = await sync();
  assert.deepEqual(first.suggested.sort(), ['New.md', 'Rules.md']);
  assert.equal((await store.resource(page.id))!.body, 'Be kind.');
  const second = await sync();
  assert.deepEqual(second.suggested, ['Rules.md (still waiting for a person)']);
  assert.deepEqual(second.created, []);

  // A person accepts both: the page changes and the new doc is linked to its file, not doubled.
  const state = JSON.parse(await readFile(join(dir, '.sandbox', 'state.json'), 'utf8'));
  await store.decideApproval(maya.id, state.pages[page.id].suggestion, 'approved');
  await store.decideApproval(maya.id, state.pending['New.md'].suggestionId, 'approved');
  await sync();
  assert.equal(describe(await sync()), 'Already in step.');
  assert.equal((await store.resource(page.id))!.body, 'Be kind. Be brief.');
  const named = (await store.readableResources(dylan.id, well.id)).filter((r) => r.title === 'New');
  assert.equal(named.length, 1);
});

test('sync: with no folder chosen, the whole workspace is mirrored', async () => {
  const { sync, doc, file, put, store, dylan, well } = await setup({ folder: false });
  await doc('Inside', 'In the Well folder.');
  await doc('Top', 'At the top.', null);
  const report = await sync();
  // The workspace's About page comes too; Sandbox keeps it, so edits to it stay here.
  assert.deepEqual(report.pulled.sort(), ['About Well.md', 'Top.md', 'Well/Inside.md']);
  await put('About Well.md', '# About Well\n\nMine now.\n');
  assert.match((await sync()).notes.join(' '), /kept by Sandbox/);
  assert.deepEqual((await sync()).notes, []);
  assert.equal(await file('Top.md'), '# Top\n\nAt the top.\n');
  await put('Loose.md', 'No heading here.\n');
  assert.deepEqual((await sync()).created, ['Loose.md']);
  const loose = (await store.readableResources(dylan.id, well.id)).find(
    (r) => r.title === 'Loose',
  )!;
  assert.equal(loose.parentId, null);
  assert.equal(loose.body, 'No heading here.');
});

test('sync: new pages can come down as unique slugs with a header, for a knowledge base', async () => {
  const { url, well, root, dir, sync, file, put, doc } = await setup();
  await writeConfig(dir, {
    url,
    spaceId: well.id,
    folderId: root.id,
    visibility: 'space',
    ignore: [],
    names: 'slug',
    header: 'title: {title}\ntype: note\nupdated: {date}\nprivacy: private',
  });
  await put('people/gift-ideas.md', '---\ntitle: Gift ideas\n---\n# Gift ideas\n\nSocks.\n');
  await sync();
  await doc('Gift Ideas', 'Books.');
  await doc("Mimir's Well: how it works", 'Read [[index]].');
  const report = await sync();
  const today = new Date().toISOString().slice(0, 10);
  // A slug another file already has, in any directory, gets a number.
  assert.deepEqual(report.pulled.sort(), ['gift-ideas-2.md', 'mimirs-well-how-it-works.md']);
  assert.equal(
    await file('mimirs-well-how-it-works.md'),
    `---\ntitle: "Mimir's Well: how it works"\ntype: note\nupdated: ${today}\nprivacy: private\n---\n# Mimir's Well: how it works\n\nRead [[index]].\n`,
  );
  assert.match(await file('gift-ideas-2.md'), /^---\ntitle: Gift Ideas\n/);
  // The header stays in the file through edits from either side.
  await put(
    'gift-ideas-2.md',
    (await file('gift-ideas-2.md')).replace('Books.', 'Books and socks.'),
  );
  assert.deepEqual((await sync()).pushed, ['gift-ideas-2.md']);
  assert.match(
    await file('gift-ideas-2.md'),
    /^---\ntitle: Gift Ideas\n[\s\S]*Books and socks\.\n$/,
  );
});

test('sync: Obsidian [[links]] survive a save in the editor, which escapes their brackets', async () => {
  const { sync, file, put, store, dylan, pagesIn, root } = await setup();
  await put('Dylan.md', '# Dylan\n\nSee [[mimir]] and [[my-quant|My Quant]].\n');
  assert.deepEqual((await sync()).created, ['Dylan.md']);
  const [page] = await pagesIn(root.id);
  // What the editor saves when someone types a word after the links.
  await store.updateResource(dylan.id, page.id, {
    body: 'See \\[\\[mimir\\]\\] and \\[\\[my-quant|My Quant\\]\\]. Agents too.',
  });
  assert.deepEqual((await sync()).pulled, ['Dylan.md']);
  assert.equal(
    await file('Dylan.md'),
    '# Dylan\n\nSee [[mimir]] and [[my-quant|My Quant]]. Agents too.\n',
  );
  assert.equal(describe(await sync()), 'Already in step.');
});

test('sync files: plain front matter reads as fields and is rewritten line by line', () => {
  const front = '---\ntitle: "Lucas: brother"\ntype: person\ntags: [family, rets]\n---\n';
  assert.deepEqual(frontFields(front), [
    ['title', '"Lucas: brother"'],
    ['type', 'person'],
    ['tags', '[family, rets]'],
  ]);
  assert.deepEqual(frontFields(''), []);
  // Nested values or lists over several lines aren't fields: that front matter stays in the file.
  assert.equal(frontFields('---\ntags:\n  - family\n---\n'), null);
  assert.equal(frontFields('---\na: 1\na: 2\n---\n'), null);
  assert.equal(
    withFields(front, [
      ['title', '"Lucas: brother"'],
      ['tags', '[family]'],
      ['status', 'away'],
    ]),
    '---\ntitle: "Lucas: brother"\ntags: [family]\nstatus: away\n---\n',
  );
  assert.equal(withFields(front, []), '');
  assert.equal(withFields('', [['a', '1']]), '---\na: 1\n---\n');
  assert.equal(
    replaceFront('---\na: 1\n---\n# T\n\nx\n', '---\nb: 2\n---\n'),
    '---\nb: 2\n---\n# T\n\nx\n',
  );
  assert.equal(replaceFront('---\na: 1\n---\n\nx\n', ''), 'x\n');
  // Each side's changes are kept; where both changed one field, Sandbox's wins.
  assert.deepEqual(
    mergeFields(
      [
        ['a', '1'],
        ['b', '1'],
        ['c', '1'],
        ['d', '1'],
      ],
      [
        ['a', '2'],
        ['b', '1'],
        ['c', '2'],
        ['e', '1'],
      ],
      [
        ['a', '1'],
        ['b', '3'],
        ['c', '3'],
        ['d', '1'],
        ['f', '1'],
      ],
    ),
    {
      merged: [
        ['a', '2'],
        ['b', '3'],
        ['c', '3'],
        ['e', '1'],
        ['f', '1'],
      ],
      clash: ['c'],
    },
  );
});

test('sync: with fields on, front matter and page fields stay in step both ways', async () => {
  const { url, well, root, dir, sync, file, put, doc, store, dylan, pagesIn } = await setup();
  await writeConfig(dir, {
    url,
    spaceId: well.id,
    folderId: root.id,
    visibility: 'space',
    ignore: [],
    names: 'slug',
    header: 'title: {title}\ntype: note',
    fields: true,
  });
  await put(
    'people/lucas.md',
    '---\ntitle: Lucas\ntype: person\nstatus: active\n---\n# Lucas\n\nBrother.\n',
  );
  await put('odd.md', '---\ntags:\n  - a\n---\n# Odd\n\nNested header.\n');
  assert.deepEqual((await sync()).created.sort(), ['odd.md', 'people/lucas.md']);
  const byTitle = async (title: string) =>
    (await store.readableResources(dylan.id, well.id)).find((r) => r.title === title)!;
  const lucas = await byTitle('Lucas');
  assert.equal(lucas.name, 'lucas');
  assert.deepEqual(lucas.fields, [
    ['title', 'Lucas'],
    ['type', 'person'],
    ['status', 'active'],
  ]);
  // A header that isn't plain name: value lines stays in the file only; the name still goes.
  const odd = await byTitle('Odd');
  assert.equal(odd.name, 'odd');
  assert.equal(odd.fields, undefined);
  assert.equal(describe(await sync()), 'Already in step.');

  // Changed on both sides, different fields: both changes kept, everywhere.
  await store.updateResource(dylan.id, lucas.id, {
    fields: [
      ['title', 'Lucas'],
      ['type', 'person'],
      ['status', 'away'],
    ],
  });
  await put(
    'people/lucas.md',
    (await file('people/lucas.md')).replace('type: person', 'type: family'),
  );
  await sync();
  assert.equal(
    await file('people/lucas.md'),
    '---\ntitle: Lucas\ntype: family\nstatus: away\n---\n# Lucas\n\nBrother.\n',
  );
  assert.deepEqual((await store.resource(lucas.id))!.fields, [
    ['title', 'Lucas'],
    ['type', 'family'],
    ['status', 'away'],
  ]);
  assert.equal(describe(await sync()), 'Already in step.');

  // Both changed the same field: Sandbox's value kept, and said so.
  await store.updateResource(dylan.id, lucas.id, {
    fields: [
      ['title', 'Lucas'],
      ['type', 'brother'],
      ['status', 'away'],
    ],
  });
  await put(
    'people/lucas.md',
    (await file('people/lucas.md')).replace('type: family', 'type: kin'),
  );
  assert.match((await sync()).notes.join(' '), /type changed on both sides/);
  assert.match(await file('people/lucas.md'), /type: brother/);

  // A page made in Sandbox comes down with the header and its fields, and gets its file's name.
  const plan = await doc('Launch plan', 'Ship it.');
  await store.updateResource(dylan.id, plan.id, { fields: [['status', 'draft']] });
  await sync();
  assert.equal(
    await file('launch-plan.md'),
    '---\ntitle: Launch plan\ntype: note\nstatus: draft\n---\n# Launch plan\n\nShip it.\n',
  );
  const after = (await store.resource(plan.id))!;
  assert.equal(after.name, 'launch-plan');
  assert.deepEqual(after.fields, [
    ['title', 'Launch plan'],
    ['type', 'note'],
    ['status', 'draft'],
  ]);
  // Renamed on disk: the link name follows.
  await rename(join(dir, 'launch-plan.md'), join(dir, 'plan.md'));
  await sync();
  assert.equal((await store.resource(plan.id))!.name, 'plan');
  assert.equal(describe(await sync()), 'Already in step.');
  assert.equal((await pagesIn(root.id)).length, 2, 'odd and plan; lucas is in people');
});

test('sync: fields without edit access are said once, not sent every run', async () => {
  const { url, well, root, dir, sync, put, doc, seats, dylan, seat } = await setup();
  await writeConfig(dir, {
    url,
    spaceId: well.id,
    folderId: root.id,
    visibility: 'space',
    ignore: [],
    fields: true,
  });
  await doc('Rules', 'Be kind.');
  await sync();
  await seats.setDirectEdits(dylan.id, seat.agent.id, false);
  await put('Rules.md', '---\nstatus: draft\n---\n# Rules\n\nBe kind.\n');
  assert.match((await sync()).notes.join(' '), /name or fields/);
  assert.equal(describe(await sync()), 'Already in step.');
});
