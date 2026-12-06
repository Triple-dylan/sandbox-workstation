/**
 * Text formatting that plain Markdown has no way to write: underline, text colour, highlight, text
 * size and alignment. Pages keep their text as Markdown (agents, search and history read it), so
 * these are written as a few plain HTML tags inside it, the way GitHub READMEs do:
 *
 *   <u>underlined</u>
 *   <span style="color: red; font-size: large">red, larger</span>
 *   <mark>highlighted</mark>  <mark style="background-color: green">in green</mark>
 *   <div align="center">            (a blank line, centred paragraphs, a blank line, then)
 *   </div>
 *
 * Only these tags, with only these named values, are read back as formatting; any other HTML stays
 * plain text, so nothing else written in a page can inject markup. Colours are names, not codes,
 * so each theme draws them with its own readable shade.
 */

/** Text colours, by the CSS name they are stored with. */
export const TEXT_COLORS = ['gray', 'red', 'orange', 'green', 'blue', 'purple'] as const;
/** Highlight colours. A bare `<mark>` is yellow. */
export const HIGHLIGHTS = ['yellow', 'green', 'blue', 'pink', 'orange'] as const;
/** Text sizes, by CSS keyword, smallest first; normal text has none. */
export const TEXT_SIZES = ['small', 'large', 'x-large'] as const;
export const ALIGNMENTS = ['left', 'center', 'right'] as const;

export type TextColor = (typeof TEXT_COLORS)[number];
export type Highlight = (typeof HIGHLIGHTS)[number];
export type TextSize = (typeof TEXT_SIZES)[number];
export type Alignment = (typeof ALIGNMENTS)[number];

export const SIZE_LABELS: Record<TextSize, string> = {
  small: 'Small',
  large: 'Large',
  'x-large': 'Huge',
};

const has = <T extends string>(list: readonly T[], v: string | undefined): v is T =>
  !!v && (list as readonly string[]).includes(v);

/** One formatting tag as read from a page's text. */
export type FormatTag =
  | { tag: 'u'; close: boolean }
  | { tag: 'mark'; close: boolean; color?: Highlight }
  | { tag: 'span'; close: boolean; color?: TextColor; size?: TextSize }
  | { tag: 'div'; close: boolean; align?: Alignment };

/** `style="a: b; c: d"` as a map, or null when anything in it is not a plain declaration. */
function readStyle(style: string): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const part of style.split(';')) {
    if (!part.trim()) continue;
    const m = /^\s*([a-z-]+)\s*:\s*([a-z-]+)\s*$/i.exec(part);
    if (!m) return null;
    out[m[1].toLowerCase()] = m[2].toLowerCase();
  }
  return out;
}

const TAG = /^<(\/?)(u|mark|span|div)((?:\s+[a-z-]+="[^"<>]*")*)\s*>/i;

/**
 * The formatting tag at the start of `text`, and how long it is; null when it is not exactly one
 * of ours (another tag, an attribute we don't use, a value outside the lists above).
 */
export function readTag(text: string): { tag: FormatTag; length: number } | null {
  const m = TAG.exec(text);
  if (!m) return null;
  const close = m[1] === '/';
  const name = m[2].toLowerCase() as FormatTag['tag'];
  const attrs: Record<string, string> = {};
  for (const a of m[3].matchAll(/([a-z-]+)="([^"]*)"/gi)) attrs[a[1].toLowerCase()] = a[2];
  const keys = Object.keys(attrs);
  if (close && keys.length) return null;
  const done = (tag: FormatTag) => ({ tag, length: m[0].length });
  if (close) return done({ tag: name, close } as FormatTag);
  if (name === 'u') return keys.length ? null : done({ tag: 'u', close });
  if (name === 'div') {
    if (keys.length !== 1 || !has(ALIGNMENTS, attrs.align)) return null;
    return done({ tag: 'div', close, align: attrs.align });
  }
  if (keys.some((k) => k !== 'style')) return null;
  const style = attrs.style === undefined ? {} : readStyle(attrs.style);
  if (!style) return null;
  if (name === 'mark') {
    const props = Object.keys(style);
    if (props.some((p) => p !== 'background-color')) return null;
    const color = style['background-color'];
    if (color !== undefined && !has(HIGHLIGHTS, color)) return null;
    return done({ tag: 'mark', close, ...(color && color !== 'yellow' ? { color } : {}) });
  }
  // A span says a colour, a size or both, and nothing else.
  const props = Object.keys(style);
  if (!props.length || props.some((p) => p !== 'color' && p !== 'font-size')) return null;
  const color = style.color;
  const size = style['font-size'];
  if (color !== undefined && !has(TEXT_COLORS, color)) return null;
  if (size !== undefined && !has(TEXT_SIZES, size)) return null;
  return done({ tag: 'span', close, ...(color ? { color } : {}), ...(size ? { size } : {}) });
}

/** The opening tag for a span with this colour and size; empty when it has neither. */
export function spanOpen(color?: string | null, size?: string | null) {
  const style = [
    has(TEXT_COLORS, color ?? undefined) ? `color: ${color}` : '',
    has(TEXT_SIZES, size ?? undefined) ? `font-size: ${size}` : '',
  ].filter(Boolean);
  return style.length ? `<span style="${style.join('; ')}">` : '';
}
export function markOpen(color?: string | null) {
  return has(HIGHLIGHTS, color ?? undefined) && color !== 'yellow'
    ? `<mark style="background-color: ${color}">`
    : '<mark>';
}

/**
 * The same text without our formatting tags, for snippets, search and anywhere text is shown
 * plain. Other text, including other HTML someone wrote, is left as it is.
 */
export function stripFormat(text: string): string {
  if (!text.includes('<')) return text;
  let out = '';
  for (let i = 0; i < text.length;) {
    if (text[i] === '<') {
      const found = readTag(text.slice(i, i + 80));
      if (found) {
        i += found.length;
        continue;
      }
    }
    out += text[i++];
  }
  return out;
}
