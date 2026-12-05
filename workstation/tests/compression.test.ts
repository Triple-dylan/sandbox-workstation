import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, gunzipSync } from 'node:zlib';
import { createApp } from '../server/app.ts';
import { pickEncoding } from '../server/compress.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import { testDatabase } from './postgres-helper.ts';

const opened: Awaited<ReturnType<typeof createApp>>[] = [];
afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

/** A raw GET, so the test sees the bytes on the wire rather than what fetch decoded. */
function raw(url: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }>(
    (resolve, reject) => {
      request(url, { headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }),
        );
      })
        .on('error', reject)
        .end();
    },
  );
}

async function start(staticDir: string | null = null) {
  const app = await createApp({
    database: await testDatabase(),
    staticDir,
    runtime: scriptedRuntime,
    maintenanceDelayMs: 5,
    env: {},
  });
  opened.push(app);
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  return { app, base: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}` };
}

test('the client picks brotli, then gzip, and q=0 turns one off', () => {
  assert.equal(pickEncoding('gzip, deflate, br, zstd'), 'br');
  assert.equal(pickEncoding('gzip'), 'gzip');
  assert.equal(pickEncoding('br;q=0, gzip;q=0.5'), 'gzip');
  assert.equal(pickEncoding('*'), 'br');
  assert.equal(pickEncoding('identity'), null);
  assert.equal(pickEncoding(undefined), null);
});

test('JSON over 1 KB goes out compressed as the client asks; small JSON and streams do not', async () => {
  const { base } = await start();
  const join = await fetch(`${base}/api/join`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-workstation': '1' },
    body: JSON.stringify({ name: 'Priya' }),
  });
  const cookie = join.headers.get('set-cookie')!.split(';')[0];
  const plain = await raw(`${base}/api/snapshot`, { cookie });
  assert.equal(plain.headers['content-encoding'], undefined, 'nothing asked, nothing compressed');
  assert.ok(plain.body.length > 1024, 'the snapshot is big enough to compress');
  const snapshot = JSON.parse(plain.body.toString());

  const br = await raw(`${base}/api/snapshot`, { cookie, 'accept-encoding': 'gzip, br' });
  assert.equal(br.status, 200);
  assert.equal(br.headers['content-encoding'], 'br');
  assert.equal(br.headers.vary, 'accept-encoding');
  assert.equal(br.headers['cache-control'], 'no-store');
  assert.ok(br.body.length < plain.body.length);
  assert.deepEqual(JSON.parse(brotliDecompressSync(br.body).toString()), snapshot);

  const gz = await raw(`${base}/api/snapshot`, { cookie, 'accept-encoding': 'gzip' });
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.deepEqual(JSON.parse(gunzipSync(gz.body).toString()), snapshot);

  const small = await raw(`${base}/healthz`, { 'accept-encoding': 'br, gzip' });
  assert.equal(small.headers['content-encoding'], undefined, 'under 1 KB stays as it is');
  assert.equal(JSON.parse(small.body.toString()).ok, true);

  // The event stream is never compressed: its first event arrives at once, readable as text.
  const first = await new Promise<{ headers: Record<string, unknown>; text: string }>(
    (resolve, reject) => {
      const req = request(
        `${base}/api/events`,
        { headers: { cookie, 'accept-encoding': 'br, gzip' } },
        (res) =>
          res.once('data', (chunk: Buffer) => {
            resolve({ headers: res.headers, text: chunk.toString() });
            req.destroy();
          }),
      ).on('error', reject);
      req.end();
    },
  );
  assert.equal(first.headers['content-type'], 'text/event-stream');
  assert.equal(first.headers['content-encoding'], undefined);
  assert.match(first.text, /^data: \d+/);
});

test('built files: the precompressed copy, compression when it is missing, and their cache headers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sw-static-'));
  await mkdir(join(dir, 'assets'));
  const script = Buffer.from(`console.log(${JSON.stringify('x'.repeat(4000))});`);
  await writeFile(join(dir, 'assets', 'app-abc123.js'), script);
  await writeFile(join(dir, 'assets', 'app-abc123.js.br'), brotliCompressSync(script));
  await writeFile(join(dir, 'assets', 'style-def456.css'), `body{color:red}`.repeat(200));
  await writeFile(join(dir, 'assets', 'pic-0a1b2c.png'), Buffer.alloc(4000, 7));
  await writeFile(join(dir, 'index.html'), `<!doctype html><title>Sandbox</title>`);
  const { base } = await start(dir);

  const br = await raw(`${base}/assets/app-abc123.js`, { 'accept-encoding': 'br, gzip' });
  assert.equal(br.headers['content-encoding'], 'br');
  assert.equal(br.headers['content-type'], 'text/javascript');
  assert.equal(br.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(br.headers.vary, 'accept-encoding');
  assert.deepEqual(brotliDecompressSync(br.body), script);

  // No .gz was written, so it is compressed as it goes out.
  const gz = await raw(`${base}/assets/app-abc123.js`, { 'accept-encoding': 'gzip' });
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.deepEqual(gunzipSync(gz.body), script);

  const plain = await raw(`${base}/assets/app-abc123.js`);
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.equal(plain.headers.vary, 'accept-encoding');
  assert.deepEqual(plain.body, script);

  const css = await raw(`${base}/assets/style-def456.css`, { 'accept-encoding': 'br' });
  assert.equal(css.headers['content-encoding'], 'br');
  assert.equal(brotliDecompressSync(css.body).toString(), `body{color:red}`.repeat(200));

  const png = await raw(`${base}/assets/pic-0a1b2c.png`, { 'accept-encoding': 'br, gzip' });
  assert.equal(png.headers['content-encoding'], undefined, 'images are not compressed again');
  assert.equal(png.headers['cache-control'], 'public, max-age=31536000, immutable');

  const page = await raw(`${base}/`, { 'accept-encoding': 'br, gzip' });
  assert.equal(page.headers['cache-control'], 'no-cache', 'the page itself is always fresh');
  assert.equal(page.headers['content-encoding'], undefined, 'too small to be worth it');
  assert.match(page.body.toString(), /<title>Sandbox<\/title>/);
});
