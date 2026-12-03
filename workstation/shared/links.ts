import type { Resource } from './types.ts';

/**
 * `[[links]]` between pages, as Obsidian and Markdown knowledge bases like Mimir's Well write
 * them: `[[name]]`, `[[name|shown text]]` or `[[name#heading]]`, where the name is usually the
 * other note's file name. The editor saves the brackets escaped (`\[\[name\]\]`), so both count.
 */
export type WikiLink = {
  /** Where it points, as written: no heading, no `.md`. */
  target: string;
  /** What it shows: the text after `|`, or the target. */
  text: string;
  /** Where the whole `[[…]]` starts and how long it is, in the text searched. */
  index: number;
  length: number;
  /** Where the shown text starts and ends inside it, for drawing the rest quietly. */
  shownFrom: number;
  shownTo: number;
};

const LINK = /\\?\[\\?\[([^\]\n|\\#]+)(#[^\]\n|\\]*)?(?:\|([^\]\n\\]+))?\\?\]\\?\]/g;

export function wikiLinks(text: string): WikiLink[] {
  const found: WikiLink[] = [];
  for (const m of text.matchAll(LINK)) {
    const raw = m[1].trim();
    const target = raw.replace(/\.md$/i, '');
    if (!target) continue;
    const open = /^\\?\[\\?\[/.exec(m[0])![0].length;
    const where = m[1] + (m[2] ?? '');
    const shown = m[3] ?? where;
    const start = m[3] === undefined ? open : open + where.length + 1;
    found.push({
      target,
      text: (m[3] ?? raw).trim(),
      index: m.index!,
      length: m[0].length,
      shownFrom: m.index! + start,
      shownTo: m.index! + start + shown.length,
    });
  }
  return found;
}

/** A file-name-like form of a title: what a knowledge base names a note's file. */
export function slugOf(title: string) {
  return title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** The values of an `aliases` field: `[A, B]`, `A, B` or one name, quotes taken off. */
export function aliasesOf(page: Pick<Resource, 'fields'>) {
  const value = page.fields?.find(([k]) => k.toLowerCase() === 'aliases')?.[1] ?? '';
  return value
    .replace(/^\[|\]$/g, '')
    .split(',')
    .map((a) => a.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);
}

/**
 * Finds the page a link points to among `pages`. A page's link name (a synced file's name) comes
 * first, then its `aliases`, then its title, written as is or as a file name would be.
 */
export function linkResolver<T extends Pick<Resource, 'id' | 'title' | 'name' | 'fields'>>(
  pages: T[],
) {
  const byName = new Map<string, T>();
  const byAlias = new Map<string, T>();
  const byTitle = new Map<string, T>();
  const add = (map: Map<string, T>, key: string, page: T) => {
    const k = key.trim().toLowerCase();
    if (k && !map.has(k)) map.set(k, page);
  };
  for (const page of pages) {
    if (page.name) add(byName, page.name, page);
    for (const alias of aliasesOf(page)) add(byAlias, alias, page);
    add(byTitle, page.title, page);
    add(byTitle, slugOf(page.title), page);
  }
  return (target: string): T | undefined => {
    const key = target.trim().toLowerCase().replace(/\.md$/, '');
    // A path like "people/lucas" names the file at its end.
    const last = key.split('/').pop()!;
    return (
      byName.get(key) ??
      byName.get(last) ??
      byAlias.get(key) ??
      byTitle.get(key) ??
      byTitle.get(last) ??
      byTitle.get(slugOf(last))
    );
  };
}
