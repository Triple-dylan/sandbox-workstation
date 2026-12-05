import { Extension, Mark, getMarkAttributes, mergeAttributes, type Extensions } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Paragraph from '@tiptap/extension-paragraph';
import Heading from '@tiptap/extension-heading';
import Underline from '@tiptap/extension-underline';
import Highlight from '@tiptap/extension-highlight';
import TextAlign from '@tiptap/extension-text-align';
import Link from '@tiptap/extension-link';
import TaskList from '@tiptap/extension-task-list';
import TaskItem from '@tiptap/extension-task-item';
import Table from '@tiptap/extension-table';
import TableRow from '@tiptap/extension-table-row';
import TableCell from '@tiptap/extension-table-cell';
import TableHeader from '@tiptap/extension-table-header';
import { Markdown } from 'tiptap-markdown';
import { defaultMarkdownSerializer } from 'prosemirror-markdown';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import {
  ALIGNMENTS,
  HIGHLIGHTS,
  TEXT_COLORS,
  TEXT_SIZES,
  markOpen,
  readTag,
  spanOpen,
  type FormatTag,
} from '../../../shared/format.ts';

/*
 * The one set of text formatting every editor in Sandbox uses (documents, slides, canvas text,
 * project notes). What plain Markdown can't say is written as the few tags in `shared/format.ts`,
 * so the page's saved Markdown keeps it and every editor reads it back the same way.
 */

const pick = (list: readonly string[], v: string | null) => (v && list.includes(v) ? v : null);

/** How one of our tags is drawn in the editor's HTML (data attributes, never inline styles). */
function domTag(t: FormatTag) {
  if (t.close) return `</${t.tag}>`;
  if (t.tag === 'mark') return t.color ? `<mark data-color="${t.color}">` : '<mark>';
  if (t.tag === 'span')
    return `<span${t.color ? ` data-color="${t.color}"` : ''}${t.size ? ` data-size="${t.size}"` : ''}>`;
  if (t.tag === 'div') return `<div data-align="${t.align}">`;
  return '<u>';
}

type MarkdownIt = {
  inline: { ruler: { before: (name: string, rule: string, fn: unknown) => void } };
  block: { ruler: { before: (name: string, rule: string, fn: unknown, o?: unknown) => void } };
  __sandboxFormat?: boolean;
};

/**
 * Teaches markdown-it our tags while every other piece of HTML stays text: an inline rule for
 * `<u>`, `<mark>` and `<span>`, and a block rule for a line that is only `<div align="…">` or
 * `</div>`.
 */
export function formatTagsPlugin(md: MarkdownIt) {
  if (md.__sandboxFormat) return;
  md.__sandboxFormat = true;
  md.inline.ruler.before(
    'html_inline',
    'sandbox_format',
    (
      state: {
        src: string;
        pos: number;
        push: (t: string, g: string, n: number) => { content: string };
      },
      silent: boolean,
    ) => {
      if (state.src.charCodeAt(state.pos) !== 0x3c) return false;
      const found = readTag(state.src.slice(state.pos, state.pos + 120));
      if (!found || found.tag.tag === 'div') return false;
      if (!silent) state.push('html_inline', '', 0).content = domTag(found.tag);
      state.pos += found.length;
      return true;
    },
  );
  md.block.ruler.before(
    'html_block',
    'sandbox_align',
    (
      state: {
        bMarks: number[];
        tShift: number[];
        eMarks: number[];
        sCount: number[];
        blkIndent: number;
        src: string;
        line: number;
        push: (t: string, g: string, n: number) => { content: string; map: number[] };
      },
      start: number,
      _end: number,
      silent: boolean,
    ) => {
      if (state.sCount[start] - state.blkIndent >= 4) return false;
      const line = state.src
        .slice(state.bMarks[start] + state.tShift[start], state.eMarks[start])
        .trim();
      const found = readTag(line);
      if (!found || found.tag.tag !== 'div' || found.length !== line.length) return false;
      if (silent) return true;
      const token = state.push('html_block', '', 0);
      token.content = domTag(found.tag);
      token.map = [start, start + 1];
      state.line = start + 1;
      return true;
    },
    { alt: ['paragraph', 'reference', 'blockquote'] },
  );
}

