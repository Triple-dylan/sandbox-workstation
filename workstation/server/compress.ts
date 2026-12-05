import { brotliCompress, constants, gzip } from 'node:zlib';

/**
 * Response compression. JSON from `send()` is compressed as it goes out, off the main thread;
 * built files are compressed once at build time (scripts/precompress.mjs) and served as they are.
 * Event streams never come through here, so live updates are not held back.
 */

export type Encoding = 'br' | 'gzip';

/** Below this, compressing saves less than it costs. */
export const COMPRESS_MIN_BYTES = 1024;

/** Brotli when the client takes it, gzip otherwise, nothing when it takes neither. */
export function pickEncoding(accept: string | string[] | undefined): Encoding | null {
  const wanted = new Map<string, number>();
  for (const part of String(accept ?? '').split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    if (!name) continue;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    wanted.set(name, q ? Number(q.slice(2)) || 0 : 1);
  }
  const takes = (name: string) => (wanted.get(name) ?? wanted.get('*') ?? 0) > 0;
  if (takes('br')) return 'br';
  if (takes('gzip')) return 'gzip';
  return null;
}

/**
 * Compresses a response body. Measured on a 4.3 MB snapshot: brotli quality 4 gives 373 KB in
 * 62 ms, smaller and faster than quality 5; gzip level 4 gives 1.21 MB in 83 ms where level 6
 * takes 223 ms for 3% less. The top settings are kept for build time, where they cost nothing
 * per request.
 */
export function compress(body: Buffer, encoding: Encoding): Promise<Buffer> {
  // Plain callbacks rather than promisify: the in-page build has no zlib, and must not touch it
  // until something is compressed, which there never happens.
  return new Promise((resolve, reject) => {
    const done = (error: Error | null, out: Buffer) => (error ? reject(error) : resolve(out));
    if (encoding === 'gzip') return gzip(body, { level: 4 }, done);
    brotliCompress(
      body,
      {
        params: {
          [constants.BROTLI_PARAM_QUALITY]: 4,
          [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
          [constants.BROTLI_PARAM_SIZE_HINT]: body.length,
        },
      },
      done,
    );
  });
}

/** File types worth compressing; images and fonts already are. */
export const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.svg', '.json', '.webmanifest']);
