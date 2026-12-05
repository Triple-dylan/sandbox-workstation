// Writes a .br and a .gz copy beside every text file in dist/ at the highest settings, so the
// server sends built files compressed without compressing them per request (server/app.ts).
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { COMPRESS_MIN_BYTES, COMPRESSIBLE } from '../server/compress.ts';

const dir = process.argv[2] ?? new URL('../dist/', import.meta.url).pathname;

let before = 0;
let after = 0;
for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !COMPRESSIBLE.has(extname(entry.name))) continue;
  const file = join(entry.parentPath, entry.name);
  const body = await readFile(file);
  if (body.length < COMPRESS_MIN_BYTES) continue;
  const br = brotliCompressSync(body, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
      [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
      [constants.BROTLI_PARAM_SIZE_HINT]: body.length,
    },
  });
  await writeFile(`${file}.br`, br);
  await writeFile(`${file}.gz`, gzipSync(body, { level: 9 }));
  before += body.length;
  after += br.length;
}
console.log(
  `precompress: ${Math.round(before / 1024)} KB of text → ${Math.round(after / 1024)} KB brotli`,
);
