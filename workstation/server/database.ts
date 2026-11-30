import { fileURLToPath } from 'node:url';
import { isPostgresUrl } from './sql/index.ts';

/**
 * Where the server keeps its data. `DATABASE_URL` set to a `postgres://` URL means Postgres;
 * unset, a SQLite file: `WORKSTATION_DB`, or `data/workstation.db` beside the server.
 */
export function databaseTarget(env: NodeJS.ProcessEnv): string {
  const url = env.DATABASE_URL?.trim();
  if (url) {
    if (!isPostgresUrl(url))
      throw new Error('DATABASE_URL must be a postgres:// URL. Unset it to use a SQLite file.');
    return url;
  }
  return env.WORKSTATION_DB ?? fileURLToPath(new URL('../data/workstation.db', import.meta.url));
}

/** The database for a log line: never the password, and no more of a URL than its host and name. */
export function describeDatabase(target: string): string {
  if (target === ':memory:') return 'in memory';
  if (!isPostgresUrl(target)) return target;
  try {
    const url = new URL(target);
    return `Postgres at ${url.hostname}${url.port ? `:${url.port}` : ''}${url.pathname}`;
  } catch {
    return 'Postgres';
  }
}
