// Read-only checks of the live Sandbox site. Run through verify.sh live.
//   node live.mjs --url https://… --out <evidence dir>
// Writes live.json. Exits 1 if any check fails. Changes nothing on the site.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const opt = (name) => args[args.indexOf(`--${name}`) + 1];
const url = opt('url')?.replace(/\/$/, '');
const out = opt('out');
if (!url || !out) {
  console.error('usage: live.mjs --url URL --out DIR');
  process.exit(2);
}

const checks = [];
const check = (name, ok, detail) => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} live ${name}: ${detail}`);
};
const get = async (path) => {
  const res = await fetch(url + path, { signal: AbortSignal.timeout(15000), redirect: 'manual' });
  return { status: res.status, text: await res.text() };
};

try {
  const h = await get('/healthz');
  let body = {};
  try {
    body = JSON.parse(h.text);
  } catch {}
  check('healthz', h.status === 200 && body.ok === true, `HTTP ${h.status} ${h.text.slice(0, 200)}`);
  // The live copy is on Postgres, where `persistent` is always true; the /data volume now holds only
  // the backups, so a missing volume shows as 'backups fresh' failing.
  check(
    'database kept across deploys',
    body.storage === 'postgres' || body.persistent === true,
    `persistent=${body.persistent}, storage=${body.storage}`,
  );
  const b = body.backups;
  check(
    'backups fresh',
    !!b && b.stale === false && b.count > 0,
    b ? `${b.count} kept, newest ${b.newest}, ${b.ageHours}h old` : 'no backups line in /healthz',
  );
} catch (e) {
  check('healthz', false, String(e?.message ?? e));
}

try {
  const home = await get('/');
  check('home page', home.status === 200 && /<div id="root"|<script/i.test(home.text), `HTTP ${home.status}, ${home.text.length} bytes`);
} catch (e) {
  check('home page', false, String(e?.message ?? e));
}

writeFileSync(join(out, 'live.json'), JSON.stringify({ url, at: new Date().toISOString(), checks }, null, 2));
process.exit(checks.every((c) => c.ok) ? 0 : 1);
