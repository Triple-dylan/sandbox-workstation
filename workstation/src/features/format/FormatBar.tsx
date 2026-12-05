import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import type { Editor } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import {
  ALargeSmall,
  AlignCenter,
  AlignLeft,
  AlignRight,
  Baseline,
  Bold,
  ChevronDown,
  Code,
  Italic,
  Link2,
  List,
  ListChecks,
  ListOrdered,
  Minus,
  Quote,
  Redo2,
  RemoveFormatting,
  Strikethrough,
  Table as TableIcon,
  Underline,
  Undo2,
} from 'lucide-react';
import {
  HIGHLIGHTS,
  SIZE_LABELS,
  TEXT_COLORS,
  TEXT_SIZES,
  type Alignment,
} from '../../../shared/format.ts';

/** Redraws whenever the editor's selection or content changes, so pressed states stay true. */
function useEditorTick(editor: Editor | null) {
  const [, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!editor) return;
    editor.on('transaction', bump);
    return () => void editor.off('transaction', bump);
  }, [editor]);
}

const chain = (editor: Editor) => editor.chain().focus();

/** The kinds of block a line can be, as offered by the toolbar's first menu and by "/". */
export type Block = { label: string; on?: (e: Editor) => boolean; run: (e: Editor) => void };
export function blockChoices({ inserts = false }: { inserts?: boolean } = {}): Block[] {
  return [
    {
      label: 'Text',
      on: (e) => e.isActive('paragraph') && !e.isActive('blockquote'),
      run: (e) => chain(e).setParagraph().run(),
    },
    {
      label: 'Heading',
      on: (e) => e.isActive('heading', { level: 1 }),
      run: (e) => chain(e).setHeading({ level: 1 }).run(),
    },
    {
      label: 'Subheading',
      on: (e) => e.isActive('heading', { level: 2 }),
      run: (e) => chain(e).setHeading({ level: 2 }).run(),
    },
    {
      label: 'Small heading',
      on: (e) => e.isActive('heading', { level: 3 }),
      run: (e) => chain(e).setHeading({ level: 3 }).run(),
    },
    { label: 'Bulleted list', run: (e) => chain(e).toggleBulletList().run() },
    { label: 'Numbered list', run: (e) => chain(e).toggleOrderedList().run() },
    { label: 'Checklist', run: (e) => chain(e).toggleTaskList().run() },
    {
      label: 'Quote',
      on: (e) => e.isActive('blockquote'),
      run: (e) => chain(e).toggleBlockquote().run(),
    },
    {
      label: 'Code block',
      on: (e) => e.isActive('codeBlock'),
      run: (e) => chain(e).toggleCodeBlock().run(),
    },
    ...(inserts
      ? [
          {
            label: 'Table',
            run: (e: Editor) =>
              chain(e).insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
          },
          { label: 'Divider', run: (e: Editor) => chain(e).setHorizontalRule().run() },
        ]
      : []),
  ];
}
const STYLE_MENU = ['Text', 'Heading', 'Subheading', 'Small heading', 'Quote', 'Code block'];

/** A button that opens a small menu under itself; the menu is placed on the screen, not clipped by the toolbar. */
function MenuButton({
  label,
  icon,
  text,
  children,
  wide,
}: {
  label: string;
  icon?: React.ReactNode;
  text?: string;
  children: (close: () => void) => React.ReactNode;
  wide?: boolean;
}) {
  const [at, setAt] = useState<{ top: number; left: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const close = () => setAt(null);
  useEffect(() => {
    if (!at) return;
    const away = (e: PointerEvent) => {
      if (!menu.current?.contains(e.target as Node) && !button.current?.contains(e.target as Node))
        close();
    };
    const key = (e: KeyboardEvent) => e.key === 'Escape' && close();
    window.addEventListener('pointerdown', away, true);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('pointerdown', away, true);
      window.removeEventListener('keydown', key);
    };
  }, [at]);
  // Kept inside the window when the button sits near its right edge.
  useLayoutEffect(() => {
    if (!at || !menu.current) return;
    const over = menu.current.getBoundingClientRect().right - (window.innerWidth - 8);
    if (over > 0) setAt({ ...at, left: at.left - over });
  }, [at]);
  return (
    <>
      <button
        ref={button}
        type="button"
        className={text ? 'format-pick' : undefined}
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={!!at}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          if (at) return close();
          const r = button.current!.getBoundingClientRect();
          setAt({ top: r.bottom + 4, left: r.left });
        }}
      >
        {icon}
        {text && <span>{text}</span>}
        <ChevronDown size={11} aria-hidden />
      </button>
      {at && (
        <div
          ref={menu}
          className={`format-menu ${wide ? 'wide' : ''}`}
          role="menu"
          aria-label={label}
          style={{ top: at.top, left: at.left }}
          onMouseDown={(e) => {
            // Choosing keeps the text selected, except in the link box, which takes typing.
            if (!(e.target as HTMLElement).closest('input')) e.preventDefault();
          }}
        >
          {children(close)}
        </div>
      )}
    </>
  );
}

