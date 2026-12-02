import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import type { Provider } from '../server/connectors/providers.ts';
import { evaluate } from '../shared/formula.ts';
import {
  formatValue,
  fromTsv,
  readSheet,
  readXlsx,
  settleFormulas,
  shiftFormula,
  sortRows,
  toCsv,
  toTsv,
  writeXlsx,
} from '../shared/sheet.ts';

const opened: Awaited<ReturnType<typeof createApp>>[] = [];
afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

test('sheets: formulas move when pasted or filled, unless fixed with $', () => {
  assert.equal(shiftFormula('=B2*C2', 1, 0), '=B3*C3');
  assert.equal(shiftFormula('=SUM(B2:B5)', 0, 1), '=SUM(C2:C5)');
  assert.equal(shiftFormula('=B2*$C$1', 2, 0), '=B4*$C$1');
  assert.equal(shiftFormula('=B$1+$A2', 1, 1), '=C$1+$A3');
  assert.equal(shiftFormula('=B2', -5, 0), '=#REF');
  assert.equal(shiftFormula('plain text', 1, 1), 'plain text');
  assert.equal(evaluate([['2', '=A1*$A$1']], 0, 1), '4');
});

test('sheets: SUMIF, COUNTIF, AVERAGEIF and their S forms, with text and comparisons', () => {
  const rows = [
    ['Region', 'Rep', 'Amount'],
    ['North', 'Ana', '1,200'],
    ['South', 'Ben', '800'],
    ['north', 'Ben', '400'],
    ['East', 'Ana', 'n/a'],
    ['North', 'Cy', '=C2/2'],
    ['North'],
  ];
  const at = (formula: string) => evaluate([...rows, [formula]], rows.length, 0);
  assert.equal(at('=SUMIF(A2:A7, "North", C2:C7)'), '2200');
  assert.equal(at('=SUMIF(A2:A7, A2, C2:C7)'), '2200', 'a condition can be a cell');
  assert.equal(at('=COUNTIF(A2:A7, "North")'), '4');
  assert.equal(at('=COUNTIF(C2:C7, ">500")'), '3');
  assert.equal(at('=COUNTIF(A2:A7, "<>North")'), '2');
  assert.equal(at('=AVERAGEIF(B2:B7, "Ben", C2:C7)'), '600');
  assert.equal(at('=SUMIFS(C2:C7, A2:A7, "North", B2:B7, "Ana")'), '1200');
  assert.equal(at('=COUNTIFS(A2:A7, "North", C2:C7, ">=600")'), '2');
  assert.equal(at('=AVERAGEIFS(C2:C7, A2:A7, "South")'), '800');
  assert.equal(at('=SUMIF(C2:C7, ">500")'), '2600', 'no sum range sums the tested cells');
  assert.equal(at('=COUNTIF(B2:B7, "")'), '1', 'an empty condition finds empty cells');
  assert.equal(at('=AVERAGEIF(A2:A7, "West", C2:C7)'), '#DIV');
  assert.equal(at('=SUMIFS(C2:C7, A2:A6, "North")'), '#SIZE');
  assert.equal(at('=SUMIF(A2:A7)'), '#ERR');
  assert.equal(at('=SUM(C2:C3)+COUNTIF(A2:A7, "South")'), '2001', 'mixes with other maths');
  // Quoted text never moves when a formula is copied; the references do.
  assert.equal(shiftFormula('=SUMIF(A2:A7, "B2", C2:C7)', 1, 0), '=SUMIF(A3:A8, "B2", C3:C8)');
});

test('sheets: the clipboard round trip with Excel, number formats, and sorting', () => {
  const block = [
    ['Item', 'Note'],
    ['Travel', 'two\tparts'],
    ['Venue', 'say "hi"\nthen go'],
  ];
  assert.deepEqual(fromTsv(toTsv(block)), block);
  assert.deepEqual(fromTsv('a\t\tc\r\n1\t2\t3\r\n'), [
    ['a', '', 'c'],
    ['1', '2', '3'],
  ]);
  assert.equal(formatValue('1234.5', 'currency'), '$1,234.50');
  assert.equal(formatValue('-3', 'currency'), '-$3.00');
  assert.equal(formatValue('0.125', 'percent'), '12.5%');
  assert.equal(formatValue('1234', 'number'), '1,234.00');
  assert.equal(formatValue('Travel', 'currency'), 'Travel');
  const rows = [
    ['Item', 'Cost', 'Double'],
    ['Venue', '3000', '=B2*2'],
    ['Travel', '', '=B3*2'],
    ['Catering', '1200', '=B4*2'],
  ];
  const sorted = sortRows(rows, 1, false, 1);
  assert.deepEqual(
    sorted.map((r) => r[0]),
    ['Item', 'Catering', 'Venue', 'Travel'],
    'numbers by value, blanks last, header kept',
  );
  assert.deepEqual(
    sorted.map((_, r) => evaluate(sorted, r, 2)),
    ['Double', '2400', '6000', '0'],
    "each row's formula still points at its own row",
  );
});

