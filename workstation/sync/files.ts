import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, posix, relative, sep } from 'node:path';

/**
 * How a Sandbox doc and a Markdown file map onto each other.
 *
 * A file is [front matter] [# Title] body. The front matter (YAML between `---` lines, as many
 * knowledge bases keep) stays in the file only: Sandbox shows the body, and the front matter is
 * put back whenever the file is rewritten. A leading `# Heading` is the page's title, so renaming
 * either side renames the other. A file without one takes its title from its name when it is
 * first brought in.
 */
export type Parsed = { front: string; title: string | null; body: string };

/** Line endings and trailing space don't count as a change, either side. */
export const normal = (text: string) => text.replace(/\r\n?/g, '\n').replace(/\s+$/, '');

export function parseFile(text: string): Parsed {
  let rest = text.replace(/\r\n?/g, '\n');
  let front = '';
  const fm = /^---\n[\s\S]*?\n---[ \t]*(\n|$)/.exec(rest);
  if (fm) {
    front = fm[0].replace(/\n?$/, '\n');
    rest = rest.slice(fm[0].length);
  }
  const lead = /^\s*/.exec(rest)![0];
  const h1 = /^# +(.+?)[ \t]*#*[ \t]*(\n|$)/.exec(rest.slice(lead.length));
  if (h1)
    return {
      front,
      title: h1[1].trim(),
      body: normal(rest.slice(lead.length + h1[0].length).replace(/^\s*\n/, '')),
    };
  return { front, title: null, body: normal(rest) };
}

export function formatFile(front: string, title: string | null, body: string) {
  const parts = [front ? front.replace(/\n*$/, '\n') : ''];
  if (title !== null) parts.push(`# ${title}\n`);
  const text = normal(body);
  if (text) parts.push(title !== null ? `\n${text}\n` : `${text}\n`);
  return parts.join('');
}

export type Fields = [string, string][];
const FIELD_LINE = /^([A-Za-z_][\w-]{0,39})[ \t]*:[ \t]*(.*?)[ \t]*$/;

/**
 * Front matter as fields, `[name, value]` in order, when every line in it is a plain
 * `name: value` (as Mimir's Well and most notes apps write it). Values are kept as written, so
 * `[a, b]` stays `[a, b]`. Null for front matter with anything else in it (nested values, lists
 * over several lines, comments), which then stays in the file only.
 */
export function frontFields(front: string): Fields | null {
  if (!front) return [];
  const lines = front.replace(/\n$/, '').split('\n').slice(1, -1);
  const fields: Fields = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const m = FIELD_LINE.exec(line);
    if (!m || fields.some(([k]) => k === m[1])) return null;
    fields.push([m[1], m[2]]);
  }
  return fields;
}

/** The front matter with these fields: lines whose value is unchanged stay exactly as they were. */
export function withFields(front: string, fields: Fields) {
  const wanted = new Map(fields);
  const lines = front ? front.replace(/\n$/, '').split('\n').slice(1, -1) : [];
  const out: string[] = [];
  const done = new Set<string>();
  for (const line of lines) {
    const m = FIELD_LINE.exec(line);
    if (!m) {
      if (!line.trim()) out.push(line);
      continue;
    }
    if (!wanted.has(m[1])) continue;
    const value = wanted.get(m[1])!;
    out.push(value === m[2] ? line : `${m[1]}: ${value}`);
    done.add(m[1]);
  }
  for (const [key, value] of fields) if (!done.has(key)) out.push(`${key}: ${value}`);
  if (!out.some((l) => l.trim())) return '';
  return `---\n${out.join('\n')}\n---\n`;
}

/**
 * Fields changed on both sides since `base`, merged name by name: a side that changed a name alone
 * wins, and where both changed the same name differently, `theirs` (Sandbox) wins. `clash` lists those.
 */
export function mergeFields(base: Fields, mine: Fields, theirs: Fields) {
  const b = new Map(base);
  const m = new Map(mine);
  const t = new Map(theirs);
  const merged: Fields = [];
  const clash: string[] = [];
  const keys = [...m.keys(), ...[...t.keys()].filter((k) => !m.has(k))];
  for (const key of keys) {
    const [bv, mv, tv] = [b.get(key), m.get(key), t.get(key)];
    let v: string | undefined;
    if (mv === tv) v = mv;
    else if (mv === bv) v = tv;
    else if (tv === bv) v = mv;
    else {
      v = tv;
      clash.push(key);
    }
    if (v !== undefined) merged.push([key, v]);
  }
  return { merged, clash };
}