const SWATCH_NAMES: Record<string, string> = {
  gray: 'Gray',
  red: 'Red',
  orange: 'Orange',
  green: 'Green',
  blue: 'Blue',
  purple: 'Purple',
  yellow: 'Yellow',
  pink: 'Pink',
};

/** Where links go: a bare address gets https://. */
export function linkHref(raw: string) {
  const text = raw.trim();
  if (!text) return '';
  if (/^(https?:|mailto:)/i.test(text)) return text;
  if (/^[\w.+-]+@[\w-]+\.[\w.-]+$/.test(text)) return `mailto:${text}`;
  return `https://${text}`;
}

function LinkForm({ editor, close }: { editor: Editor; close: () => void }) {
  const current = (editor.getAttributes('link').href as string | undefined) ?? '';
  const [href, setHref] = useState(current);
  const apply = () => {
    const to = linkHref(href);
    if (!to) chain(editor).extendMarkRange('link').unsetLink().run();
    else if (editor.state.selection.empty && !editor.isActive('link'))
      // Nothing chosen: the address goes in as its own linked text.
      chain(editor)
        .insertContent({
          type: 'text',
          text: href.trim(),
          marks: [{ type: 'link', attrs: { href: to } }],
        })
        .run();
    else chain(editor).extendMarkRange('link').setLink({ href: to }).run();
    close();
  };
  return (
    <form
      className="format-link"
      onSubmit={(e) => {
        e.preventDefault();
        apply();
      }}
    >
      <input
        autoFocus
        value={href}
        onChange={(e) => setHref(e.target.value)}
        placeholder="Paste or type a link"
        aria-label="Link address"
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            close();
            editor.commands.focus();
          }
        }}
      />
      <button type="submit">{current ? 'Save' : 'Add'}</button>
      {current && (
        <button
          type="button"
          onClick={() => {
            chain(editor).extendMarkRange('link').unsetLink().run();
            close();
          }}
        >
          Remove
        </button>
      )}
    </form>
  );
}

/** Alignment applies to paragraphs and headings on the page itself, not inside lists or tables. */
function canAlign(editor: Editor) {
  const { $from, $to } = editor.state.selection;
  return $from.depth <= 1 && $to.depth <= 1;
}

/**
 * The formatting toolbar every editor in Sandbox shares: text style, bold/italic/underline/strike/
 * code, colour and highlight, size, alignment, lists, quote, link, clear, undo. `inserts` adds
 * tables and dividers, for documents.
 */
