import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openDb } from './db.ts';
import { copyPostgresToSqlite } from './sql/copy.ts';
import type { Sql } from './sql/index.ts';

/** Where nightly copies of the database go, how many are kept, and the hour (UTC) they are taken. */
export type BackupOptions = { dir: string; keep: number; hour: number };

export type Backup = { name: string; path: string; bytes: number; takenAt: string };

const NAME = /^backup-(\d{4}-\d{2}-\d{2})T(\d{2})(\d{2})(\d{2})Z\.db$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Backups are on for any database on disk, in a `backups` folder beside it, unless `BACKUPS=off`.
 * `BACKUP_DIR`, `BACKUP_KEEP` (default 7) and `BACKUP_HOUR` (UTC, default 3) change the defaults.
 */
export function backupOptions(dbPath: string, env: NodeJS.ProcessEnv): BackupOptions | null {
  if (dbPath === ':memory:' || env.BACKUPS?.trim().toLowerCase() === 'off') return null;
  const keep = Number.parseInt(env.BACKUP_KEEP ?? '', 10);
  const hour = Number.parseInt(env.BACKUP_HOUR ?? '', 10);
  return {
    dir: env.BACKUP_DIR?.trim() || join(dirname(dbPath), 'backups'),
    keep: Number.isFinite(keep) && keep >= 1 ? keep : 7,
    hour: Number.isFinite(hour) && hour >= 0 && hour <= 23 ? hour : 3,
  };
}

/** The finished copies in the folder, newest first. Half-written ones are never listed. */
export function listBackups(dir: string): Backup[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .map((name) => ({ name, match: NAME.exec(name) }))
    .filter((n): n is { name: string; match: RegExpExecArray } => !!n.match)
    .sort((a, b) => (a.name < b.name ? 1 : -1))
    .map(({ name, match }) => {
      const path = join(dir, name);
      const [, day, h, m, s] = match;
      return { name, path, bytes: statSync(path).size, takenAt: `${day}T${h}:${m}:${s}Z` };
    });
}

const stamp = (at: Date) => at.toISOString().slice(0, 19).replaceAll(':', '') + 'Z';

/**
 * Takes a consistent copy of the database with `VACUUM INTO`, while the app keeps running, then
 * removes the oldest copies beyond `keep`. The copy is written under a temporary name and renamed
 * when complete, so a crash never leaves a broken file that looks like a backup.
 */
export function backupNow(dbPath: string, options: BackupOptions, at = new Date()): Backup {
  const { path, partial } = startBackup(options, at);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('pragma busy_timeout = 10000');
    db.prepare('vacuum into ?').run(partial);
  } finally {
    db.close();
  }
  return finishBackup(path, partial, options, at);
}

/**
 * Backs up a Postgres database into the same kind of file as a SQLite server's backup: a SQLite
 * database with every row, read from one snapshot while the app keeps running. It goes back into
 * an empty Postgres with `npm run db:copy -- <file> <postgres://…>`. Same temporary name, rename
 * and pruning as `backupNow`.
 */
export async function backupPostgres(
  sql: Sql,
  options: BackupOptions,
  at = new Date(),
): Promise<Backup> {
  const { path, partial } = startBackup(options, at);
  try {
    const db = openDb(partial);
    try {
      await copyPostgresToSqlite(sql, db);
      // One self-contained file, with nothing left in a write-ahead log beside it.
      db.exec('pragma journal_mode = delete');
    } finally {
      db.close();
    }
  } catch (error) {
    for (const suffix of ['', '-wal', '-shm']) rmSync(partial + suffix, { force: true });
    throw error;
  }
  return finishBackup(path, partial, options, at);
}

/** A backup of whichever database the server runs on: a SQLite file's path, or Postgres. */
export async function takeBackup(source: string | Sql, options: BackupOptions, at = new Date()) {
  return typeof source === 'string'
    ? backupNow(source, options, at)
    : backupPostgres(source, options, at);
}

function startBackup(options: BackupOptions, at: Date) {
  mkdirSync(options.dir, { recursive: true });
  const path = join(options.dir, `backup-${stamp(at)}.db`);
  const partial = `${path}.partial`;
  rmSync(partial, { force: true });
  return { path, partial };
}

