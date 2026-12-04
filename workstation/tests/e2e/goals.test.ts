// Goals on a page, in a browser against a real server. Needs `npm run build` first.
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

async function join(name: string, startWorkspace: string): Promise<Page> {
  const page = await (
    await browser.newContext({ viewport: { width: 1440, height: 900 } })
  ).newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', (error) => assert.fail(`page error for ${name}: ${error.message}`));
  await page.goto(base);
  await page.getByPlaceholder('Name').fill(name);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Workspace name').fill(startWorkspace);
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await page.getByRole('navigation', { name: 'Space', exact: true }).waitFor();
  return page;
}

const row = (page: Page, name: string) =>
  page.locator('.sidebar .list-row', { hasText: name }).first();
const until = async (check: () => Promise<boolean>, what = 'in time') => {
  for (let i = 0; i < 80 && !(await check()); i++) await new Promise((r) => setTimeout(r, 100));
  if (!(await check())) assert.fail(what);
};
const fromList = async (page: Page, name: string) => {
  if (await page.locator('.shell.list-hidden').count()) await page.locator('.space-rail').hover();
  await row(page, name).click();
};
/** Picks an option from one of the app's own dropdowns. */
const choose = async (page: Page, label: string, option: string) => {
  await page
    .getByRole('button', { name: new RegExp(`^${label}:`) })
    .first()
    .click();
  await page.getByRole('menuitemradio', { name: option }).click();
};

test('a page gets goals: added from its Goals button, with where each stands and its initiative', async () => {
  const page = await join('Rosa', 'Garden');
  const rosa = (await app.store.profiles()).find((p) => p.name === 'Rosa')!;
  let garden = '';
  for (const id of await app.store.memberSpaces(rosa.id))
    if ((await app.store.space(id))?.name === 'Garden') garden = id;
  const doc = await app.store.createResource(rosa.id, {
    spaceId: garden,
    kind: 'doc',
    title: 'Spring planting',
    body: 'What goes in the beds this year.',
  });
  await app.store.createInitiative(rosa.id, { spaceId: garden, title: 'Feed the street' });

  await fromList(page, 'Spring planting');
  assert.equal(await page.locator('.page-goals').count(), 0, 'no goals, no strip');
  await page.getByRole('button', { name: 'Goals for this page' }).click();
  const add = page.getByPlaceholder('Add a goal for this page');
  await add.fill('Tomatoes in by May');
  await add.press('Enter');
  await until(async () => (await app.store.goalsOn(doc.id)).length === 1, 'the goal is saved');
  const goal = (await app.store.goalsOn(doc.id))[0];
  assert.equal(goal.title, 'Tomatoes in by May');
  // The page's goal is not a step in the space's plan.
  assert.equal((await app.store.planOf(garden)).length, 0);

  await choose(page, 'Where it stands', 'Doing');
  await until(async () => (await app.store.goalsOn(doc.id))[0].status === 'doing', 'doing');
  await choose(page, 'Initiative it serves', 'Feed the street');
  await until(
    async () => (await app.store.goalsOn(doc.id))[0].initiativeId !== null,
    'tied to the initiative',
  );
  // The Goals button counts what is done.
  await page.getByRole('checkbox', { name: 'Complete Tomatoes in by May' }).click();
  await until(async () => (await app.store.goalsOn(doc.id))[0].done, 'done');
  await page.getByRole('button', { name: 'Goals for this page' }).getByText('1/1').waitFor();
});