test('sheets: an Excel file goes out and comes back with formulas, formats and frozen header', () => {
  const sheet = {
    rows: [
      ['Line', 'Cost', 'Share'],
      ['Venue', '3000', '0.6'],
      ['Travel', '2000', '0.4'],
      ['Total', '=SUM(B2:B3)', '=SUM(C2:C3)'],
    ],
    formats: { 1: 'currency', 2: 'percent' } as const,
    widths: { 0: 180 },
    freeze: 1,
  };
  const file = writeXlsx('Q1 Budget', sheet);
  const [back] = readXlsx(file);
  assert.equal(back.tab, 'Q1 Budget');
  assert.deepEqual(back.sheet.rows, sheet.rows);
  assert.deepEqual(back.sheet.formats, { 1: 'currency', 2: 'percent' });
  assert.equal(back.sheet.freeze, 1);
  assert.match(toCsv(sheet), /Total,"\$5,000.00",100%/);
});

test('sheets: a formula this app cannot work out keeps the value it last showed', () => {
  const rows = settleFormulas(
    [
      ['10', '=A1*2', '=VLOOKUP(A1,X:Y,2)', '=A1/0'],
      ['=B1+1', '', '', ''],
    ],
    [
      ['10', '20', 'Paris', '#DIV/0!'],
      ['21', '', '', ''],
    ],
  );
  assert.deepEqual(rows, [
    ['10', '=A1*2', 'Paris', '#DIV/0!'],
    ['=B1+1', '', '', ''],
  ]);
});

/** A spreadsheet service in memory: one workbook with two tabs. */
function fakeSheets() {
  const book: Record<string, string[][]> = {
    Budget: [
      ['Line', 'Cost'],
      ['Venue', '3000'],
      ['Total', '=SUM(B2:B2)'],
    ],
    Notes: [['Owner'], ['Priya']],
  };
  const writes: { tab: string; edits: { row: number; col: number; value: string }[] }[] = [];
  let refreshed = 0;
  const provider: Provider = {
    id: 'google',
    name: 'Google Sheets',
    ready: true,
    owns: (url) => url.includes('docs.google.com/spreadsheets/d/'),
    authUrl: (state, redirect) => `https://auth.example/?state=${state}&redirect=${redirect}`,
    exchange: async (code) => {
      assert.equal(code, 'the-code');
      return { account: 'priya@example.com', access: 'a1', refresh: 'r1', expiresAt: 0 };
    },
    refresh: async (token) => {
      assert.equal(token, 'r1');
      refreshed++;
      return { account: '', access: 'a2', refresh: null, expiresAt: Date.now() + 3600_000 };
    },
    open: async (token, url) => {
      assert.equal(token, 'a2');
      return { fileId: 'book1', title: 'Launch budget', tabs: Object.keys(book), url };
    },
    read: async (_token, fileId, tab) => {
      assert.equal(fileId, 'book1');
      const formulas = book[tab];
      const values = formulas.map((r, i) =>
        r.map((c, j) => (c.startsWith('=') ? evaluate(formulas, i, j) : c)),
      );
      return { formulas, values };
    },
    write: async (_token, _fileId, tab, edits) => {
      writes.push({ tab, edits });
      for (const e of edits) {
        while (book[tab].length <= e.row) book[tab].push([]);
        book[tab][e.row][e.col] = e.value;
      }
    },
  };
  return { provider, book, writes, refreshes: () => refreshed };
}

