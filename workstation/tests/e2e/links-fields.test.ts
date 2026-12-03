// [[links]] and fields on a document (a synced Markdown note's links and header), in a browser against a real server. Needs `npm run build` first.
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

const row = (page: Page, name: string) =>
  page.locator('.sidebar .list-row', { hasText: name }).first();
/** Waits for something the page did to show, on the server or on screen. */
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

test('a document: [[links]] open the page they name, and its fields are edited in place', async () => {
  const page = await join('Rosa', 'Garden');
  const rosa = (await app.store.profiles()).find((p) => p.name === 'Rosa')!;
  let garden = '';
  for (const id of await app.store.memberSpaces(rosa.id))
    if ((await app.store.space(id))?.name === 'Garden') garden = id;
  // As the sync leaves them: a note named by its file, with its header as fields.
  const lucas = await app.store.createResource(rosa.id, {
    spaceId: garden,
    kind: 'doc',
    title: 'Lucas Dahl',
    body: 'Brother.',
  });
  await app.store.updateResource(rosa.id, lucas.id, {
    name: 'lucas',
    fields: [
      ['type', 'person'],
      ['status', 'active'],
    ],
  });
  await app.store.createResource(rosa.id, {
    spaceId: garden,
    kind: 'doc',
    title: 'Index',
    body: 'Read [[lucas|my brother]] and [[nobody]].',
  });

  await fromList(page, 'Index');
  const link = page.locator('.tiptap .wiki-link:not(.missing)', { hasText: 'my brother' });
  await link.waitFor();
  await page.locator('.tiptap .wiki-link.missing', { hasText: 'nobody' }).waitFor();
  assert.equal(await page.locator('.doc-fields').count(), 0, 'no fields, no panel');
  await link.click();
  await until(async () => (await page.locator('.pane-title input').inputValue()) === 'Lucas Dahl');

  const fields = page.locator('.doc-fields');
  await fields.getByLabel('status', { exact: true }).waitFor();
  assert.equal(await fields.getByLabel('type', { exact: true }).inputValue(), 'person');
  await fields.getByLabel('status', { exact: true }).fill('away');
  await fields.getByLabel('status', { exact: true }).press('Enter');
  await page.locator('.tiptap').click();
  await until(async () => (await app.store.resource(lucas.id))!.fields?.[1]?.[1] === 'away');
  assert.deepEqual((await app.store.resource(lucas.id))!.fields, [
    ['type', 'person'],
    ['status', 'away'],
  ]);

  // A new field from the page's tools.
  const shown = () =>
    fields
      .locator('.doc-field input')
      .evaluateAll((inputs) => inputs.map((i) => (i as HTMLInputElement).value));
  await page.getByRole('button', { name: 'Field', exact: true }).click();
  await until(
    async () => (await fields.locator('.doc-field').count()) === 3,
    'a new, empty field shows',
    shown,
  );
  const added = fields.locator('.doc-field').last();
  await added.getByLabel('Field name').fill('owner');
  await added.locator('dd input').fill('Rosa');
  await page.locator('.tiptap').click();
  await until(
    async () => (await app.store.resource(lucas.id))!.fields?.length === 3,
    'the new field is saved',
    async () => ({
      shown: await shown(),
      saved: (await app.store.resource(lucas.id))!.fields,
      said: await page.locator('.toast, [role="status"]').allInnerTexts(),
    }),
  );
});
