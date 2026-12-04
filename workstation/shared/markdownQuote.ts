/**
 * Finding text someone selected in a document within the document's stored Markdown.
 *
 * The editor quotes a selection as the words a person sees ("We ship on Friday"), but the page is
 * stored as Markdown ("We **ship** on Friday"). An edit has to replace the Markdown, so the quote
 * is matched against the page's visible words and mapped back to the exact Markdown it covers.
 */

const MARKS = '*_~`';

/** The page's visible characters, whitespace folded to single spaces, with where each one sits. */
function visible(markdown: string) {
  let text = '';
  const at: number[] = [];
  const push = (ch: string, i: number) => {
    if (/\s/.test(ch)) {
      if (!text || text.endsWith(' ')) return;
      text += ' ';
    } else text += ch;
    at.push(i);
  };
  let lineStart = true;
  for (let i = 0; i < markdown.length; i++) {
    const ch = markdown[i];
    if (lineStart) {
      // Block markers at the start of a line are layout, not words: headings, lists, quotes.
      const rest = markdown.slice(i);
      const marker =
        /^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+(?:\[[ xX]\][ \t]+)?|\d+[.)][ \t]+)/.exec(rest);
      lineStart = false;
      if (marker && marker[0].length) {
        // A list or quote marker may be followed by another ("> - item").
        i += marker[0].length - 1;
        lineStart = true;
        continue;
      }
    }
    if (ch === '\n') {
      push(' ', i);
      lineStart = true;
      continue;
    }
    if (ch === '\\' && i + 1 < markdown.length && /[!-/:-@[-`{-~]/.test(markdown[i + 1])) {
      push(markdown[i + 1], i + 1);
      i++;
      continue;
    }
    if (MARKS.includes(ch) || ch === '|') {
      if (ch === '|') push(' ', i);
      continue;
    }
    if (ch === '!' && markdown[i + 1] === '[') continue;
    if (ch === '[') continue;
    if (ch === ']' && markdown[i + 1] === '(') {
      // A link's address is not part of its words.
      const close = markdown.indexOf(')', i + 2);
      if (close !== -1) {
        i = close;
        continue;
      }
    }
    push(ch, i);
  }
  return { text, at };
}

const fold = (s: string) => s.replace(/\s+/g, ' ').trim();

/** How many times each kind of inline mark opens or closes in a piece of Markdown. */
function unbalanced(span: string) {
  const plain = span.replace(/\\./g, '');
  const count = (re: RegExp) => (plain.match(re) ?? []).length;
  return {
    strong: count(/\*\*|__/g) % 2 === 1,
    strike: count(/~~/g) % 2 === 1,
    code: count(/`/g) % 2 === 1,
  };
}

/**
 * Where `quote`, as a person saw it, sits in `markdown`: the start and end of the exact Markdown
 * it covers, including the formatting marks around its words. Null when it isn't on the page.
 */
export function locateQuote(markdown: string, quote: string): { from: number; to: number } | null {
  const wanted = fold(quote);
  if (!wanted) return null;
  // Already exact: nothing to work out.
  const direct = markdown.indexOf(quote);
  if (direct !== -1) return { from: direct, to: direct + quote.length };
  const { text, at } = visible(markdown);
  const found = text.indexOf(wanted);
  if (found === -1) return null;
  let from = at[found];
  let to = at[found + wanted.length - 1] + 1;
  // Take in the marks that open and close right around the words, and a link's address.
  for (;;) {
    const before = from;
    const after = to;
    while (from > 0 && (MARKS + '[').includes(markdown[from - 1])) from--;
    while (to < markdown.length && MARKS.includes(markdown[to])) to++;
    if (markdown[to] === ']' && markdown[to + 1] === '(') {
      const close = markdown.indexOf(')', to + 2);
      if (close !== -1) to = close + 1;
    }
    if (from === before && to === after) break;
  }
  // Marks still left open inside the span: widen to the other half on the same line.
  const lineStart = markdown.lastIndexOf('\n', from - 1) + 1;
  const lineEndAt = markdown.indexOf('\n', to);
  const lineEnd = lineEndAt === -1 ? markdown.length : lineEndAt;
  const open = unbalanced(markdown.slice(from, to));
  const widen = (mark: string) => {
    const back = markdown.lastIndexOf(mark, from - 1);
    const ahead = markdown.indexOf(mark, to);
    // The other half is whichever side keeps the span on one line; prefer taking in the opener.
    if (back >= lineStart && back !== -1) from = back;
    else if (ahead !== -1 && ahead < lineEnd) to = ahead + mark.length;
  };
  if (open.strong) widen(markdown.slice(from, to).includes('__') ? '__' : '**');
  if (open.strike) widen('~~');
  if (open.code) widen('`');
  return { from, to };
}

/** The words a person sees in a piece of Markdown, whitespace folded: what the editor matches. */
export function seenText(markdown: string): string {
  return visible(markdown).text.trim();
}

/** The exact Markdown on the page that a quoted selection covers, or null if it isn't there. */
export function exactOnPage(markdown: string, quote: string): string | null {
  const spot = locateQuote(markdown, quote);
  return spot ? markdown.slice(spot.from, spot.to) : null;
}
