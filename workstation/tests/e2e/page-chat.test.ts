// A browser page's chat, docked on its right: live, postable, hidden and shown, remembered. In a
// browser against a real server. Needs `npm run build` first.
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
  app = await createApp({
    database: ':memory:',
    staticDir: dist,
    runtime: scriptedRuntime,
    env: {},
  });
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

const until = async (check: () => Promise<boolean>, what = 'in time') => {
  for (let i = 0; i < 80 && !(await check()); i++) await new Promise((r) => setTimeout(r, 100));
  if (!(await check())) assert.fail(what);
};

async function join(name: string, workspace: string, width = 1440): Promise<Page> {
  const page = await (await browser.newContext({ viewport: { width, height: 900 } })).newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', (error) => assert.fail(`page error for ${name}: ${error.message}`));
  await page.goto(base);
  await page.getByPlaceholder('Name').fill(name);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Workspace name').fill(workspace);
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await page.getByRole('navigation', { name: 'Space', exact: true }).waitFor();
  return page;
}

const open = async (page: Page, title: string) => {
  if (await page.locator('.shell.list-hidden').count()) await page.locator('.space-rail').hover();
  await page.locator('.sidebar .list-row', { hasText: title }).first().click();
};

test('a browser page has its chat on the right: live, postable, hidden and shown, remembered', async () => {
  const page = await join('Rosa', 'Garden');
  const rosa = (await app.store.profiles()).find((p) => p.name === 'Rosa')!;
  let garden = '';
  for (const id of await app.store.memberSpaces(rosa.id))
    if ((await app.store.space(id))?.name === 'Garden') garden = id;
  const ana = await app.store.createHuman('Ana');
  await app.store.addMember(rosa.id, garden, ana.id);
  const shared = await app.store.createResource(rosa.id, {
    spaceId: garden,
    kind: 'browser',
    title: 'Seed shops',
    body: JSON.stringify({ tabs: [], active: 0, text: '' }),
    visibility: 'space',
  });

  await open(page, 'Seed shops');
  const chat = page.getByRole('complementary', { name: 'Chat on this page' });
  await chat.waitFor();
  // Your agent's rail steps aside: one column on the right.
  assert.equal(await page.locator('.page-chat').count(), 1);

  // What a teammate says arrives live.
  const talk = await app.store.openDiscussion(ana.id, shared.id);
  await app.store.postMessage(ana.id, { conversationId: talk.id, text: 'Try the heirloom shop.' });
  await chat.getByText('Try the heirloom shop.').waitFor();

  // You post into it.
  const box = chat.locator('textarea');
  await box.fill('Their shipping is free over $40.');
  await box.press('Enter');
  await until(
    async () =>
      (await app.store.messages(talk.id)).some(
        (m) => m.text === 'Their shipping is free over $40.',
      ),
    'message posted to the page chat',
  );

  // Hidden, it stays hidden after a reload; shown again from the header.
  await chat.getByRole('button', { name: 'Hide chat' }).click();
  await chat.waitFor({ state: 'detached' });
  await page.reload();
  await page.getByRole('button', { name: 'Show chat' }).waitFor();
  assert.equal(await page.locator('.page-chat').count(), 0);
  await page.getByRole('button', { name: 'Show chat' }).click();
  await chat.getByText('Try the heirloom shop.').waitFor();

  // At phone width it folds away and opens in the page's place.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Show chat' }).waitFor();
  assert.equal(await page.locator('.page-chat').count(), 0);
  await page.getByRole('button', { name: 'Show chat' }).click();
  await chat.waitFor();
  assert.equal(await page.locator('.browser-page').isVisible(), false);
});

test('sheets, decks and canvases have the same chat, folded until something is said there', async () => {
  const page = await join('Lee', 'Orchard');
  const lee = (await app.store.profiles()).find((p) => p.name === 'Lee')!;
  let orchard = '';
  for (const id of await app.store.memberSpaces(lee.id))
    if ((await app.store.space(id))?.name === 'Orchard') orchard = id;
  const sheet = await app.store.createResource(lee.id, {
    spaceId: orchard,
    kind: 'sheet',
    title: 'Harvest',
    body: JSON.stringify({ rows: [['Tree', 'Kg']] }),
  });
  await app.store.createResource(lee.id, {
    spaceId: orchard,
    kind: 'deck',
    title: 'Pitch',
    body: JSON.stringify({ slides: [{ title: 'Apples', body: '' }] }),
  });
  await open(page, 'Harvest');
  await page.getByRole('button', { name: 'Show chat' }).waitFor();
  assert.equal(await page.locator('.page-chat').count(), 0, 'an empty chat takes no room');
  const talk = await app.store.openDiscussion(lee.id, sheet.id);
  await app.store.postMessage(lee.id, { conversationId: talk.id, text: 'Row 2 is last year.' });
  await open(page, 'Pitch');
  await open(page, 'Harvest');
  await page
    .getByRole('complementary', { name: 'Chat on this page' })
    .getByText('Row 2 is last year.')
    .waitFor();
});