export function FormatBar({
  editor,
  inserts = false,
  history = true,
}: {
  editor: Editor;
  inserts?: boolean;
  /** Undo and redo buttons. */
  history?: boolean;
}) {
  useEditorTick(editor);
  const tool = (
    label: string,
    icon: React.ReactNode,
    on: boolean,
    act: () => void,
    disabled = false,
  ) => (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={on}
      disabled={disabled}
      onMouseDown={(e) => e.preventDefault()}
      onClick={act}
    >
      {icon}
    </button>
  );
  const blocks = blockChoices();
  const style = blocks.filter((b) => STYLE_MENU.includes(b.label));
  const current = style.find((b) => b.on?.(editor) && b.label !== 'Text') ?? style[0];
  const color = editor.getAttributes('textStyle').color as string | null;
  const size = editor.getAttributes('textStyle').size as string | null;
  const alignNow = (editor.getAttributes('paragraph').textAlign ??
    editor.getAttributes('heading').textAlign ??
    'left') as Alignment;
  const alignable = canAlign(editor);
  const c = () => chain(editor);
  return (
    <span className="format" role="group" aria-label="Formatting">
      <MenuButton label="Text style" text={current.label}>
        {(close) =>
          style.map((b) => (
            <button
              key={b.label}
              type="button"
              role="menuitemradio"
              aria-checked={b === current}
              className={`style-${b.label.toLowerCase().replace(/\s+/g, '-')}`}
              onClick={() => {
                b.run(editor);
                close();
              }}
            >
              {b.label}
            </button>
          ))
        }
      </MenuButton>
      <i aria-hidden />
      {tool('Bold (⌘B)', <Bold size={14} />, editor.isActive('bold'), () => c().toggleBold().run())}
      {tool('Italic (⌘I)', <Italic size={14} />, editor.isActive('italic'), () =>
        c().toggleItalic().run(),
      )}
      {tool('Underline (⌘U)', <Underline size={14} />, editor.isActive('underline'), () =>
        c().toggleUnderline().run(),
      )}
      {tool('Strikethrough', <Strikethrough size={14} />, editor.isActive('strike'), () =>
        c().toggleStrike().run(),
      )}
      {tool('Code', <Code size={14} />, editor.isActive('code'), () => c().toggleCode().run())}
      <MenuButton
        label="Colour and highlight"
        icon={
          <span className="format-color" data-color={color ?? undefined}>
            <Baseline size={15} />
          </span>
        }
        wide
      >
        {(close) => (
          <>
            <small>Text</small>
            <div className="swatches">
              <button
                type="button"
                className="swatch-text"
                aria-label="Default text colour"
                title="Default"
                aria-pressed={!color}
                onClick={() => {
                  c().setMark('textStyle', { color: null }).removeEmptyTextStyle().run();
                  close();
                }}
              >
                A
              </button>
              {TEXT_COLORS.map((name) => (
                <button
                  key={name}
                  type="button"
                  className="swatch-text"
                  data-color={name}
                  aria-label={`${SWATCH_NAMES[name]} text`}
                  title={SWATCH_NAMES[name]}
                  aria-pressed={color === name}
                  onClick={() => {
                    c().setMark('textStyle', { color: name }).run();
                    close();
                  }}
                >
                  A
                </button>
              ))}
            </div>
            <small>Highlight</small>
            <div className="swatches">
              <button
                type="button"
                className="swatch-mark none"
                aria-label="No highlight"
                title="None"
                aria-pressed={!editor.isActive('highlight')}
                onClick={() => {
                  c().unsetHighlight().run();
                  close();
                }}
              />
              {HIGHLIGHTS.map((name) => (
                <button
                  key={name}
                  type="button"
                  className="swatch-mark"
                  data-color={name === 'yellow' ? undefined : name}
                  aria-label={`${SWATCH_NAMES[name]} highlight`}
                  title={SWATCH_NAMES[name]}
                  aria-pressed={editor.isActive('highlight', {
                    color: name === 'yellow' ? null : name,
                  })}
                  onClick={() => {
                    c()
                      .setHighlight({
                        color: name === 'yellow' ? (null as unknown as string) : name,
                      })
                      .run();
                    close();
                  }}
                />
              ))}
            </div>
          </>
        )}
      </MenuButton>
      <MenuButton label="Text size" icon={<ALargeSmall size={16} />}>
        {(close) =>
          [null, ...TEXT_SIZES].map((s) => (
            <button
              key={s ?? 'normal'}
              type="button"
              role="menuitemradio"
              aria-checked={size === s}
              data-size={s ?? undefined}
              onClick={() => {
                if (s) c().setMark('textStyle', { size: s }).run();
                else c().setMark('textStyle', { size: null }).removeEmptyTextStyle().run();
                close();
              }}
            >
              {s ? SIZE_LABELS[s] : 'Normal'}
            </button>
          ))
        }
      </MenuButton>
      <i aria-hidden />
      {tool(
        'Align left',
        <AlignLeft size={14} />,
        alignable && alignNow === 'left',
        () => c().setTextAlign('left').run(),
        !alignable,
      )}
      {tool(
        'Centre',
        <AlignCenter size={14} />,
        alignable && alignNow === 'center',
        () => c().setTextAlign('center').run(),
        !alignable,
      )}
      {tool(
        'Align right',
        <AlignRight size={14} />,
        alignable && alignNow === 'right',
        () => c().setTextAlign('right').run(),
        !alignable,
      )}
      <i aria-hidden />
      {tool('Bulleted list', <List size={15} />, editor.isActive('bulletList'), () =>
        c().toggleBulletList().run(),
      )}
      {tool('Numbered list', <ListOrdered size={15} />, editor.isActive('orderedList'), () =>
        c().toggleOrderedList().run(),
      )}
      {tool('Checklist', <ListChecks size={15} />, editor.isActive('taskList'), () =>
        c().toggleTaskList().run(),
      )}
      {tool('Quote', <Quote size={14} />, editor.isActive('blockquote'), () =>
        c().toggleBlockquote().run(),
      )}
      <LinkButton editor={editor} />
      {inserts && (
        <>
          {tool('Table', <TableIcon size={14} />, editor.isActive('table'), () =>
            c().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
          )}
          {tool('Divider', <Minus size={14} />, false, () => c().setHorizontalRule().run())}
        </>
      )}
      {tool('Clear formatting', <RemoveFormatting size={14} />, false, () =>
        c().unsetAllMarks().setTextAlign('left').run(),
      )}
      {history && (
        <>
          <i aria-hidden />
          {tool('Undo', <Undo2 size={14} />, false, () => c().undo().run())}
          {tool('Redo', <Redo2 size={14} />, false, () => c().redo().run())}
        </>
      )}
    </span>
  );
}