test('connectors: link a Google Sheet, edits go out, its changes come in, and only the connector sets a link', async () => {
  const fake = fakeSheets();
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
    providers: [fake.provider],
  });
  opened.push(app);
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const h = { 'content-type': 'application/json', 'x-workstation': '1' };
  const join = await fetch(`${base}/api/join`, {
    method: 'POST',
    headers: h,
    body: JSON.stringify({ name: 'Priya' }),
  });
  const cookie = join.headers.get('set-cookie')!.split(';')[0];
  const get = (path: string) =>
    fetch(`${base}/api${path}`, { headers: { cookie }, redirect: 'manual' });
  const post = (path: string, body: unknown) =>
    fetch(`${base}/api${path}`, {
      method: 'POST',
      headers: { ...h, cookie },
      body: JSON.stringify(body),
    });

  let snap = await (await get('/snapshot')).json();
  assert.deepEqual(snap.connectors, [
    { id: 'google', name: 'Google Sheets', ready: true, account: null, linked: 0, failing: 0 },
  ]);
  const space = snap.spaces.find((s: any) => s.kind === 'personal').id;
  const url = 'https://docs.google.com/spreadsheets/d/book1/edit';

  // Not connected yet: linking says what to do.
  const early = await post('/sheets/link', { spaceId: space, url });
  assert.equal(early.status, 400);
  assert.match((await early.json()).error, /Connect Google Sheets first/);

  // Signing in: out to the provider and back with a code, checked against the state.
  const out = await get('/connect/google');
  assert.equal(out.status, 302);
  const state = new URL(out.headers.get('location')!).searchParams.get('state')!;
  const forged = await get(`/connect/google/callback?code=the-code&state=wrong`);
  assert.match(forged.headers.get('location')!, /connect-error=/);
  const back = await get(`/connect/google/callback?code=the-code&state=${state}`);
  assert.equal(back.headers.get('location'), '/?connected=google');
  snap = await (await get('/snapshot')).json();
  assert.equal(snap.connectors[0].account, 'priya@example.com');

  // Linking makes one sheet per tab, with the original's cells and formulas.
  const made = await (await post('/sheets/link', { spaceId: space, url })).json();
  assert.deepEqual(
    made.map((m: any) => m.title),
    ['Launch budget · Budget', 'Launch budget · Notes'],
  );
  assert.equal(fake.refreshes(), 1, 'an expired sign-in is refreshed, not asked for again');
  const page = async () => (await app.store.resource(made[0].id))!;
  assert.deepEqual(readSheet((await page()).body).rows[2], ['Total', '=SUM(B2:B2)']);
  assert.equal(readSheet((await page()).body).link!.tab, 'Budget');

  // An edit here goes out to the original.
  await post(`/resources/${made[0].id}/cells`, { edits: [{ row: 1, col: 1, value: '3400' }] });
  await app.connectors.flush();
  assert.deepEqual(fake.writes, [{ tab: 'Budget', edits: [{ row: 1, col: 1, value: '3400' }] }]);
  assert.equal(fake.book.Budget[1][1], '3400');

  // A change made in Google Sheets comes in when synced.
  fake.book.Budget.splice(2, 0, ['Travel', '800']);
  fake.book.Budget[3] = ['Total', '=SUM(B2:B3)'];
  await post(`/resources/${made[0].id}/sync`, {});
  assert.deepEqual(readSheet((await page()).body).rows.slice(1), [
    ['Venue', '3400'],
    ['Travel', '800'],
    ['Total', '=SUM(B2:B3)'],
  ]);

  // Nobody can point a page at someone's spreadsheet by writing a link into it.
  const link = {
    provider: 'google',
    fileId: 'book1',
    tab: 'Budget',
    url,
    linkedBy: 'x',
    syncedAt: null,
  };
  const sneaky = await (
    await post('/resources', {
      spaceId: space,
      kind: 'sheet',
      body: JSON.stringify({ rows: [['a']], link }),
    })
  ).json();
  assert.equal(readSheet((await app.store.resource(sneaky.id))!.body).link, undefined);
  await fetch(`${base}/api/resources/${made[0].id}`, {
    method: 'PATCH',
    headers: { ...h, cookie },
    body: JSON.stringify({
      body: JSON.stringify({ rows: [['x']], link: { ...link, fileId: 'other' } }),
    }),
  });
  assert.equal(readSheet((await page()).body).link!.fileId, 'book1', 'the page keeps its own link');

  // Layout: formats, widths and the frozen header are kept apart from the cells.
  await post(`/resources/${made[0].id}/layout`, {
    formats: { 1: 'currency', 9: 'bogus' },
    widths: { 0: 200 },
    freeze: 1,
  });
  const body = readSheet((await page()).body);
  assert.deepEqual(body.formats, { 1: 'currency' });
  assert.deepEqual(body.widths, { 0: 200 });
  assert.equal(body.freeze, 1);

  // Settings shows what the sign-in is used for.
  snap = await (await get('/snapshot')).json();
  assert.equal(snap.connectors[0].linked, 2);
  assert.equal(snap.connectors[0].failing, 0);

  // Disconnecting forgets the sign-in; its sheets keep their last copy and say why they stopped.
  const before = readSheet((await page()).body).rows;
  await fetch(`${base}/api/connections/google`, { method: 'DELETE', headers: { ...h, cookie } });
  snap = await (await get('/snapshot')).json();
  assert.equal(snap.connectors[0].account, null);
  assert.equal(snap.connectors[0].failing, 2);
  assert.match(readSheet((await page()).body).link!.error!, /Priya disconnected Google Sheets/);
  assert.deepEqual(readSheet((await page()).body).rows, before, 'its last copy stays');
  await post(`/resources/${made[0].id}/sync`, {});
  assert.match(
    readSheet((await page()).body).link!.error!,
    /disconnected/,
    'syncing again says the same, not "connect first"',
  );

  // Connecting again picks its sheets up at once.
  fake.book.Budget[1][1] = '3600';
  const again = await get('/connect/google');
  const state2 = new URL(again.headers.get('location')!).searchParams.get('state')!;
  await get(`/connect/google/callback?code=the-code&state=${state2}`);
  for (let i = 0; i < 50 && readSheet((await page()).body).link!.error; i++)
    await new Promise((r) => setTimeout(r, 20));
  assert.equal(readSheet((await page()).body).link!.error, null);
  assert.equal(readSheet((await page()).body).rows[1][1], '3600');
  snap = await (await get('/snapshot')).json();
  assert.equal(snap.connectors[0].failing, 0);
});

