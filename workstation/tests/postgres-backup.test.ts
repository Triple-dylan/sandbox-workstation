import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Store } from '../server/store.ts';
import { createApp } from '../server/app.ts';
import { scriptedRuntime } from '../server/agents/scripted.ts';
import {
  backupPostgres,
  listBackups,
  postgresBackupOptions,
  scheduleBackups,
} from '../server/backup.ts';
import { copySqliteToPostgres } from '../server/sql/copy.ts';
import { passageVectors } from '../server/sql/vectors.ts';
import { freshPostgres, freshPostgresUrl, postgresUrl } from './postgres-helper.ts';

test('Postgres backups: a folder is needed, named by BACKUP_DIR or beside WORKSTATION_DB', () => {
  assert.equal(postgresBackupOptions({}), null);
  assert.deepEqual(postgresBackupOptions({ WORKSTATION_DB: '/data/workstation.db' }), {
    dir: '/data/backups',
    keep: 7,
    hour: 3,
  });
  assert.deepEqual(postgresBackupOptions({ BACKUP_DIR: '/srv/copies', BACKUP_KEEP: '2' }), {
    dir: '/srv/copies',
    keep: 2,
    hour: 3,
  });
  assert.equal(
    postgresBackupOptions({ WORKSTATION_DB: '/data/workstation.db', BACKUPS: 'off' }),
    null,
  );
});

test(
  'a Postgres backup is a SQLite file with every row, and copies back into an empty Postgres',
  { skip: !postgresUrl },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sw-pg-backup-'));
    const pg = await freshPostgres();
    const store = await Store.open(pg);
    const again = await freshPostgres();
    try {
      const dylan = await store.createHuman('Dylan');
      const maya = await store.createHuman('Maya');
      const project = await store.createProject(dylan.id, 'Launch');
      await store.addMember(dylan.id, project.id, maya.id);
      const vector = new Float32Array(512).fill(1 / Math.sqrt(512));
      await passageVectors(pg).replace('page', 's1', [{ text: 'hello', vector }]);
      const activity = `insert into seat_activity (agent_id, at, tool, wrote, ok) values ('a', 'now', 'read', 0, 1)`;
      await pg.run(activity);
      await pg.run(activity);

      const options = { dir, keep: 2, hour: 3 };
      const made = await backupPostgres(pg, options, new Date('2026-12-01T03:00:00Z'));
      assert.equal(made.name, 'backup-2026-12-01T030000Z.db');
      assert.deepEqual(readdirSync(dir), [made.name], 'one file, nothing half-written beside it');

      const file = new DatabaseSync(made.path, { readOnly: true });
      try {
        const tables = file
          .prepare(
            `select name from sqlite_master where type = 'table' and name not like 'sqlite_%'`,
          )
          .all()
          .map((r) => String(r.name));
        for (const table of tables)
          assert.equal(
            Number(file.prepare(`select count(*) as n from ${table}`).get()!.n),
            Number((await pg.get(`select count(*) as n from ${table}`))!.n),
            table,
          );
        assert.deepEqual(
          file
            .prepare(`select name from users where kind = 'human' order by rowid`)
            .all()
            .map((r) => r.name),
          ['Dylan', 'Maya'],
        );
        const bytes = file.prepare(`select vector from passage_vectors`).get()!
          .vector as Uint8Array;
        assert.equal(bytes.byteLength, 512 * 4);

        // Back into an empty Postgres, as `npm run db:copy` does, and search finds the passage.
        const report = await copySqliteToPostgres(file, again);
        assert.equal(
          report.copied.users,
          Number((await pg.get(`select count(*) as n from users`))!.n),
        );
        assert.equal(report.skippedVectors, 0);
      } finally {
        file.close();
      }
      const found = await passageVectors(again).nearest(vector, [{ id: 'page', stamp: 's1' }], 1);
      assert.equal(found[0]?.text, 'hello');
      assert.ok(Math.abs(found[0].score - 1) < 1e-5);

      // Older copies beyond `keep` go.
      await backupPostgres(pg, options, new Date('2026-12-02T03:00:00Z'));
      await backupPostgres(pg, options, new Date('2026-12-03T03:00:00Z'));
      assert.deepEqual(
        listBackups(dir).map((b) => b.name),
        ['backup-2026-12-03T030000Z.db', 'backup-2026-12-02T030000Z.db'],
      );
    } finally {
      await pg.close();
      await again.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'a Postgres server takes its nightly copy on start, and owners can take one on demand',
  { skip: !postgresUrl },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sw-pg-backup-app-'));
    const app = await createApp({
      database: await freshPostgresUrl(),
      staticDir: null,
      runtime: scriptedRuntime,
      env: { BACKUP_DIR: dir, BACKUP_OWNERS: 'owner@example.com' },
    });
    try {
      await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
      const health = await (await fetch(`${base}/healthz`)).json();
      assert.deepEqual(health.backups, { count: 0, newest: null, ageHours: null, stale: true });

      const lines: string[] = [];
      const log = { log: (l: string) => lines.push(l), error: (l: string) => lines.push(l) };
      const schedule = scheduleBackups(app.store.sql, postgresBackupOptions({ BACKUP_DIR: dir }), {
        log,
        startDelayMs: 0,
      });
      // A copy of the whole database can take a while on a busy machine: up to 30 s.
      for (let i = 0; i < 1500 && !lines.some((l) => l.startsWith('Backup ')); i++)
        await new Promise((resolve) => setTimeout(resolve, 20));
      schedule.stop();
      assert.match(lines.find((l) => l.startsWith('Backup ')) ?? '', /^Backup saved: /);
      assert.equal(listBackups(dir).length, 1);

      const owner = await app.store.createGoogleUser('g-owner', 'Dylan', 'owner@example.com');
      const cookie = `sw_session=${await app.store.createSession(owner.id)}`;
      const status = await (await fetch(`${base}/api/backups`, { headers: { cookie } })).json();
      assert.equal(status.count, 1);
      const download = await fetch(`${base}/api/backup`, { headers: { cookie } });
      assert.equal(download.status, 200);
      assert.equal(download.headers.get('content-type'), 'application/vnd.sqlite3');
      assert.ok((await download.arrayBuffer()).byteLength > 0);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
