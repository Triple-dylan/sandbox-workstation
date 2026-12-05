import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { AwsClient } from 'aws4fetch';
import { isPostgresUrl } from './sql/index.ts';
import { databaseTarget } from './database.ts';

/**
 * Where uploaded files (pictures today) are kept, outside the database. The database keeps one
 * `files` row per file, a pointer naming its key here; reads go through the app, which checks the
 * reader may see the page the file belongs to.
 *
 * - With `S3_BUCKET`, `S3_ENDPOINT`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` set: an
 *   S3-compatible bucket (Railway Buckets, Cloudflare R2, AWS S3, MinIO). `S3_REGION` defaults to
 *   `auto`; `S3_PATH_STYLE=1` addresses the bucket as `<endpoint>/<bucket>` instead of
 *   `<bucket>.<endpoint host>`.
 * - Otherwise a folder on disk: `FILES_DIR`, or `files/` beside the SQLite file (`WORKSTATION_DB`,
 *   also when the data is in Postgres).
 * - A database in memory (tests) keeps its files in memory too.
 */
export interface FileStore {
  /** For log lines and /healthz: `s3`, `disk` or `memory`. */
  readonly kind: 's3' | 'disk' | 'memory';
  /** Where, for a log line: never a key or secret. */
  readonly where: string;
  put(key: string, bytes: Uint8Array, type: string): Promise<void>;
  /** The file's bytes, or null if there is no such file. */
  get(key: string): Promise<Uint8Array | null>;
  /** Removes the file; removing one that is already gone is not an error. */
  delete(key: string): Promise<void>;
}

/** The largest upload, in bytes, unless `UPLOAD_LIMIT_MB` says otherwise. */
export const UPLOAD_LIMIT_MB = 10;

/** The most one uploaded file may hold, in bytes: `UPLOAD_LIMIT_MB` (a number above 0), or 10 MB. */
export function uploadLimit(env: NodeJS.ProcessEnv): number {
  const mb = Number(env.UPLOAD_LIMIT_MB?.trim() || UPLOAD_LIMIT_MB);
  return Math.round((Number.isFinite(mb) && mb > 0 ? mb : UPLOAD_LIMIT_MB) * 1024 * 1024);
}

const S3_VARS = ['S3_BUCKET', 'S3_ENDPOINT', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] as const;

/** The file store the environment asks for, for a server whose data is at `database`. */
export function fileStoreFor(env: NodeJS.ProcessEnv, database: string): FileStore {
  const set = S3_VARS.filter((name) => env[name]?.trim());
  if (set.length === S3_VARS.length)
    return s3Files({
      bucket: env.S3_BUCKET!.trim(),
      endpoint: env.S3_ENDPOINT!.trim(),
      accessKeyId: env.S3_ACCESS_KEY_ID!.trim(),
      secretAccessKey: env.S3_SECRET_ACCESS_KEY!.trim(),
      region: env.S3_REGION?.trim() || 'auto',
      pathStyle: /^(1|true|yes)$/i.test(env.S3_PATH_STYLE?.trim() ?? ''),
    });
  if (set.length)
    throw new Error(
      `Object storage is half set up: ${S3_VARS.filter((n) => !set.includes(n)).join(', ')} missing. Set all of ${S3_VARS.join(', ')}, or none to keep files on disk.`,
    );
  const dir = env.FILES_DIR?.trim();
  if (dir) return diskFiles(dir);
  if (database === ':memory:') return memoryFiles();
  // On Postgres the folder goes beside WORKSTATION_DB (the volume, in the Docker image).
  const sqliteFile = isPostgresUrl(database)
    ? databaseTarget({ ...env, DATABASE_URL: '' })
    : database;
  return diskFiles(join(dirname(sqliteFile), 'files'));
}

/** Files kept in memory, gone when the server stops. Tests only. */
export function memoryFiles(): FileStore {
  const files = new Map<string, Uint8Array>();
  return {
    kind: 'memory',
    where: 'memory',
    async put(key, bytes) {
      files.set(key, new Uint8Array(bytes));
    },
    async get(key) {
      return files.get(key) ?? null;
    },
    async delete(key) {
      files.delete(key);
    },
  };
}

