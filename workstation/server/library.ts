import http from 'node:http';
import https from 'node:https';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { isIP } from 'node:net';
import { isPrivateAddress } from './browser/guard.ts';
import { InputError, type Store } from './store.ts';
import { isPage, type BrowserBody, type Id, type Resource } from '../shared/types.ts';
import { sheetText } from '../shared/formula.ts';
import { Retriever, type Passage } from './agents/retrieve.ts';
import type { VectorIndex } from './agents/embed.ts';

/**
 * A space's library: what people keep there as context and reference. Files brought in, links
 * saved with the text of the page, notes, and any page someone added. Agents already search every
 * page they can read; the library is how people see, add to and look through that context.
 */

/** What a saved link holds: the page's own title and its readable text. */
export type ReadPage = { url: string; title: string; text: string };

const MAX_BYTES = 2_000_000;
const MAX_TEXT = 60_000;
const TIMEOUT_MS = 12_000;

export class LinkError extends Error {}

/**
 * Reads a web page from the server. Only http and https, only public addresses: the address each
 * connection actually goes to is checked (so a name that later points inside the network is still
 * refused), every redirect is checked again, and nothing larger than 2 MB or slower than 12
 * seconds is read.
 */
export async function readLink(
  raw: string,
  allow: (host: string) => boolean = () => false,
): Promise<ReadPage> {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new InputError('That is not a web address.');
  }
  for (let hop = 0; hop < 5; hop++) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:')
      throw new InputError('Only web addresses (http or https) can be saved.');
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const allowed = allow(host);
    if (
      !allowed &&
      (host === 'localhost' ||
        host.endsWith('.localhost') ||
        host.endsWith('.internal') ||
        (isIP(host) && isPrivateAddress(host)))
    )
      throw new InputError('That address is inside a private network, so it cannot be read.');
    const response = await get(url, allowed);
    if (response.status >= 300 && response.status < 400 && response.location) {
      url = new URL(response.location, url);
      continue;
    }
    if (response.status >= 400) throw new LinkError(`The site answered ${response.status}.`);
    const type = response.type.toLowerCase();
    if (/^text\/html|application\/xhtml/.test(type)) {
      const page = pageText(response.body);
      return { url: url.toString(), title: page.title || url.hostname, text: page.text };
    }
    if (/^text\/(plain|markdown)/.test(type) || type === '')
      return {
        url: url.toString(),
        title: decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() ?? url.hostname),
        text: response.body.slice(0, MAX_TEXT).trim(),
      };
    throw new LinkError(`It is a ${type.split(';')[0]} file, not a page with text to read.`);
  }
  throw new LinkError('It redirected too many times.');
}

function get(url: URL, allowPrivate: boolean) {
  return new Promise<{ status: number; location?: string; type: string; body: string }>(
    (resolve, reject) => {
      const lib = url.protocol === 'https:' ? https : http;
      const request = lib.get(
        url,
        {
          headers: {
            'user-agent': 'Sandbox library (saves a page someone linked)',
            accept: 'text/html,text/plain,text/markdown;q=0.9,*/*;q=0.1',
          },
          // Checks the address the connection really goes to, not only what the name said earlier.
          lookup: (hostname, options, callback) =>
            dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
              if (error) return (callback as any)(error);
              const list = addresses as unknown as LookupAddress[];
              if (!allowPrivate && (!list.length || list.some((a) => isPrivateAddress(a.address))))
                return (callback as any)(
                  new InputError('That address is inside a private network, so it cannot be read.'),
                );
              if ((options as { all?: boolean }).all) return (callback as any)(null, list);
              (callback as any)(null, list[0].address, list[0].family);
            }),
          timeout: TIMEOUT_MS,
        },
        (response) => {
          const status = response.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            response.resume();
            return resolve({ status, location: response.headers.location, type: '', body: '' });
          }
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BYTES) {
              request.destroy();
              return;
            }
            chunks.push(chunk);
          });
          response.on('end', () =>
            resolve({
              status,
              type: String(response.headers['content-type'] ?? ''),
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          );
          response.on('close', () =>
            resolve({
              status,
              type: String(response.headers['content-type'] ?? ''),
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          );
          response.on('error', reject);
        },
      );
      request.on('timeout', () => request.destroy(new LinkError('The site took too long.')));
      request.on('error', (error) =>
        reject(
          error instanceof InputError || error instanceof LinkError
            ? error
            : new LinkError('The site could not be reached.'),
        ),
      );
    },
  );
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  copy: '©',
};
export function decodeEntities(text: string) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === '#') {
      const n =
        code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : whole;
    }
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
}

/**
 * A web page as readable Markdown-ish text: its title, then headings, paragraphs and list items
 * from the article (or the body), without scripts, styles, menus, headers and footers.
 */
