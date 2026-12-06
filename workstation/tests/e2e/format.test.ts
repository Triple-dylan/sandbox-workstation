// Text formatting in a real browser against a real server: the shared toolbar changes the text,
// the page's saved Markdown keeps it, and a teammate's editor shows it. Needs `npm run build` first.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { createApp } from '../../server/app.ts';
import { scriptedRuntime } from '../../server/agents/scripted.ts';

const dist = fileURLToPath(new URL('../../dist/', import.meta.url));
let app: Awaited<ReturnType<typeof createApp>>;
let browser: Browser;
let base = '';

before(async () => {
  assert.ok(existsSync(dist), 'Run `npm run build` before the e2e test.');
  app = await createApp({ database: ':memory:', staticDir: dist, runtime: scriptedRuntime });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  browser = await chromium.launch(
    process.env.CHROMIUM_PATH
      ? { executablePath: process.env.CHROMIUM_PATH }
      : process.env.CI
        ? {}
        : { channel: 'chrome' },
  );
});

after(async () => {
  await browser?.close();
  await app?.close();
});

async function join(name: string, startWorkspace?: string): Promise<Page> {
  const page = await (
    await browser.newContext({ viewport: { width: 1440, height: 900 } })
  ).newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', (error) => assert.fail(`page error for ${name}: ${error.message}`));
  await page.goto(base);
  await page.getByPlaceholder('Name').fill(name);
  await page.getByRole('button', { name: 'Continue' }).click();
  if (startWorkspace) {
    await page.getByLabel('Workspace name').fill(startWorkspace);
    await page.getByRole('button', { name: 'Start', exact: true }).click();
  } else await page.getByRole('button', { name: 'Look around my private space first' }).click();
  await page.getByRole('navigation', { name: 'Space', exact: true }).waitFor();
  return page;
}

const until = async (
  check: () => Promise<boolean>,
  what: string,
  more?: () => Promise<unknown>,
) => {
  for (let i = 0; i < 80 && !(await check()); i++) await new Promise((r) => setTimeout(r, 100));
  if (!(await check())) assert.fail(`${what}${more ? `: ${JSON.stringify(await more())}` : ''}`);
};
const open = async (page: Page, name: string) => {
  // The list slides away on a page and back while the pointer is on the thin rail.
  for (let tries = 0; ; tries++) {
    if (await page.locator('.shell.list-hidden').count()) await page.locator('.space-rail').hover();
    try {
      await page.locator('.sidebar .list-row', { hasText: name }).first().click({ timeout: 2000 });
      return;
    } catch (error) {
      if (tries > 3) throw error;
    }
  }
};
/** Selects `word` inside the first element matching `within`. */
const choose = (page: Page, within: string, word: string) =>
  page.evaluate(
    ([within, word]) => {
      const host = document.querySelector(within)!;
      const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const at = n.textContent!.indexOf(word);
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(n, at);
        range.setEnd(n, at + word.length);
        (host.closest('[contenteditable]') ?? host).dispatchEvent(new FocusEvent('focus'));
        (host as HTMLElement).focus();
        getSelection()!.removeAllRanges();
        getSelection()!.addRange(range);
        return;
      }
      throw new Error(`no ${word}`);
    },
    [within, word] as const,
  );