// Keys are made by the server (`<space id>/<file id>.<ext>`); anything else is refused.
const safeKey = (key: string) => {
  if (!/^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+(\.[a-z0-9]+)?)*$/.test(key))
    throw new Error(`Unexpected file key ${JSON.stringify(key)}`);
  return key;
};

const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

/** Files in a folder on disk, one subfolder per space. */
export function diskFiles(dir: string): FileStore {
  return {
    kind: 'disk',
    where: dir,
    async put(key, bytes) {
      const path = join(dir, safeKey(key));
      await mkdir(dirname(path), { recursive: true });
      // Written whole under a temporary name first, so a reader never sees half a file.
      const temp = `${path}.${process.pid}.part`;
      await writeFile(temp, bytes);
      await rename(temp, path);
    },
    async get(key) {
      try {
        return new Uint8Array(await readFile(join(dir, safeKey(key))));
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
    async delete(key) {
      try {
        await unlink(join(dir, safeKey(key)));
      } catch (error) {
        if (!missing(error)) throw error;
      }
    },
  };
}

export type S3Options = {
  bucket: string;
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  pathStyle: boolean;
};

/** Files in an S3-compatible bucket, signed with the bucket's keys (AWS Signature Version 4). */
export function s3Files(options: S3Options): FileStore {
  const endpoint = new URL(
    /^https?:\/\//.test(options.endpoint) ? options.endpoint : `https://${options.endpoint}`,
  );
  const client = new AwsClient({
    accessKeyId: options.accessKeyId,
    secretAccessKey: options.secretAccessKey,
    service: 's3',
    region: options.region,
    retries: 2,
  });
  const base = endpoint.pathname.replace(/\/+$/, '');
  const url = (key: string) =>
    options.pathStyle
      ? `${endpoint.origin}${base}/${encodeURIComponent(options.bucket)}/${safeKey(key)}`
      : `${endpoint.protocol}//${options.bucket}.${endpoint.host}${base}/${safeKey(key)}`;
  const fail = async (what: string, response: Response) => {
    const text = (await response.text().catch(() => '')).slice(0, 300);
    return new Error(`Object storage ${what} failed: ${response.status} ${text}`);
  };
  return {
    kind: 's3',
    where: `bucket ${options.bucket} at ${endpoint.host}`,
    async put(key, bytes, type) {
      const response = await client.fetch(url(key), {
        method: 'PUT',
        body: new Uint8Array(bytes),
        headers: { 'content-type': type, 'content-length': String(bytes.byteLength) },
      });
      if (!response.ok) throw await fail('upload', response);
      await response.arrayBuffer();
    },
    async get(key) {
      const response = await client.fetch(url(key));
      if (response.status === 404) {
        await response.arrayBuffer();
        return null;
      }
      if (!response.ok) throw await fail('read', response);
      return new Uint8Array(await response.arrayBuffer());
    },
    async delete(key) {
      const response = await client.fetch(url(key), { method: 'DELETE' });
      if (!response.ok && response.status !== 404) throw await fail('delete', response);
      await response.arrayBuffer();
    },
  };
}

/** A `data:` URL's type and bytes, or null if it is not a base64 `data:` URL. */
export function decodeDataUrl(body: string): { type: string; bytes: Uint8Array } | null {
  const m = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)(?:;[a-z0-9=._-]+)*;base64,/i.exec(body);
  if (!m) return null;
  const bytes = Buffer.from(body.slice(m[0].length), 'base64');
  return { type: m[1].toLowerCase(), bytes: new Uint8Array(bytes) };
}

/** How many bytes a base64 `data:` URL holds, without decoding it. */
export function dataUrlBytes(body: string) {
  const comma = body.indexOf(',');
  const payload = body.length - comma - 1;
  const padding = body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((payload * 3) / 4) - padding);
}