function finishBackup(path: string, partial: string, options: BackupOptions, at: Date): Backup {
  renameSync(partial, path);
  for (const old of listBackups(options.dir).slice(options.keep)) rmSync(old.path, { force: true });
  const name = path.slice(options.dir.length + 1);
  return { name, path, bytes: statSync(path).size, takenAt: at.toISOString().slice(0, 19) + 'Z' };
}

/** The next time the clock reads `hour`:00 UTC, strictly after `now`. */
export function nextRun(now: Date, hour: number): Date {
  const next = new Date(now);
  next.setUTCHours(hour, 0, 0, 0);
  if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return next;
}

/** True when there is no copy from the last day, so one should be taken soon after starting. */
export function isDue(dir: string, now = new Date()): boolean {
  const newest = listBackups(dir)[0];
  return !newest || now.getTime() - Date.parse(newest.takenAt) >= DAY_MS;
}

/** A copy older than this means a nightly backup was missed. */
const STALE_HOURS = 26;

/**
 * On Postgres the copies need a folder on disk, named by `BACKUP_DIR` or as the folder of
 * `WORKSTATION_DB` (the Docker image sets it to the volume). With neither, the app takes none and
 * `/healthz` says so rather than reporting backups that don't exist.
 */
export const POSTGRES_BACKUPS = {
  takenBy: 'postgres host',
  note: "This server's data is in Postgres and no folder is set for its nightly copies. Set BACKUP_DIR, or back it up at its host (pg_dump).",
} as const;

/**
 * Where a Postgres server keeps its nightly copies: in `BACKUP_DIR`, or in a `backups` folder
 * beside `WORKSTATION_DB`. Off (null) when neither is set, or with `BACKUPS=off`.
 */
export function postgresBackupOptions(env: NodeJS.ProcessEnv): BackupOptions | null {
  const home = env.BACKUP_DIR?.trim() || env.WORKSTATION_DB?.trim();
  return home ? backupOptions(home, env) : null;
}

/**
 * What `/healthz` says about backups: how many are kept, when the newest was taken and how old it
 * is. No paths, since the health line is public. Nothing when backups are off.
 */
export function backupHealth(options: BackupOptions | null, now = new Date()) {
  if (!options) return {};
  const kept = listBackups(options.dir);
  const newest = kept[0];
  const ageHours = newest
    ? Math.round(((now.getTime() - Date.parse(newest.takenAt)) / 3_600_000) * 10) / 10
    : null;
  return {
    backups: {
      count: kept.length,
      newest: newest?.takenAt ?? null,
      ageHours,
      stale: ageHours === null || ageHours > STALE_HOURS,
    },
  };
}

type Log = Pick<Console, 'log' | 'error'>;

/**
 * Takes a backup every night at the set hour, and one shortly after starting when the newest copy
 * is more than a day old (a restart can land on the nightly hour). A failed backup is logged and
 * the app carries on.
 */
export function scheduleBackups(
  source: string | Sql,
  options: BackupOptions | null,
  { log = console as Log, startDelayMs = 60_000 }: { log?: Log; startDelayMs?: number } = {},
) {
  if (!options) return { stop() {} };
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let stopped = false;
  const later = (ms: number, run: () => void) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!stopped) run();
    }, ms);
    timer.unref();
    timers.add(timer);
  };
  let running = false;
  const take = async () => {
    // A copy still being written (a large Postgres) is not started over.
    if (running) return;
    running = true;
    try {
      const backup = await takeBackup(source, options);
      log.log(`Backup saved: ${backup.path} (${backup.bytes} bytes).`);
    } catch (error) {
      log.error(`Backup failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      running = false;
    }
  };
  const nightly = () => {
    later(nextRun(new Date(), options.hour).getTime() - Date.now(), () => {
      void take();
      nightly();
    });
  };
  log.log(
    `Backups: nightly at ${String(options.hour).padStart(2, '0')}:00 UTC into ${options.dir}, keeping ${options.keep}.`,
  );
  if (isDue(options.dir)) later(startDelayMs, () => void take());
  nightly();
  return {
    stop() {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}