/** After markdown-it: an aligned `<div>` hands its alignment to the paragraphs and headings in it. */
function unwrapAlignment(root: HTMLElement) {
  for (const div of [...root.querySelectorAll<HTMLElement>('div[data-align]')]) {
    const align = div.dataset.align ?? '';
    for (const child of [...div.children] as HTMLElement[])
      if (/^(P|H[1-6])$/.test(child.tagName)) child.style.textAlign = align;
    div.replaceWith(...div.childNodes);
  }
}

/** Wires the plugin above into tiptap-markdown, and the alignment unwrapping after it. */
const FormatMarkdown = Extension.create({
  name: 'formatMarkdown',
  addStorage() {
    return {
      markdown: {
        parse: {
          setup: (md: MarkdownIt) => formatTagsPlugin(md),
          updateDOM: (el: HTMLElement) => unwrapAlignment(el),
        },
      },
    };
  },
});

/** Text colour and size, one `<span>` with either or both. */
export const TextStyle = Mark.create({
  name: 'textStyle',
  addAttributes() {
    return {
      color: {
        default: null,
        parseHTML: (el) => pick(TEXT_COLORS, el.getAttribute('data-color')),
        renderHTML: (a) => (a.color ? { 'data-color': a.color } : {}),
      },
      size: {
        default: null,
        parseHTML: (el) => pick(TEXT_SIZES, el.getAttribute('data-size')),
        renderHTML: (a) => (a.size ? { 'data-size': a.size } : {}),
      },
    };
  },
  parseHTML() {
    return [
      {
        tag: 'span',
        getAttrs: (el) =>
          (el as HTMLElement).hasAttribute('data-color') ||
          (el as HTMLElement).hasAttribute('data-size')
            ? {}
            : false,
      },
    ];
  },
  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes), 0];
  },
  addCommands() {
    return {
      // A span left with no colour and no size is taken off.
      removeEmptyTextStyle:
        () =>
        ({ state, commands }) =>
          Object.values(getMarkAttributes(state, this.type)).some((v) => !!v)
            ? true
            : commands.unsetMark(this.name),
    };
  },
  addStorage() {
    return {
      markdown: {
        serialize: {
          open: (_s: unknown, mark: PmMark) => spanOpen(mark.attrs.color, mark.attrs.size),
          close: (_s: unknown, mark: PmMark) =>
            spanOpen(mark.attrs.color, mark.attrs.size) ? '</span>' : '',
          mixable: true,
        },
      },
    };
  },
});
declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    textStyle: { removeEmptyTextStyle: () => ReturnType };
  }
}
type PmMark = { attrs: Record<string, string | null> };

const FormatUnderline = Underline.extend({
  addStorage() {
    return {
      markdown: {
        serialize: { open: '<u>', close: '</u>', mixable: true },
      },
    };
  },
});

const FormatHighlight = Highlight.extend({
  addAttributes() {
    return {
      color: {
        default: null,
        parseHTML: (el) => pick(HIGHLIGHTS, el.getAttribute('data-color')),
        renderHTML: (a) => (a.color ? { 'data-color': a.color } : {}),
      },
    };
  },
  addStorage() {
    return {
      markdown: {
        serialize: {
          open: (_s: unknown, mark: PmMark) => markOpen(mark.attrs.color),
          close: '</mark>',
          mixable: true,
        },
      },
    };
  },
}).configure({ multicolor: true });

type Writer = {
  write: (s: string) => void;
  closeBlock: (n: PmNode) => void;
};
type Serialize = (state: Writer, node: PmNode, parent: PmNode, index: number) => void;

/** Alignment is kept for paragraphs and headings directly on the page, not inside lists or tables. */
const alignOf = (node: PmNode | null, parent: PmNode) =>
  node &&
  parent.type.name === 'doc' &&
  (node.type.name === 'paragraph' || node.type.name === 'heading')
    ? (node.attrs.textAlign as string) === 'left'
      ? null
      : ((node.attrs.textAlign as string | null) ?? null)
    : null;

