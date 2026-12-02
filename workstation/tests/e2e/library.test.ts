// A space's library in a browser against a real server: adding a file and a link, searching, previewing. Needs `npm run build` first.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright';
import { createApp } from '../../server/app.ts';
import { scriptedRuntime } from '../../server/agents/scripted.ts';

const dist = fileURLToPath(new URL('../../dist/', import.meta.url));
let app: Awaited<ReturnType<typeof createApp>>;
let web: http.Server;
let browser: Browser;
let base = '';
let site = '';

before(async () => {
  assert.ok(existsSync(dist), 'Run `npm run build` before the e2e test.');
  // A page to save a link to, on this machine, which the test lets the server read.
  web = http.createServer((_req, res) =>
    res
      .writeHead(200, { 'content-type': 'text/html' })
      .end(
        '<title>Style guide</title><body><main><h1>Voice</h1><p>Write in sentence case.</p></main></body>',
      ),
  );
  await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve));
  site = `http://127.0.0.1:${(web.address() as AddressInfo).port}/guide`;
  app = await createApp({
    database: ':memory:',
    staticDir: dist,
    runtime: scriptedRuntime,
    linkHosts: ['127.0.0.1'],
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
  await new Promise((resolve) => web?.close(resolve));
});

test('library: add a file and a link, find them, and preview one beside the list', async () => {
  const page = await (
    await browser.newContext({ viewport: { width: 1440, height: 900 } })
  ).newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', (error) => assert.fail(`page error: ${error.stack ?? error.message}`));
  await page.goto(base);
  await page.getByPlaceholder('Name').fill('Rosa');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Workspace name').fill('Garden');
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await page.getByRole('navigation', { name: 'Space', exact: true }).waitFor();

  await page.getByRole('button', { name: 'Library', exact: true }).click();
  await page.getByText(/Nothing kept here yet/).waitFor();

  await page.locator('.library-page input[type=file]').setInputFiles({
    name: 'Planting plan.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('# Planting plan\n\nTomatoes go in after the last frost.'),
  });
  const list = page.locator('.library-list');
  await list.getByText('Planting plan', { exact: true }).waitFor();
  // One file added is shown beside the list straight away.
  await page
    .getByRole('complementary', { name: 'Preview: Planting plan' })
    .getByText('Tomatoes go in after the last frost.')
    .waitFor();

  await page.getByLabel('Link to save').fill(site);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await list.getByText('Style guide', { exact: true }).waitFor();
  // A saved link opens in the preview, with its text.
  const preview = page.getByRole('complementary', { name: 'Preview: Style guide' });
  await preview.getByText('Write in sentence case.').waitFor();
  // The preview links to the original, and pins the page for every agent.
  assert.equal(
    await preview.getByRole('link', { name: /127\.0\.0\.1/ }).getAttribute('href'),
    site,
  );
  await preview.getByRole('button', { name: 'Pin for every agent' }).click();
  await preview.getByText('Read in full by every agent here').waitFor();
  await list.getByText(/read by every agent/).waitFor();

  // Shelves split files from links.
  await page.getByRole('radio', { name: 'Links' }).click();
  await list.getByText('Planting plan', { exact: true }).waitFor({ state: 'detached' });
  await page.getByRole('radio', { name: 'All' }).click();

  // Searching finds the passage, and choosing the hit shows that page.
  await page.getByLabel('Search the library').fill('frost');
  await list.getByText(/last frost/).waitFor();
  // The list waits for the search, so only the matching page stays.
  await list.getByText('Style guide', { exact: true }).waitFor({ state: 'detached' });
  await list.locator('.library-item', { hasText: 'Planting plan' }).click();
  await page.getByRole('complementary', { name: 'Preview: Planting plan' }).waitFor();
});
