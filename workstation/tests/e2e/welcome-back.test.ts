// Signing out and back in, here and in another browser, against a real server. Needs `npm run build` first.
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

async function newBrowser(): Promise<Page> {
  const page = await (
    await browser.newContext({ viewport: { width: 1440, height: 900 } })
  ).newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', (error) => assert.fail(`page error: ${error.message}`));
  await page.goto(base);
  return page;
}

test('a new person is told their workspace is kept; signing back in, anywhere, greets them in it', async () => {
  const page = await newBrowser();
  await page.getByPlaceholder('Name').fill('Dylan');
  await page.getByRole('button', { name: 'Continue' }).click();
  // New: the start screen, with the first step named and no greeting as if they had been here.
  await page.getByRole('heading', { name: 'Your first step' }).waitFor();
  await page.getByText("It's kept with your account").waitFor();
  await page.getByLabel('Workspace name').fill('Test space');
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await page.getByRole('navigation', { name: 'Space', exact: true }).waitFor();
  assert.equal(
    await page.getByText('Welcome back').count(),
    0,
    'a new account is not welcomed back',
  );

  // Sign out, and back in on the same browser.
  await page.getByRole('button', { name: 'Dylan: settings and sign out' }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await page.getByRole('heading', { name: 'Who are you?' }).waitFor();
  await page.locator('.welcome-profiles button', { hasText: 'Dylan' }).click();
  await page
    .getByRole('status')
    .filter({ hasText: "Welcome back, Dylan. You're in Test space." })
    .waitFor();

  // Reloading is not signing in again: no second greeting.
  await page.reload();
  await page.getByRole('navigation', { name: 'Space', exact: true }).waitFor();
  assert.equal(await page.getByText('Welcome back').count(), 0);

  // Another browser: the same account, the same workspace, still there.
  const other = await newBrowser();
  await other.locator('.welcome-profiles button', { hasText: 'Dylan' }).click();
  await other
    .getByRole('status')
    .filter({ hasText: "Welcome back, Dylan. You're in Test space." })
    .waitFor();
});