/** Writes a block inside `<div align>` when it is aligned; neighbours with the same alignment share one. */
const aligned =
  (base: Serialize): Serialize =>
  (state, node, parent, index) => {
    const align = alignOf(node, parent);
    if (!align) return base(state, node, parent, index);
    const before = index > 0 ? alignOf(parent.child(index - 1), parent) : null;
    const after = index < parent.childCount - 1 ? alignOf(parent.child(index + 1), parent) : null;
    if (before !== align) {
      state.write(`<div align="${align}">`);
      state.closeBlock(node);
    }
    base(state, node, parent, index);
    if (after !== align) {
      state.write('</div>');
      state.closeBlock(node);
    }
  };

const FormatParagraph = Paragraph.extend({
  addStorage() {
    return {
      markdown: {
        serialize: aligned(defaultMarkdownSerializer.nodes.paragraph as unknown as Serialize),
      },
    };
  },
});
const FormatHeading = Heading.extend({
  addStorage() {
    return {
      markdown: {
        serialize: aligned(defaultMarkdownSerializer.nodes.heading as unknown as Serialize),
      },
    };
  },
});

/** Links open in a new tab, and only from a ⌘/Ctrl-click while editing so a click still places the caret. */
const FormatLink = Link.extend({
  addProseMirrorPlugins() {
    return [
      ...(this.parent?.() ?? []),
      new Plugin({
        key: new PluginKey('format-link-open'),
        props: {
          handleClick: (view, _pos, event) => {
            const a = (event.target as HTMLElement).closest?.('a[href]');
            const editing = view.editable && !(event.metaKey || event.ctrlKey);
            if (!a || editing || !view.dom.contains(a)) return false;
            window.open((a as HTMLAnchorElement).href, '_blank', 'noopener,noreferrer');
            return true;
          },
        },
      }),
    ];
  },
}).configure({
  openOnClick: false,
  autolink: true,
  linkOnPaste: true,
  HTMLAttributes: { target: '_blank', rel: 'noopener noreferrer nofollow' },
});

/**
 * Keys for the "/" menu go here first; the menu (`SlashMenu`) sets `handle` while it is shown.
 * Part of every editor so the menu never has to add a plugin to a running one.
 */
const SlashKeys = Extension.create<unknown, { handle: (event: KeyboardEvent) => boolean }>({
  name: 'slashKeys',
  addStorage: () => ({ handle: () => false }),
  addProseMirrorPlugins() {
    const storage = this.storage;
    return [
      new Plugin({
        key: new PluginKey('slash-keys'),
        props: { handleKeyDown: (_view, event) => storage.handle(event) },
      }),
    ];
  },
});

export type FormatOptions = {
  /** Off when a shared history (Yjs) keeps the undo instead. */
  history?: boolean;
  /** Tables, for documents. */
  tables?: boolean;
  /** Placeholders and other extensions the page adds. */
  extra?: Extensions;
};

/** Everything an editor needs for Sandbox's formatting, saved as Markdown. */
export function formatExtensions({
  history = true,
  tables = false,
  extra = [],
}: FormatOptions = {}) {
  return [
    StarterKit.configure({
      paragraph: false,
      heading: false,
      ...(history ? {} : { history: false }),
    }),
    FormatParagraph,
    FormatHeading.configure({ levels: [1, 2, 3] }),
    FormatUnderline,
    FormatHighlight,
    TextStyle,
    TextAlign.configure({
      types: ['heading', 'paragraph'],
      alignments: [...ALIGNMENTS],
      defaultAlignment: 'left',
    }),
    FormatLink,
    TaskList,
    TaskItem.configure({ nested: true }),
    ...(tables ? [Table, TableRow, TableHeader, TableCell] : []),
    Markdown.configure({ html: false, tightLists: true, transformPastedText: true }),
    FormatMarkdown,
    SlashKeys,
    ...extra,
  ] as Extensions;
}