export function pageText(html: string): { title: string; text: string } {
  const meta = (name: string) =>
    new RegExp(
      `<meta[^>]+(?:property|name)=["']${name}["'][^>]*content=["']([^"']*)["']|<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${name}["']`,
      'i',
    ).exec(html);
  const found = meta('og:title');
  const title = decodeEntities(
    (found?.[1] ?? found?.[2] ?? /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '')
      .replace(/\s+/g, ' ')
      .trim(),
  ).slice(0, 120);
  const described = meta('description') ?? meta('og:description');
  const description = decodeEntities(described?.[1] ?? described?.[2] ?? '').trim();
  let main =
    /<article[\s\S]*?<\/article>/i.exec(html)?.[0] ??
    /<main[\s\S]*?<\/main>/i.exec(html)?.[0] ??
    /<body[\s\S]*?<\/body>/i.exec(html)?.[0] ??
    html;
  main = main
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(
      /<(script|style|noscript|svg|nav|header|footer|aside|form|iframe|template)\b[\s\S]*?<\/\1>/gi,
      '',
    )
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, n: string, inner: string) => {
      const text = inner.replace(/<[^>]+>/g, '').trim();
      return text ? `\n\n${'#'.repeat(Math.min(3, Number(n) + 1))} ${text}\n\n` : '';
    })
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<\/(p|div|section|li|tr|blockquote|pre|ul|ol|table)>|<br\s*\/?>/gi, '\n')
    .replace(/<(p|div|section|blockquote|pre)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  const text = decodeEntities(main)
    .split('\n')
    .map((line) => line.replace(/[ \t ]+/g, ' ').trim())
    .filter((line, i, all) => line !== '-' && (line || all[i - 1]))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    // List items stay together, one to a line.
    .replace(/^(- .*)\n\n(?=- )/gm, '$1\n')
    .trim();
  return {
    title,
    text: [description && !text.startsWith(description) ? `> ${description}` : '', text]
      .filter(Boolean)
      .join('\n\n')
      .slice(0, MAX_TEXT),
  };
}

/** The pages in a space's library that this person can read, newest change first. */
export async function libraryOf(store: Store, actorId: Id, spaceId: Id): Promise<Resource[]> {
  await store.requireMember(actorId, spaceId);
  return (await store.readableIn(actorId, [spaceId]))
    .filter((r) => inLibrary(r))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Whether a page belongs in the library: added to it, pinned for every agent, or brought in. */
export const inLibrary = (r: Resource) =>
  isPage(r.kind) && !r.role && !r.archived && (!!r.library || !!r.pinned || !!r.source);

/** A saved link: its page made, with the address it came from and what it said. */
export async function saveLink(
  store: Store,
  actorId: Id,
  input: { spaceId: Id; url: string; visibility?: Resource['visibility'] },
  allow?: (host: string) => boolean,
): Promise<{ page: Resource; read: boolean; problem?: string }> {
  await store.requireMember(actorId, input.spaceId);
  let read: ReadPage | null = null;
  let problem: string | undefined;
  try {
    read = await readLink(input.url, allow);
  } catch (error) {
    if (error instanceof InputError) throw error;
    problem = (error as Error).message;
  }
  const url = read?.url ?? new URL(input.url.trim()).toString();
  const host = new URL(url).hostname.replace(/^www\./, '');
  const body = read
    ? `${read.text || '_The page had no text to read._'}`
    : `_Sandbox could not read this page when it was saved: ${problem}_`;
  const page = await store.createResource(actorId, {
    spaceId: input.spaceId,
    kind: 'doc',
    title: read?.title || host,
    body,
    visibility: input.visibility,
    source: { name: host, type: 'link', url },
    library: true,
  });
  return { page, read: !!read, ...(problem ? { problem } : {}) };
}

/** A library page as plain text, for searching: what an agent would read of it. */
export function libraryText(r: Resource): string {
  try {
    if (r.kind === 'asset' && r.body.startsWith('data:')) return r.title;
    if (r.kind === 'sheet') return sheetText(JSON.parse(r.body).rows as string[][]);
    if (r.kind === 'deck')
      return (JSON.parse(r.body).slides as { title: string; body: string }[])
        .map((s, i) => `Slide ${i + 1}: ${s.title}\n${s.body}`)
        .join('\n\n');
    if (r.kind === 'browser') {
      const b = JSON.parse(r.body) as BrowserBody;
      return `${b.tabs[b.active]?.title ?? ''}\n${b.text}`;
    }
    if (r.kind === 'canvas') return r.title;
  } catch {
    return r.title;
  }
  return r.body;
}

/** A match in the library: the page and the passage that matched. */
export type LibraryHit = { pageId: Id; title: string; kind: string; text: string };

/**
 * Looks through a space's library for words or meaning: keyword passages (BM25), merged with
 * meaning search when vectors are available. The same search agents use for their context.
 */
export async function searchLibrary(
  store: Store,
  actorId: Id,
  spaceId: Id,
  query: string,
  vectors: VectorIndex | null,
): Promise<LibraryHit[]> {
  if (!query.trim()) return [];
  const items = await libraryOf(store, actorId, spaceId);
  const pages = items.map((r) => ({
    id: r.id,
    stamp: r.updatedAt,
    title: r.title,
    kind: r.kind,
    text: libraryText(r),
  }));
  const keyword = new Retriever().search(query, pages, 12);
  let found: Passage[] = keyword;
  if (vectors)
    try {
      await vectors.refresh(pages);
      found = await vectors.search(query, pages, keyword, 12);
    } catch {
      // Meaning search is extra; keyword results stand alone when it fails.
    }
  // Passages name their page by title; two pages may share one, so the passage's text decides.
  return found.flatMap((p) => {
    const named = pages.filter((x) => x.title === p.title && x.kind === p.kind);
    const page =
      named.find((x) => `${x.title}\n${x.text}`.includes(p.text.slice(0, 80))) ?? named[0];
    return page ? [{ pageId: page.id, title: p.title, kind: p.kind, text: p.text }] : [];
  });
}
