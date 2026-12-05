import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.ts';
import { testDatabase } from './postgres-helper.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import {
  diskFiles,
  fileStoreFor,
  memoryFiles,
  s3Files,
  uploadLimit,
  type FileStore,
} from '../server/files.ts';
import { purgeDeletedPages } from '../server/purge.ts';
import { exportMyData } from '../server/export.ts';
import { filePointer, isPictureBody } from '../shared/files.ts';

const opened: Awaited<ReturnType<typeof createApp>>[] = [];
const cleanup: (() => void)[] = [];
afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
  for (const done of cleanup.splice(0)) done();
});

// A 1×1 PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const dataUrl = (bytes: Buffer = PNG, type = 'image/png') =>
  `data:${type};base64,${bytes.toString('base64')}`;

async function setup(options: { files?: FileStore | null; env?: NodeJS.ProcessEnv } = {}) {
  const files = options.files === undefined ? memoryFiles() : options.files;
  const app = await createApp({
    database: await testDatabase(),
    staticDir: null,
    runtime: scriptedRuntime,
    env: options.env ?? {},
    files,
  });
  opened.push(app);
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const { store } = app;
  const dylan = await store.createHuman('Dylan');
  const maya = await store.createHuman('Maya');
  const sam = await store.createHuman('Sam');
  const launch = await store.createProject(dylan.id, 'Launch');
  await store.addMember(dylan.id, launch.id, maya.id);
  const as = async (userId: string) => {
    const cookie = `sw_session=${await store.createSession(userId)}`;
    return async (method: string, path: string, data?: unknown) => {
      const res = await fetch(base + path, {
        method,
        headers: { 'content-type': 'application/json', 'x-workstation': '1', cookie },
        body: data === undefined ? undefined : JSON.stringify(data),
      });
      const type = res.headers.get('content-type') ?? '';
      return {
        status: res.status,
        headers: res.headers,
        bytes: type.startsWith('image/') ? Buffer.from(await res.arrayBuffer()) : null,
        data: type.includes('json') ? ((await res.json()) as any) : null,
      };
    };
  };
  return { app, store, files, dylan, maya, sam, launch, as };
}

test('files: an uploaded picture is stored outside the database and served to readers only', async () => {
  const { store, files, dylan, maya, sam, launch, as } = await setup();
  const call = await as(dylan.id);
  const made = await call('POST', '/api/resources', {
    spaceId: launch.id,
    kind: 'asset',
    title: 'Logo',
    body: dataUrl(),
    visibility: 'private',
  });
  assert.equal(made.status, 200);
  const pointer = filePointer(made.data.body);
  assert.ok(pointer, `expected a pointer, got ${String(made.data.body).slice(0, 40)}`);
  assert.equal(pointer.ext, 'png');
  assert.ok(isPictureBody(made.data.body));
  // The database keeps the pointer and a row, not the picture.
  const row = await store.sql.get('select * from files where id = ?', pointer.id);
  assert.equal(row?.resource_id, made.data.id);
  assert.equal(Number(row?.bytes), PNG.length);
  assert.deepEqual(Buffer.from((await files!.get(String(row!.key)))!), PNG);
  assert.ok(!(await store.sql.get(`select id from resources where body like 'data:%'`)));

  const mine = await call('GET', made.data.body);
  assert.equal(mine.status, 200);
  assert.equal(mine.headers.get('content-type'), 'image/png');
  assert.match(mine.headers.get('cache-control')!, /private/);
  assert.deepEqual(mine.bytes, PNG);
  // A private page's picture: Maya (same workspace) and Sam (outside it) get nothing.
  assert.equal((await (await as(maya.id))('GET', made.data.body)).status, 404);
  assert.equal((await (await as(sam.id))('GET', made.data.body)).status, 404);
  // Shared with the workspace, Maya sees it; Sam still does not.
  await store.updateResource(dylan.id, made.data.id, { visibility: 'space' });
  assert.equal((await (await as(maya.id))('GET', made.data.body)).status, 200);
  assert.equal((await (await as(sam.id))('GET', made.data.body)).status, 404);
  // Not signed in.
  const { port } = opened[0].server.address() as AddressInfo;
  const anonymous = await fetch(`http://127.0.0.1:${port}${made.data.body}`);
  assert.equal(anonymous.status, 401);
  // A deleted page's picture is gone with it.
  await store.deleteResource(dylan.id, made.data.id);
  assert.equal((await call('GET', made.data.body)).status, 404);
});

