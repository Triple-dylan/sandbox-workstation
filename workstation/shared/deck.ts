import * as Y from 'yjs';
import type { DeckBody } from './types.ts';

/**
 * A deck as a shared edit history (Yjs), so several people and agents change one at once and keep
 * each other's work. The slides' order is a list of ids; each slide holds its title and its text
 * as live text, so two people in different boxes, or in the same box, both keep what they typed.
 * The page's saved JSON (`DeckBody`) is read from it and stays the form agents, search and
 * history see.
 */
export type Slide = DeckBody['slides'][number];

const order = (doc: Y.Doc) => doc.getArray<string>('order');
const slideMap = (doc: Y.Doc) => doc.getMap<Y.Map<Y.Text>>('slides');
const newId = () => `s${Math.random().toString(36).slice(2, 12)}${Date.now().toString(36)}`;

/** A deck's slides from its saved JSON; none when it holds none. */
export function parseDeck(body: string): Slide[] {
  try {
    const slides = (JSON.parse(body) as Partial<DeckBody> | null)?.slides;
    if (!Array.isArray(slides)) return [];
    return slides.map((s) => ({
      title: typeof s?.title === 'string' ? s.title : '',
      body: typeof s?.body === 'string' ? s.body : '',
    }));
  } catch {
    return [];
  }
}
export const deckJson = (slides: Slide[]) => JSON.stringify({ slides });

/** The slides' ids in order. A slide moved by two people at once is shown once. */
export function slideIds(doc: Y.Doc): string[] {
  const seen = new Set<string>();
  const map = slideMap(doc);
  return order(doc)
    .toArray()
    .filter((id) => map.has(id) && !seen.has(id) && !!seen.add(id));
}
/** One slide's live title or text. */
export function slideText(doc: Y.Doc, id: string, field: 'title' | 'body'): Y.Text | null {
  return slideMap(doc).get(id)?.get(field) ?? null;
}
export function readDeck(doc: Y.Doc): Slide[] {
  return slideIds(doc).map((id) => ({
    title: slideText(doc, id, 'title')?.toString() ?? '',
    body: slideText(doc, id, 'body')?.toString() ?? '',
  }));
}

/** Where in the stored order the slide shown at `index` sits (the end when past the last). */
function rawIndex(doc: Y.Doc, index: number) {
  const id = slideIds(doc)[index];
  return id === undefined ? order(doc).length : order(doc).toArray().indexOf(id);
}
function dropFromOrder(doc: Y.Doc, id: string) {
  const list = order(doc);
  for (let i = list.length - 1; i >= 0; i--) if (list.get(i) === id) list.delete(i, 1);
}

/** Puts a new slide at `index`; returns its id. */
export function addSlide(doc: Y.Doc, index: number, slide: Slide = { title: '', body: '' }) {
  const id = newId();
  doc.transact(() => {
    const s = new Y.Map<Y.Text>();
    s.set('title', new Y.Text(slide.title));
    s.set('body', new Y.Text(slide.body));
    slideMap(doc).set(id, s);
    order(doc).insert(rawIndex(doc, index), [id]);
  });
  return id;
}
export function removeSlide(doc: Y.Doc, id: string) {
  doc.transact(() => {
    dropFromOrder(doc, id);
    slideMap(doc).delete(id);
  });
}
/** Moves a slide so it shows at `index`. Its text, and anyone typing in it, is unaffected. */
export function moveSlide(doc: Y.Doc, id: string, index: number) {
  doc.transact(() => {
    dropFromOrder(doc, id);
    order(doc).insert(rawIndex(doc, index), [id]);
  });
}

/** Fills an empty history from a deck's saved slides. */
export function seedDeck(doc: Y.Doc, slides: Slide[]) {
  doc.transact(() => slides.forEach((slide, i) => addSlide(doc, i, slide)));
}

/**
 * Changes `text` to read `next` with the smallest edits it can find, word by word, so typing
 * elsewhere in the same box at the same time is kept. `origin` marks the change as whose it is,
 * for undo.
 */
export function setText(text: Y.Text, next: string, origin?: unknown) {
  const prev = text.toString();
  if (prev === next) return;
  const edits = textEdits(prev, next);
  text.doc ? text.doc.transact(() => applyEdits(text, edits), origin) : applyEdits(text, edits);
}
function applyEdits(text: Y.Text, edits: TextEdit[]) {
  // From the end, so earlier positions still hold.
  for (const [at, remove, insert] of [...edits].reverse()) {
    if (remove) text.delete(at, remove);
    if (insert) text.insert(at, insert);
  }
}