test('a document: the toolbar formats text, the Markdown keeps it, a teammate sees it', async () => {
  const ana = await join('Ana', 'Studio');
  const me = (await app.store.profiles()).find((p) => p.name === 'Ana')!;
  let studio = '';
  for (const id of await app.store.memberSpaces(me.id))
    if ((await app.store.space(id))?.name === 'Studio') studio = id;
  const doc = await app.store.createResource(me.id, {
    spaceId: studio,
    kind: 'doc',
    title: 'Plan',
    body: [
      '<div align="center">',
      '',
      '# Plan',
      '',
      '</div>',
      '',
      'Ship <span style="color: red">soon</span> and <mark>tell</mark> people. Then rest.',
      '',
      '- Customers want onboarding',
      '- Second',
    ].join('\n'),
  });
  await open(ana, 'Plan');
  const text = ana.locator('.doc .tiptap');
  // What was saved shows formatted.
  await text.locator('h1[style*="text-align: center"]', { hasText: 'Plan' }).waitFor();
  await text.locator('span[data-color="red"]', { hasText: 'soon' }).waitFor();
  await text.locator('mark', { hasText: 'tell' }).waitFor();

  const bar = ana.getByRole('group', { name: 'Formatting' });
  const body = async () => (await app.store.resource(doc.id))!.body;
  await choose(ana, '.doc .tiptap p', 'rest');
  await bar.getByRole('button', { name: 'Underline (⌘U)' }).click();
  await bar.getByRole('button', { name: 'Colour and highlight' }).click();
  await ana.getByRole('button', { name: 'Blue text' }).click();
  await bar.getByRole('button', { name: 'Text size' }).click();
  await ana.getByRole('menuitemradio', { name: 'Large' }).click();
  await bar.getByRole('button', { name: 'Centre' }).click();
  await until(
    async () =>
      (await body()).includes(
        '<div align="center">\n\nShip <span style="color: red">soon</span> and <mark>tell</mark> people. Then <span style="color: blue; font-size: large"><u>rest</u></span>.\n\n</div>',
      ) ||
      (await body()).includes('<u><span style="color: blue; font-size: large">rest</span></u>'),
    'the formatting is saved in the Markdown',
    body,
  );
  assert.match(await body(), /^<div align="center">\n\n# Plan\n\n/);

  // A link, from the link box.
  await choose(ana, '.doc .tiptap p', 'people');
  await bar.getByRole('button', { name: 'Link' }).click();
  await ana.getByLabel('Link address').fill('example.com/people');
  await ana.getByLabel('Link address').press('Enter');
  await until(
    async () => (await body()).includes('[people](https://example.com/people)'),
    'the link is saved',
    body,
  );

  // Italic ending a list item keeps the whole item (a Markdown writer once cut its first letters).
  await choose(ana, '.doc .tiptap li', 'onboarding');
  await bar.getByRole('button', { name: 'Italic (⌘I)' }).click();
  await until(
    async () => (await body()).includes('- Customers want *onboarding*\n- Second'),
    'the list item is saved whole',
    body,
  );

  // A teammate opening it sees the same formatting.
  const ben = await join('Ben');
  const benId = (await app.store.profiles()).find((p) => p.name === 'Ben')!.id;
  await app.store.addMember(me.id, studio, benId);
  await ben
    .getByRole('navigation', { name: 'Spaces' })
    .getByRole('button', { name: /^Studio/ })
    .click({ timeout: 10000 });
  // A space opens on its most recent page, here Plan.
  if (!(await ben.locator('.sidebar .list-row[aria-current="page"]', { hasText: 'Plan' }).count()))
    await open(ben, 'Plan');
  const theirs = ben.locator('.doc .tiptap');
  await theirs.locator('u', { hasText: 'rest' }).waitFor();
  await theirs.locator('[data-color="blue"][data-size="large"]').waitFor();
  await theirs.locator('a[href="https://example.com/people"]').waitFor();
  await theirs.locator('p[style*="text-align: center"]').waitFor();
});

/** Puts the caret right after `word` inside the first element matching `within`. */
const caretAfter = (page: Page, within: string, word: string) =>
  page.evaluate(
    ([within, word]) => {
      const host = document.querySelector(within)!;
      const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const at = n.textContent!.indexOf(word);
        if (at < 0) continue;
        (host as HTMLElement).focus();
        getSelection()!.collapse(n, at + word.length);
        return;
      }
      throw new Error(`no ${word}`);
    },
    [within, word] as const,
  );

test('a deck: slide text takes the same formatting and two people type in it at once', async () => {
  const cleo = await join('Cleo', 'Deck room');
  const me = (await app.store.profiles()).find((p) => p.name === 'Cleo')!;
  let room = '';
  for (const id of await app.store.memberSpaces(me.id))
    if ((await app.store.space(id))?.name === 'Deck room') room = id;
  const deck = await app.store.createResource(me.id, {
    spaceId: room,
    kind: 'deck',
    title: 'Pitch',
    body: JSON.stringify({ slides: [{ title: 'One', body: 'Alpha beta gamma' }] }),
  });
  const slides = async () =>
    (JSON.parse((await app.store.resource(deck.id))!.body) as { slides: { body: string }[] })
      .slides;
  await open(cleo, 'Pitch');
  // The saved slide shows read-only until its live text arrives; work in the live one.
  const text = '.slide .tiptap[contenteditable="true"]';
  await cleo.locator(text, { hasText: 'Alpha beta gamma' }).waitFor();
  const bar = cleo.getByRole('toolbar', { name: 'Slide text' });
  await choose(cleo, text, 'beta');
  await bar.getByRole('button', { name: 'Underline (⌘U)' }).click();
  await bar.getByRole('button', { name: 'Colour and highlight' }).click();
  await cleo.getByRole('button', { name: 'Red text' }).click();
  await until(
    async () =>
      /Alpha (<u><span style="color: red">beta<\/span><\/u>|<span style="color: red"><u>beta<\/u><\/span>) gamma/.test(
        (await slides())[0].body,
      ),
    'the slide keeps the formatting',
    slides,
  );

  // A teammate on the same slide sees it, and both type at once.
  const dev = await join('Dev');
  const devId = (await app.store.profiles()).find((p) => p.name === 'Dev')!.id;
  await app.store.addMember(me.id, room, devId);
  await dev
    .getByRole('navigation', { name: 'Spaces' })
    .getByRole('button', { name: /^Deck room/ })
    .click({ timeout: 10000 });
  if (!(await dev.locator('.sidebar .list-row[aria-current="page"]', { hasText: 'Pitch' }).count()))
    await open(dev, 'Pitch');
  await dev.locator(`${text} u [data-color="red"], ${text} [data-color="red"] u`).first().waitFor();

  await caretAfter(cleo, text, 'Alpha');
  await caretAfter(dev, text, 'gamma');
  await dev.keyboard.type(' delta');
  await cleo.locator(text, { hasText: 'gamma delta' }).waitFor();
  // Cleo's caret stayed after "Alpha" while Dev's words arrived.
  await cleo.keyboard.type('!');
  await until(
    async () => /^Alpha! .*beta.* gamma delta$/.test((await slides())[0].body),
    'both people keep their typing',
    slides,
  );
  await dev.locator(text, { hasText: 'Alpha! beta gamma delta' }).waitFor();

  // Presenting draws the same formatting.
  await cleo.getByRole('button', { name: 'Present' }).click();
  await cleo.locator('.present-slide u', { hasText: 'beta' }).waitFor();
  await cleo.locator('.present-slide [data-color="red"]', { hasText: 'beta' }).waitFor();
});