test('connectors: one not set up on this server says which settings it needs', async () => {
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
    env: {},
  });
  opened.push(app);
  const info = await app.connectors.info('nobody');
  assert.deepEqual(
    info.map((c) => [c.id, c.ready, c.keys]),
    [
      ['google', false, ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET']],
      ['microsoft', false, ['MICROSOFT_CLIENT_ID', 'MICROSOFT_CLIENT_SECRET']],
    ],
  );
});

test('connectors: a renamed tab, an unshared spreadsheet and a big one each say so on the sheet', async () => {
  const fake = fakeSheets();
  fake.book.Notes = Array.from({ length: 620 }, (_, i) => [`row ${i + 1}`]);
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
    providers: [fake.provider],
  });
  opened.push(app);
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const h = { 'content-type': 'application/json', 'x-workstation': '1' };
  const join = await fetch(`${base}/api/join`, {
    method: 'POST',
    headers: h,
    body: JSON.stringify({ name: 'Priya' }),
  });
  const cookie = join.headers.get('set-cookie')!.split(';')[0];
  const get = (path: string) =>
    fetch(`${base}/api${path}`, { headers: { cookie }, redirect: 'manual' });
  const post = (path: string, body: unknown) =>
    fetch(`${base}/api${path}`, {
      method: 'POST',
      headers: { ...h, cookie },
      body: JSON.stringify(body),
    });
  const snap = await (await get('/snapshot')).json();
  const space = snap.spaces.find((s: any) => s.kind === 'personal').id;
  const out = await get('/connect/google');
  const state = new URL(out.headers.get('location')!).searchParams.get('state')!;
  await get(`/connect/google/callback?code=the-code&state=${state}`);
  const made = await (
    await post('/sheets/link', {
      spaceId: space,
      url: 'https://docs.google.com/spreadsheets/d/book1/edit',
    })
  ).json();
  assert.equal(made[0].tabs, 2, 'linking says how many tabs the spreadsheet has');
  const link = async (id: string) => readSheet((await app.store.resource(id))!.body).link!;

  // Bigger than a sheet here holds: it says how much shows.
  assert.match((await link(made[1].id)).note!, /first 500 rows and 1 columns of 620 by 1/);
  assert.equal((await link(made[0].id)).note, null);

  // The tab was renamed in Google Sheets.
  fake.book.Plans = fake.book.Notes;
  delete fake.book.Notes;
  await post(`/resources/${made[1].id}/sync`, {});
  assert.match((await link(made[1].id)).error!, /tab "Notes" is no longer in Launch budget/);

  // The spreadsheet was unshared.
  const gone = () => Object.assign(new Error('nope'), { status: 404 });
  fake.provider.read = async () => {
    throw gone();
  };
  fake.provider.open = async () => {
    throw gone();
  };
  await post(`/resources/${made[0].id}/sync`, {});
  assert.match((await link(made[0].id)).error!, /Priya can no longer open this spreadsheet/);
});