test('files: pictures on a canvas, replacing one, and copying a pointer', async () => {
  const { store, dylan, maya, sam, launch, as } = await setup();
  const canvas = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'canvas',
    body: '',
  });
  const image = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'image',
    parentId: canvas.id,
    body: dataUrl(),
  });
  assert.ok(filePointer(image.body));
  const second = Buffer.concat([PNG, Buffer.from([0])]);
  await store.updateResource(dylan.id, image.id, { body: dataUrl(second) });
  const after = (await store.resource(image.id))!;
  assert.notEqual(after.body, image.body);
  assert.deepEqual((await (await as(maya.id))('GET', after.body)).bytes, second);
  // A pointer to someone else's file is copied, so the copy is read under its own page.
  const copy = await store.createResource(maya.id, {
    spaceId: launch.id,
    kind: 'asset',
    body: after.body,
    visibility: 'private',
  });
  assert.notEqual(copy.body, after.body);
  assert.deepEqual((await (await as(maya.id))('GET', copy.body)).bytes, second);
  assert.equal((await (await as(dylan.id))('GET', copy.body)).status, 404);
  // A pointer to a file you cannot read is refused.
  const other = await store.createProject(sam.id, 'Other');
  await assert.rejects(
    store.createResource(sam.id, { spaceId: other.id, kind: 'asset', body: copy.body }),
    /not available/,
  );
  // Only pictures go on a canvas as images.
  await assert.rejects(
    store.createResource(dylan.id, {
      spaceId: launch.id,
      kind: 'image',
      parentId: canvas.id,
      body: dataUrl(PNG, 'text/html'),
    }),
    /not an image/,
  );
});

test('files: uploads over the limit are refused with 413', async () => {
  const { dylan, launch, as } = await setup({ env: { UPLOAD_LIMIT_MB: '0.001' } });
  const call = await as(dylan.id);
  const big = await call('POST', '/api/resources', {
    spaceId: launch.id,
    kind: 'asset',
    body: dataUrl(Buffer.alloc(4096, 1)),
  });
  assert.equal(big.status, 413);
  assert.match(big.data.error, /larger than/);
  const small = await call('POST', '/api/resources', {
    spaceId: launch.id,
    kind: 'asset',
    body: dataUrl(),
  });
  assert.equal(small.status, 200);
  assert.equal(uploadLimit({}), 10 * 1024 * 1024);
  assert.equal(uploadLimit({ UPLOAD_LIMIT_MB: 'lots' }), 10 * 1024 * 1024);
});

test('files: without a file store (the in-page build) pictures stay inline', async () => {
  const { store, dylan, launch } = await setup({ files: null });
  const made = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'asset',
    body: dataUrl(),
  });
  assert.equal(made.body, dataUrl());
});

test('files: inline pictures are moved out once, and keep showing', async () => {
  const { store, dylan, launch, as } = await setup();
  // Pages saved before the file store: written inline, as older versions did.
  const old = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'asset',
    body: 'x',
  });
  await store.sql.run('update resources set body = ? where id = ?', dataUrl(), old.id);
  await store.sql.run(
    `insert into revisions (id, resource_id, title, body, author_id, created_at) values ('rev-1', ?, 'Old', ?, ?, ?)`,
    old.id,
    dataUrl(),
    dylan.id,
    new Date().toISOString(),
  );
  // Still shown as it is until it is moved.
  assert.equal((await store.resource(old.id))!.body, dataUrl());
  const moved = await store.moveInlineFiles();
  assert.deepEqual(moved, { pages: 1, revisions: 1, bytes: 2 * PNG.length });
  const body = (await store.resource(old.id))!.body;
  assert.ok(filePointer(body));
  assert.deepEqual((await (await as(dylan.id))('GET', body)).bytes, PNG);
  const revision = await store.sql.get(`select body from revisions where id = 'rev-1'`);
  assert.ok(filePointer(String(revision!.body)));
  assert.deepEqual(await store.moveInlineFiles(), { pages: 0, revisions: 0, bytes: 0 });
});

test('files: a purged page takes its files with it; exports carry the picture itself', async () => {
  const { store, files, dylan, launch } = await setup();
  const made = await store.createResource(dylan.id, {
    spaceId: launch.id,
    kind: 'asset',
    body: dataUrl(),
  });
  const exported = await exportMyData(store, dylan.id);
  assert.equal(exported.pages.find((p) => p.id === made.id)!.body, dataUrl());
  const row = (await store.sql.get('select key from files'))!;
  await store.deleteResource(dylan.id, made.id);
  await store.sql.run(
    'update resources set updated_at = ? where id = ?',
    '2000-01-01T00:00:00.000Z',
    made.id,
  );
  assert.deepEqual(await purgeDeletedPages(store.sql), [made.id]);
  assert.equal(await store.sweepFiles(), 1);
  assert.equal(await files!.get(String(row.key)), null);
  assert.ok(!(await store.sql.get('select id from files')));
});