test('a canvas: stickies show formatted text and edit with the same toolbar', async () => {
  const eve = await join('Eve', 'Board room');
  const me = (await app.store.profiles()).find((p) => p.name === 'Eve')!;
  let room = '';
  for (const id of await app.store.memberSpaces(me.id))
    if ((await app.store.space(id))?.name === 'Board room') room = id;
  const board = await app.store.createResource(me.id, {
    spaceId: room,
    kind: 'canvas',
    title: 'Launch wall',
    body: '',
  });
  const sticky = await app.store.createResource(me.id, {
    spaceId: room,
    parentId: board.id,
    kind: 'sticky',
    body: '**Risks**\n\n- <span style="color: red">Pricing</span> page late\n- <u>Docs</u> need review',
    placement: { x: 80, y: 80, width: 220, height: 168 },
  });
  await open(eve, 'Launch wall');
  const piece = eve.locator('.piece', { hasText: 'Pricing' });
  await piece.locator('.piece-text [data-color="red"]', { hasText: 'Pricing' }).waitFor();
  await piece.locator('.piece-text u', { hasText: 'Docs' }).waitFor();

  await piece.dblclick();
  const bar = eve.getByRole('toolbar', { name: 'Text formatting' });
  await bar.waitFor();
  await choose(eve, '.piece-edit .tiptap li', 'late');
  await bar.getByRole('button', { name: 'Bold (⌘B)' }).click();
  await bar.getByRole('button', { name: 'Colour and highlight' }).click();
  await eve.getByRole('button', { name: 'Yellow highlight' }).click();
  await eve.locator('.piece-edit .tiptap').press('Escape');
  const body = async () => (await app.store.resource(sticky.id))!.body;
  await until(
    async () => /page (\*\*<mark>late<\/mark>\*\*|<mark>\*\*late\*\*<\/mark>)\n/.test(await body()),
    'the sticky keeps the formatting',
    body,
  );
  await piece.locator('.piece-text mark strong, .piece-text strong mark').first().waitFor();
});

test('a project page: what it is for takes the same formatting', async () => {
  const fay = await join('Fay', 'Garden club');
  const me = (await app.store.profiles()).find((p) => p.name === 'Fay')!;
  let club = '';
  for (const id of await app.store.memberSpaces(me.id))
    if ((await app.store.space(id))?.name === 'Garden club') club = id;
  const project = await app.store.createResource(me.id, {
    spaceId: club,
    kind: 'project',
    title: 'Spring beds',
    body: 'Beds planted by <span style="color: green">May</span>.',
  });
  await open(fay, 'Spring beds');
  const about = '.project-about .tiptap';
  await fay.locator(`${about} [data-color="green"]`, { hasText: 'May' }).waitFor();
  await choose(fay, about, 'planted');
  const bar = fay.getByRole('toolbar', { name: 'Text formatting' });
  await bar.getByRole('button', { name: 'Underline (⌘U)' }).click();
  await fay.getByPlaceholder('Add an initiative for the whole space').click();
  const body = async () => (await app.store.resource(project.id))!.body;
  await until(
    async () => (await body()) === 'Beds <u>planted</u> by <span style="color: green">May</span>.',
    'the description keeps the formatting',
    body,
  );
});
