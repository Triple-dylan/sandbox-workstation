// Starting an agent from a template in the New agent form, in a browser against a real server. Needs `npm run build` first.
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

/** Waits for something the page did to show, on the server or on screen. */
const until = async (check: () => Promise<boolean>, what = 'in time') => {
  for (let i = 0; i < 80 && !(await check()); i++) await new Promise((r) => setTimeout(r, 100));
  if (!(await check())) assert.fail(what);
};

test('a new agent: picking Researcher fills the form, and Create gives it the template', async () => {
  const page = await join('Rosa', 'Garden');
  if (await page.locator('.shell.list-hidden').count()) await page.locator('.space-rail').hover();
  await page.getByRole('button', { name: 'New agent' }).click();
  const form = page.getByRole('form', { name: 'New agent' });
  const start = form.getByRole('radiogroup', { name: 'Start from' });
  await start.getByRole('radio', { name: /^Researcher/ }).click();
  assert.equal(await form.getByLabel('Name').inputValue(), 'Researcher');
  assert.match(await form.getByLabel("What it's for").inputValue(), /sources/);
  await form.locator('.list-new-says', { hasText: 'Research brief' }).waitFor();
  // A name typed over stays when another template is picked.
  await form.getByLabel('Name').fill('Scout');
  await start.getByRole('radio', { name: /^Editor/ }).click();
  assert.equal(await form.getByLabel('Name').inputValue(), 'Scout');
  await start.getByRole('radio', { name: /^Researcher/ }).click();
  await form.getByRole('button', { name: 'Create' }).click();
  const rosa = (await app.store.profiles()).find((p) => p.name === 'Rosa')!;
  let garden = '';
  for (const id of await app.store.memberSpaces(rosa.id))
    if ((await app.store.space(id))?.name === 'Garden') garden = id;
  let made: Awaited<ReturnType<typeof app.store.projectAgents>>[number] | undefined;
  await until(async () => {
    made = (await app.store.projectAgents(garden)).find((u) => u.name === 'Scout');
    return !!made;
  }, 'the agent is made');
  const skills = await app.store.skillsOf(made!.id);
  assert.ok(skills.some((k) => k.name === 'Research brief'));
  assert.equal(made!.approvals, 'ask');
  assert.equal(made!.character?.form, 'searching');
});

test('a new agent that runs elsewhere: picking Codex names it, and it signs in with no token', async () => {
  const page = await join('Tomas', 'Workshop');
  if (await page.locator('.shell.list-hidden').count()) await page.locator('.space-rail').hover();
  await page.getByRole('button', { name: 'New agent' }).click();
  const form = page.getByRole('form', { name: 'New agent' });
  await form.getByRole('button', { name: /^Where it runs/ }).click();
  await page.getByRole('menuitemradio', { name: /Runs elsewhere/ }).click();
  await form
    .getByRole('radiogroup', { name: 'Runs in' })
    .getByRole('radio', { name: /Codex/ })
    .click();
  assert.equal(await form.getByLabel('Name').inputValue(), 'Codex');
  await form.locator('.list-new-says', { hasText: 'wait for someone to accept' }).waitFor();
  // Codex signs in from its browser, so no token is made or shown: its setup line is the address.
  await form.getByRole('button', { name: 'Create', exact: true }).click();
  const first = page.locator('.seat-steps .seat-line').first();
  await first.waitFor();
  const line = await first.innerText();
  assert.match(line, /^Codex/);
  assert.match(line, /codex mcp add sandbox --url \S+\/mcp/);
  assert.doesNotMatch(line, /sbx_/);
  assert.equal(await page.locator('.seat-token').count(), 0);
  await page.locator('.seat-live', { hasText: 'Waiting for it to sign in' }).waitFor();
});
