// A project page: the space's initiatives, a task board, and the goals on other pages, in a browser against a real server. Needs `npm run build` first.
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
const until = async (
  check: () => Promise<boolean>,
  what = 'in time',
  more?: () => Promise<unknown>,
) => {
  for (let i = 0; i < 80 && !(await check()); i++) await new Promise((r) => setTimeout(r, 100));
  if (!(await check())) assert.fail(`${what}${more ? `: ${JSON.stringify(await more())}` : ''}`);
};
const fromList = async (page: Page, name: string) => {
  if (await page.locator('.shell.list-hidden').count()) await page.locator('.space-rail').hover();
  await row(page, name).click();
};
/** Picks an option from one of the app's own dropdowns, inside `within`. */
const choose = async (page: Page, label: string, option: string, within = page.locator('body')) => {
  await within
    .getByRole('button', { name: new RegExp(`^${label}:`) })
    .first()
    .click();
  await page.getByRole('menuitemradio', { name: option }).click();
};

test('a project page: initiatives for the space, tasks moved across the board, goals from other pages', async () => {
  const page = await join('Rosa', 'Garden');
  const rosa = (await app.store.profiles()).find((p) => p.name === 'Rosa')!;
  let garden = '';
  for (const id of await app.store.memberSpaces(rosa.id))
    if ((await app.store.space(id))?.name === 'Garden') garden = id;
  const project = await app.store.createResource(rosa.id, {
    spaceId: garden,
    kind: 'project',
    title: 'Spring',
    body: '',
  });
  const doc = await app.store.createResource(rosa.id, {
    spaceId: garden,
    kind: 'doc',
    title: 'Seed list',
    body: 'Tomatoes, beans.',
  });
  await app.store.createGoal(rosa.id, {
    spaceId: garden,
    resourceId: doc.id,
    title: 'Order seeds',
  });

  await fromList(page, 'Spring');
  await page.getByLabel('What this project is for').fill('Beds planted by May.');
  await page.getByLabel('Add a task to To do').click();
  await until(async () => (await app.store.resource(project.id))!.body === 'Beds planted by May.');

  // An initiative for the whole space.
  const initiative = page.getByPlaceholder('Add an initiative for the whole space');
  await initiative.fill('Feed the street');
  await initiative.press('Enter');
  await until(async () => (await app.store.initiatives(garden)).length === 1, 'initiative saved');

  // A task, added in To do, tied to the initiative, moved on from its card and then dragged to Done.
  const add = page.getByLabel('Add a task to To do');
  await add.fill('Dig the beds');
  await add.press('Enter');
  await until(async () => (await app.store.goalsOn(project.id)).length === 1, 'task saved');
  const board = page.getByRole('region', { name: 'Tasks' });
  await board
    .getByRole('group', { name: 'To do' })
    .getByRole('button', { name: 'Dig the beds' })
    .click();
  await choose(page, 'Initiative it serves', 'Feed the street', board);
  await until(
    async () => (await app.store.goalsOn(project.id))[0].initiativeId !== null,
    'tied to the initiative',
  );
  await choose(page, 'Status', 'Doing', board);
  await until(async () => (await app.store.goalsOn(project.id))[0].status === 'doing', 'doing');
  await page.keyboard.press('Escape');
  const card = board.getByRole('group', { name: 'Doing' }).locator('[data-card]');
  const from = (await card.boundingBox())!;
  const to = (await board.getByRole('group', { name: 'Done' }).boundingBox())!;
  await page.mouse.move(from.x + 30, from.y + 12);
  await page.mouse.down();
  await page.mouse.move(from.x + 50, from.y + 20, { steps: 4 });
  await page.mouse.move(to.x + to.width / 2, to.y + 50, { steps: 10 });
  await page.mouse.up();
  await until(async () => (await app.store.goalsOn(project.id))[0].done, 'done');
  await board.getByText('1 of 1 done').waitFor();

  // The same task in the list, moved back from its row, and on the calendar once it has a date.
  await board.getByRole('radio', { name: 'List' }).click();
  await choose(page, 'Status', 'Doing', board.getByRole('region', { name: 'Done' }));
  await until(async () => (await app.store.goalsOn(project.id))[0].status === 'doing', 'back');
  await board.getByRole('radio', { name: 'Calendar' }).click();
  await board.locator('[data-day="none"]').getByRole('button', { name: 'Dig the beds' }).waitFor();
  const firstGoal = (await app.store.goalsOn(project.id))[0];
  const day = (await board.locator('.cal-day:not(.is-other)').first().getAttribute('data-day'))!;
  await app.store.updateGoal(rosa.id, firstGoal.id, { due: day });
  await board
    .locator(`[data-day="${day}"]`)
    .getByRole('button', { name: 'Dig the beds' })
    .waitFor();
  await board.getByRole('radio', { name: 'Board' }).click();

  // The goal on the seed list shows below, and opens its page beside this one.
  const across = page.getByRole('region', { name: 'Goals on other pages' });
  await across.getByText('Order seeds').waitFor();
  await across.getByRole('button', { name: 'Seed list' }).click();
  // Two pages side by side, or as two tabs where the window has room for one column.
  const open = async () => [
    ...(await page
      .locator('.pane-title input')
      .evaluateAll((inputs) => inputs.map((i) => (i as HTMLInputElement).value))),
    ...(await page.locator('.pane-tab [role="tab"]').allInnerTexts()).map((t) => t.trim()),
  ];
  await until(async () => (await open()).includes('Seed list'), 'the seed list opens', open);
  assert.ok((await open()).includes('Spring'), 'beside the project, not in its place');
});