/** The file's text with its front matter swapped for `front` ('' for none); the rest as it was. */
export function replaceFront(text: string, front: string) {
  const all = text.replace(/\r\n?/g, '\n');
  const fm = /^---\n[\s\S]*?\n---[ \t]*(\n|$)/.exec(all);
  const rest = fm ? all.slice(fm[0].length) : all;
  return front ? front.replace(/\n*$/, '\n') + rest : rest.replace(/^\n+/, '');
}

export const sameFields = (a: Fields, b: Fields) => JSON.stringify(a) === JSON.stringify(b);

/** A file or folder name for a title: readable, safe on every system, never empty. */
export function nameFor(title: string) {
  const name = title
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s-]+|[.\s]+$/g, '')
    .slice(0, 80);
  return name || 'Untitled';
}

/** A title for a file that has no heading: its name, without the extension. */
export const titleFromPath = (path: string) => posix.basename(path).replace(/\.md$/i, '');

/** A path inside the synced folder that isn't taken yet: "Plan.md", then "Plan (2).md". */
export function freePath(dir: string, name: string, taken: Set<string>, ext = '.md') {
  for (let n = 1; ; n++) {
    const candidate = posix.join(dir, n === 1 ? `${name}${ext}` : `${name} (${n})${ext}`);
    if (!taken.has(candidate.toLowerCase())) {
      taken.add(candidate.toLowerCase());
      return candidate;
    }
  }
}

/** A file name as knowledge bases that link by name like it: "Mimir's Well" → "mimirs-well". */
export function slugFor(title: string) {
  const slug = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['\u2019]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/, '');
  return slug || 'untitled';
}

/** A slug file name that no other file in the synced folder has, in any directory. */
export function freeSlugPath(dir: string, slug: string, taken: Set<string>) {
  const names = new Set([...taken].map((p) => posix.basename(p)));
  for (let n = 1; ; n++) {
    const name = n === 1 ? `${slug}.md` : `${slug}-${n}.md`;
    if (names.has(name)) continue;
    const path = posix.join(dir, name);
    taken.add(path.toLowerCase());
    return path;
  }
}

/** Front matter for a file made from a new page: the template with its title and today's date. */
export function headerFor(template: string, title: string, date = new Date()) {
  const lines = template.replace(/\r\n?/g, '\n').replace(/^\n+|\s+$/g, '');
  if (!lines) return '';
  // A title YAML would misread (a colon, a quote, a leading dash) goes in quotes.
  const safe =
    /^[\w(][^:#"'\n]*$/.test(title) && !/\s$/.test(title) ? title : JSON.stringify(title);
  const text = lines
    .replaceAll('{title}', safe)
    .replaceAll('{date}', date.toISOString().slice(0, 10));
  return `---\n${text}\n---\n`;
}

const SKIP = new Set(['node_modules']);
/** A copy of Sandbox's side of a conflict, left beside the file when git can't merge. */
export const CONFLICT_COPY = /\.sandbox\.md$/i;

/** Every Markdown file under `root`, as paths with `/`, skipping dot folders and node_modules. */
export async function scan(root: string, ignore: string[] = []): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || SKIP.has(entry.name)) continue;
      const full = join(dir, entry.name);
      const rel = relative(root, full).split(sep).join('/');
      if (ignore.some((prefix) => rel === prefix || rel.startsWith(prefix.replace(/\/?$/, '/'))))
        continue;
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && /\.md$/i.test(entry.name) && !CONFLICT_COPY.test(entry.name))
        found.push(rel);
    }
  };
  await walk(root);
  return found.sort();
}

export const readText = async (root: string, path: string) => {
  try {
    return await readFile(join(root, path), 'utf8');
  } catch {
    return null;
  }
};
export async function writeText(root: string, path: string, text: string) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), text);
}
export async function moveFile(root: string, from: string, to: string) {
  await mkdir(dirname(join(root, to)), { recursive: true });
  await rename(join(root, from), join(root, to));
}
export const removeFile = (root: string, path: string) => rm(join(root, path), { force: true });