test('files: a folder on disk', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-files-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const disk = diskFiles(dir);
  await disk.put('space-1/abc.png', PNG, 'image/png');
  assert.deepEqual(Buffer.from((await disk.get('space-1/abc.png'))!), PNG);
  assert.deepEqual(readdirSync(join(dir, 'space-1')), ['abc.png']);
  await disk.delete('space-1/abc.png');
  await disk.delete('space-1/abc.png');
  assert.equal(await disk.get('space-1/abc.png'), null);
  await assert.rejects(disk.put('../escape.png', PNG, 'image/png'), /Unexpected file key/);
});

test('files: which store the environment picks', () => {
  assert.equal(fileStoreFor({}, ':memory:').kind, 'memory');
  const beside = fileStoreFor({}, '/data/workstation.db');
  assert.equal(beside.kind, 'disk');
  assert.equal(beside.where, '/data/files');
  // On Postgres the folder goes beside WORKSTATION_DB, as backups do.
  assert.equal(
    fileStoreFor({ WORKSTATION_DB: '/data/workstation.db' }, 'postgres://u:p@h/db').where,
    '/data/files',
  );
  assert.equal(fileStoreFor({ FILES_DIR: '/srv/files' }, ':memory:').where, '/srv/files');
  const s3 = fileStoreFor(
    {
      S3_BUCKET: 'pictures',
      S3_ENDPOINT: 'https://storage.example.com',
      S3_ACCESS_KEY_ID: 'id',
      S3_SECRET_ACCESS_KEY: 'secret',
    },
    ':memory:',
  );
  assert.equal(s3.kind, 's3');
  assert.equal(s3.where, 'bucket pictures at storage.example.com');
  assert.throws(() => fileStoreFor({ S3_BUCKET: 'pictures' }, ':memory:'), /half set up/);
});

/** A stand-in S3 service: keeps objects by path and checks each request is signed. */
async function fakeS3() {
  const objects = new Map<string, { bytes: Buffer; type: string }>();
  const seen: string[] = [];
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const auth = String(req.headers.authorization ?? '');
    seen.push(`${req.method} ${req.headers.host} ${req.url}`);
    if (!auth.startsWith('AWS4-HMAC-SHA256 Credential=id/') || !req.headers['x-amz-date']) {
      res.writeHead(403).end('unsigned');
      return;
    }
    const key = req.url!;
    if (req.method === 'PUT') {
      objects.set(key, { bytes: Buffer.concat(chunks), type: String(req.headers['content-type']) });
      res.writeHead(200).end();
    } else if (req.method === 'GET') {
      const object = objects.get(key);
      if (!object) res.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>');
      else res.writeHead(200, { 'content-type': object.type }).end(object.bytes);
    } else if (req.method === 'DELETE') {
      objects.delete(key);
      res.writeHead(204).end();
    } else res.writeHead(405).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => server.close());
  return { objects, seen, port: (server.address() as AddressInfo).port };
}

test('files: an S3-compatible bucket, through the app', async () => {
  const s3 = await fakeS3();
  const bucket = s3Files({
    bucket: 'pictures',
    endpoint: `http://127.0.0.1:${s3.port}`,
    accessKeyId: 'id',
    secretAccessKey: 'secret',
    region: 'auto',
    pathStyle: true,
  });
  const { dylan, launch, as } = await setup({ files: bucket });
  const call = await as(dylan.id);
  const made = await call('POST', '/api/resources', {
    spaceId: launch.id,
    kind: 'asset',
    body: dataUrl(),
  });
  const pointer = filePointer(made.data.body)!;
  const key = `/pictures/${launch.id}/${pointer.id}.png`;
  assert.deepEqual(s3.objects.get(key)?.bytes, PNG);
  assert.equal(s3.objects.get(key)?.type, 'image/png');
  assert.deepEqual((await call('GET', made.data.body)).bytes, PNG);
  await bucket.delete(key.replace('/pictures/', ''));
  assert.equal(s3.objects.size, 0);
  assert.equal(await bucket.get(key.replace('/pictures/', '')), null);
  // Virtual-hosted addressing puts the bucket in the host name.
  const hosted = s3Files({
    bucket: 'pictures',
    endpoint: `http://localhost:${s3.port}`,
    accessKeyId: 'id',
    secretAccessKey: 'secret',
    region: 'auto',
    pathStyle: false,
  });
  await hosted.put('a/b.png', PNG, 'image/png').catch(() => {});
  // pictures.localhost resolves to this machine on most systems; if it does, the host carries the bucket.
  const last = s3.seen.at(-1)!;
  if (last.startsWith('PUT pictures.localhost'))
    assert.match(last, /^PUT pictures\.localhost:\d+ \/a\/b\.png$/);
});