/** [position in the old text, characters removed, text put in]. */
export type TextEdit = [number, number, string];
export function textEdits(a: string, b: string): TextEdit[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (
    end < a.length - start &&
    end < b.length - start &&
    a[a.length - 1 - end] === b[b.length - 1 - end]
  )
    end++;
  const midA = a.slice(start, a.length - end);
  const midB = b.slice(start, b.length - end);
  if (!midA || !midB) return [[start, midA.length, midB]];
  const x = midA.split(/(\s+)/);
  const y = midB.split(/(\s+)/);
  // Too long to compare word by word: one replacement of the changed part.
  if (x.length * y.length > 250_000) return [[start, midA.length, midB]];
  // Longest common run of words, then the gaps between are the edits.
  const n = x.length;
  const m = y.length;
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      lcs[i][j] = x[i] === y[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const edits: TextEdit[] = [];
  let i = 0;
  let j = 0;
  let at = start;
  let pending: TextEdit | null = null;
  const flush = () => {
    if (pending && (pending[1] || pending[2])) edits.push(pending);
    pending = null;
  };
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) {
      flush();
      at += x[i].length;
      i++;
      j++;
    } else if (j < m && (i === n || lcs[i][j + 1] >= lcs[i + 1][j])) {
      pending ??= [at, 0, ''];
      pending[2] += y[j++];
    } else {
      pending ??= [at, 0, ''];
      pending[1] += x[i].length;
      at += x[i++].length;
    }
  }
  flush();
  return edits;
}

/**
 * Applies the change from `from` to `to` to a history that reads `from`: slides matched by their
 * place among unchanged ones, edited in place word by word, others added or removed. Run on a
 * copy of the history as it was when the change was made, it merges with everything since.
 */
export function applyDeckChange(doc: Y.Doc, from: Slide[], to: Slide[]) {
  const ids = slideIds(doc);
  const key = (s: Slide) => `${s.title}\u0000${s.body}`;
  const a = from.map(key);
  const b = to.map(key);
  const n = a.length;
  const m = b.length;
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  if (n * m <= 250_000)
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  doc.transact(() => {
    let i = 0;
    let j = 0;
    let pos = 0;
    const gapFrom: number[] = [];
    const gapTo: number[] = [];
    const closeGap = () => {
      const pairs = Math.min(gapFrom.length, gapTo.length);
      for (let k = 0; k < pairs; k++) {
        const id = ids[gapFrom[k]];
        const next = to[gapTo[k]];
        setText(slideText(doc, id, 'title')!, next.title);
        setText(slideText(doc, id, 'body')!, next.body);
        pos++;
      }
      for (const k of gapFrom.slice(pairs)) removeSlide(doc, ids[k]);
      for (const k of gapTo.slice(pairs)) addSlide(doc, pos++, to[k]);
      gapFrom.length = 0;
      gapTo.length = 0;
    };
    while (i < n || j < m) {
      if (i < n && j < m && a[i] === b[j] && lcs[i][j] > 0) {
        closeGap();
        pos++;
        i++;
        j++;
      } else if (j < m && (i === n || lcs[i][j + 1] >= lcs[i + 1][j])) gapTo.push(j++);
      else gapFrom.push(i++);
    }
    closeGap();
  });
}

/**
 * A deck's saved JSON with the first occurrence of `find` in a slide's title or text replaced, or
 * null when no slide has it. `find` may be copied from the slides' text or from the JSON itself.
 */
export function replaceInDeck(body: string, find: string, replace: string): string | null {
  if (!find) return null;
  const slides = parseDeck(body);
  for (const slide of slides)
    for (const field of ['title', 'body'] as const)
      if (slide[field].includes(find)) {
        slide[field] = slide[field].replace(find, () => replace);
        return deckJson(slides);
      }
  if (!body.includes(find)) return null;
  const next = body.replace(find, () => replace);
  try {
    if (Array.isArray(JSON.parse(next)?.slides)) return deckJson(parseDeck(next));
  } catch {
    // Not a deck once replaced.
  }
  return null;
}