/** The link button, pressed while the caret is in a link. ⌘K stays the app's Find. */
function LinkButton({ editor }: { editor: Editor }) {
  return (
    <span className={editor.isActive('link') ? 'format-on' : undefined}>
      <MenuButton label="Link" icon={<Link2 size={15} />} wide>
        {(close) => <LinkForm editor={editor} close={close} />}
      </MenuButton>
    </span>
  );
}

/**
 * Typing "/" on an empty line offers the blocks you can put there. Arrow keys choose, Enter or Tab
 * puts it in, Escape closes.
 */
export function SlashMenu({ editor, inserts = false }: { editor: Editor; inserts?: boolean }) {
  const [open, setOpen] = useState<{
    top: number;
    left: number;
    query: string;
    from: number;
    to: number;
    at: number;
  } | null>(null);
  const now = useRef(open);
  const set = (next: typeof open) => {
    now.current = next;
    setOpen(next);
  };
  const blocks = blockChoices({ inserts }).filter((b) => b.label !== 'Text');
  const offered = (q: string) => blocks.filter((b) => b.label.toLowerCase().includes(q));
  const insert = (b: Block) => {
    const at = now.current;
    if (!at) return;
    editor.chain().focus().deleteRange({ from: at.from, to: at.to }).run();
    b.run(editor);
    set(null);
  };
  const insertRef = useRef(insert);
  insertRef.current = insert;
  useEffect(() => {
    const check = () => {
      const { $from, empty } = editor.state.selection;
      const text = $from.parent.textContent;
      if (
        editor.isEditable &&
        empty &&
        $from.parent.type.name === 'paragraph' &&
        /^\/[a-z ]*$/i.test(text) &&
        $from.parentOffset === text.length
      ) {
        const at = editor.view.coordsAtPos($from.pos);
        const query = text.slice(1).toLowerCase();
        const old = now.current;
        set({
          top: at.bottom + 6,
          left: Math.max(4, at.left - 8),
          query,
          from: $from.start(),
          to: $from.pos,
          at: old && old.query === query ? old.at : 0,
        });
      } else if (now.current) set(null);
    };
    const key = new PluginKey(`slash-${Math.random()}`);
    editor.registerPlugin(
      new Plugin({
        key,
        props: {
          handleKeyDown: (_view, event) => {
            const at = now.current;
            const choices = at ? offered(at.query) : [];
            if (!at || !choices.length) return false;
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              const by = event.key === 'ArrowDown' ? 1 : -1;
              set({ ...at, at: (at.at + by + choices.length) % choices.length });
            } else if (event.key === 'Enter' || event.key === 'Tab')
              insertRef.current(choices[at.at] ?? choices[0]);
            else if (event.key === 'Escape') set(null);
            else return false;
            event.preventDefault();
            return true;
          },
        },
      }),
    );
    editor.on('update', check);
    editor.on('selectionUpdate', check);
    const away = () => set(null);
    editor.on('blur', away);
    return () => {
      editor.off('update', check);
      editor.off('selectionUpdate', check);
      editor.off('blur', away);
      if (!editor.isDestroyed) editor.unregisterPlugin(key);
    };
  }, [editor]); // eslint-disable-line react-hooks/exhaustive-deps
  const list = open ? offered(open.query) : [];
  if (!open || !list.length) return null;
  return (
    <div
      className="slash"
      style={{ top: open.top, left: open.left }}
      role="listbox"
      aria-label="Insert"
    >
      {list.map((b, i) => (
        <button
          key={b.label}
          role="option"
          aria-selected={i === open.at}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => insert(b)}
        >
          {b.label}
        </button>
      ))}
    </div>
  );
}
