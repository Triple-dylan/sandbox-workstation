import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

/**
 * The local connector (`connector/`), served as an npm package so anyone can run it with one
 * command and nothing published anywhere:
 *
 *   SANDBOX_TOKEN=sbx_… npx -y https://<this Sandbox>/connect/sandbox-connect.tgz claude --sandbox https://<this Sandbox>
 *
 * The tarball is built once, in memory, from the files in `connector/` (npm's layout: everything
 * under `package/`), so it always matches the code this server runs.
 */
export const CONNECTOR_PATH = '/connect/sandbox-connect.tgz';
const FILES = ['package.json', 'sandbox-connect.mjs'];
const folder = new URL('../connector/', import.meta.url);

/** One ustar entry: a 512-byte header, then the contents padded to 512 bytes. */
function entry(name: string, data: Buffer, mode: number, mtime: number) {
  const header = Buffer.alloc(512);
  const put = (text: string, at: number, length: number) =>
    header.write(text, at, Math.min(Buffer.byteLength(text), length), 'utf8');
  const octal = (n: number, length: number) => n.toString(8).padStart(length - 1, '0') + '\0';
  put(name, 0, 100);
  put(octal(mode, 8), 100, 8);
  put(octal(0, 8), 108, 8);
  put(octal(0, 8), 116, 8);
  put(octal(data.length, 12), 124, 12);
  put(octal(mtime, 12), 136, 12);
  header.fill(' ', 148, 156);
  put('0', 156, 1);
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  let sum = 0;
  for (const byte of header) sum += byte;
  put(octal(sum, 7) + ' ', 148, 8);
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([header, data, padding]);
}

let built: Buffer | null = null;
/** The connector as a gzipped npm package tarball. */
export function connectorTarball() {
  if (built) return built;
  const mtime = Math.floor(Date.now() / 1000);
  const parts = FILES.map((name) =>
    entry(
      `package/${name}`,
      readFileSync(new URL(name, folder)),
      name.endsWith('.mjs') ? 0o755 : 0o644,
      mtime,
    ),
  );
  built = gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
  return built;
}
