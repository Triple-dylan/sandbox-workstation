// Journeys through Sandbox in a real browser, the way a person uses it. Run through verify.sh.
//   node drive.mjs --base http://127.0.0.1:PORT --out <evidence dir> --work <worktree>/workstation [journey…]
// Journeys: sign-in, document, sheet, agent. Each writes a screenshot and a line in results.json.
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const opt = (name) => args[args.indexOf(`--${name}`) + 1];
const base = opt('base');
const out = opt('out');
const work = opt('work');
const flags = new Set(['--base', '--out', '--work']);
const asked = args.filter((a, i) => !a.startsWith('--') && !flags.has(args[i - 1]));
const ALL = ['sign-in', 'document', 'sheet', 'agent'];
const chosen = asked.length ? asked : ALL;
const unknown = chosen.filter((j) => !ALL.includes(j));
if (!base || !out || !work || unknown.length) {
  console.error(`usage: drive.mjs --base URL --out DIR --work DIR [${ALL.join('|')}…]`);
  process.exit(2);
}

// Playwright from the worktree being verified, so the browser driver matches its lockfile.
const { chromium } = createRequire(join(work, 'package.json'))('playwright');
const shots = join(out, 'screens');
mkdirSync(shots, { recursive: true });

const stamp = Date.now().toString(36);
const person = 'Verify';
const space = `Verify ${stamp}`;

// Playwright's own Chromium (verify.sh installs it, as CI does); CHROMIUM_PATH overrides.
const browser = await chromium.launch(
  process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {},
);
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
page.setDefaultTimeout(10000);
// Uncaught errors fail a journey, as in tests/e2e. Console errors are kept as notes: the app's
// own 401 for "not signed in yet" is expected and shows up there.
const pageErrors = [];
const consoleErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));
page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text()));

const bringList = async () => {
  if (await page.locator('.shell.list-hidden').count()) await page.locator('.space-rail').hover();
};
const newPage = async (kind, title) => {
  await bringList();
  await page.getByRole('button', { name: 'New page', exact: true }).click();
  const form = page.getByRole('form', { name: 'New page' });
  await form.getByRole('radio', { name: new RegExp(`^${kind}`) }).click();
  await form.getByLabel('Title').fill(title);
  await form.getByRole('button', { name: 'Create', exact: true }).click();
  await form.waitFor({ state: 'detached' });
  await page.locator('.pane-title input').waitFor();
  // Move off the thin rail, as a person would, so the list slides away from the page.
  await page.mouse.move(700, 450);
  await page.locator('.shell.list-hidden').waitFor();
};

// After a reload the app reopens the page you were on; open it from the list only if it didn't.
const reopen = async (title, shown) => {
  await page.reload();
  try {
    await shown().waitFor({ timeout: 8000 });
    return 'reopened by itself';
  } catch {
    await bringList();
    await page.locator('.sidebar .list-row', { hasText: title }).first().click();
    await shown().waitFor();
    return 'opened from the list';
  }
};

const journeys = {
  // A new person signs in by name and starts a workspace; it opens with its list.
  'sign-in': async () => {
    await page.goto(base);
    await page.getByPlaceholder('Name').fill(person);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByLabel('Workspace name').fill(space);
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    await page.getByRole('navigation', { name: 'Space', exact: true }).waitFor();
    await page.locator('.space-name', { hasText: space }).waitFor();
    return `signed in as ${person}; workspace "${space}" open`;
  },
  // A document saves as you type, and is still there after a reload (it reached the database).
  document: async () => {
    const text = `Verify note ${stamp}`;
    await newPage('Document', 'Verify brief');
    await page.locator('.tiptap').click();
    await page.keyboard.type(text);
    await page.getByText('Saved').waitFor();
    const how = await reopen('Verify brief', () => page.locator('.tiptap', { hasText: text }));
    return `typed "${text}", saved, and read back after reload (${how})`;
  },
  // A sheet adds up with =SUM, and the total survives a reload.
  sheet: async () => {
    await newPage('Sheet', 'Verify sums');
    const cell = (name) => page.getByLabel(name, { exact: true });
    for (const [name, value] of [['A1', '2'], ['A2', '3'], ['A3', '=SUM(A1:A2)']]) {
      await cell(name).click();
      await page.keyboard.type(value);
      await page.keyboard.press('Enter');
    }
    await page.waitForFunction(() => document.querySelector('input[aria-label="A3"]')?.value === '5');
    await page.waitForTimeout(1500);
    const a3 = () => page.locator('input[aria-label="A3"][value="5"]');
    const how = await reopen('Verify sums', a3);
    return `A1=2, A2=3, A3=SUM shows 5, and still 5 after reload (${how})`;
  },
  // Your own agent answers in the rail, from the real model (never a scripted stand-in).
  agent: async () => {
    await page.getByLabel('Ask your agent').fill('What is 2 + 2? Reply with the number only.');
    await page.getByLabel('Ask your agent').press('Enter');
    const answer = page.locator('.rail .rail-answer').last();
    await answer.waitFor({ timeout: 90000 });
    await page.waitForTimeout(3000);
    const said = (await answer.innerText()).trim().replace(/\s+/g, ' ');
    if (/not connected|busy|couldn.t|limit/i.test(said)) throw new Error(`agent did not answer: ${said}`);
    if (!/\b4\b/.test(said)) throw new Error(`agent answered without 4: ${said.slice(0, 200)}`);
    return `agent answered: ${said.slice(0, 120)}`;
  },
};

const order = ALL.filter((j) => chosen.includes(j));
if (order[0] !== 'sign-in') order.unshift('sign-in'); // every journey starts signed in
const results = [];
for (const name of order) {
  const started = Date.now();
  const errorsBefore = pageErrors.length;
  let ok = true;
  let detail;
  try {
    detail = await journeys[name]();
    const newErrors = pageErrors.slice(errorsBefore);
    if (newErrors.length) throw new Error(`page errors: ${newErrors.join(' | ').slice(0, 400)}`);
  } catch (e) {
    ok = false;
    detail = String(e?.message ?? e).split('\n')[0];
  }
  const shot = join(shots, `${name}.png`);
  await page.screenshot({ path: shot }).catch(() => {});
  results.push({ journey: name, ok, detail, ms: Date.now() - started, screenshot: shot });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${detail}`);
  if (!ok && name === 'sign-in') break; // nothing else can run signed out
}
await browser.close();
writeFileSync(join(out, 'results.json'), JSON.stringify({ base, results, consoleErrors }, null, 2));
process.exit(results.every((r) => r.ok) && results.length === order.length ? 0 : 1);
