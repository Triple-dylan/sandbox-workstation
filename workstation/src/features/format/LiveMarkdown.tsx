import { useEffect, useMemo, useRef } from 'react';
import { EditorContent, Extension, useEditor, type Editor } from '@tiptap/react';
import Placeholder from '@tiptap/extension-placeholder';
import * as Y from 'yjs';
import { formatExtensions } from './extensions.ts';
import { setText } from '../../../shared/deck.ts';

/*
 * A formatted text box whose words live in a shared Y.Text as Markdown (a slide's text). Your
 * typing goes in as the smallest word-level edits, so a teammate typing in the same box at the
 * same time keeps their words; theirs shows as it arrives, with your caret kept in place. Undo
 * takes back only your own changes.
 */

type Md = { serializer: { serialize: (n: unknown) => string }; getMarkdown: () => string };
const md = (editor: Editor) => editor.storage.markdown as Md;

/** How much Markdown comes before `pos`: where the caret sits in the saved text. */
function mdOffset(editor: Editor, pos: number) {
  return md(editor).serializer.serialize(editor.state.doc.cut(0, pos)).length;
}
/** The editor position whose Markdown prefix is closest to `offset` without passing it. */
function posForOffset(editor: Editor, offset: number) {
  let lo = 0;
  let hi = editor.state.doc.content.size;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (mdOffset(editor, mid) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
/** Moves a Markdown offset past what a change inserted or removed before it. */
function shift(offset: number, delta: Y.YTextEvent['delta']) {
  let pos = 0;
  let out = offset;
  for (const op of delta) {
    if (op.retain) pos += op.retain;
    else if (typeof op.insert === 'string') {
      if (pos <= offset) out += op.insert.length;
      pos += op.insert.length;
    } else if (op.delete) {
      if (pos < offset) out -= Math.min(op.delete, offset - pos);
    }
  }
  return Math.max(0, out);
}

export function useLiveMarkdown({
  text,
  fallback,
  placeholder,
  label,
}: {
  text: Y.Text | null;
  fallback: string;
  placeholder: string;
  label: string;
}) {
  // Marks this box's own edits, so they aren't applied back to it and undo can tell them apart.
  const mine = useMemo(() => ({}), []);
  const undo = useMemo(
    () => (text ? new Y.UndoManager(text, { trackedOrigins: new Set([mine]) }) : null),
    [text, mine],
  );
  useEffect(() => () => undo?.destroy(), [undo]);
  const applying = useRef(false);
  const editor = useEditor(
    {
      extensions: formatExtensions({
        history: false,
        extra: [
          Placeholder.configure({ placeholder }),
          Extension.create({
            name: 'sharedUndo',
            addCommands: () => ({
              undo: () => () => !!undo?.undo(),
              redo: () => () => !!undo?.redo(),
            }),
            addKeyboardShortcuts: () => ({
              'Mod-z': () => (undo?.undo(), true),
              'Mod-Shift-z': () => (undo?.redo(), true),
              'Mod-y': () => (undo?.redo(), true),
            }),
          }),
        ],
      }),
      content: text ? text.toString() : fallback,
      editable: !!text,
      editorProps: {
        attributes: { 'aria-label': label, role: 'textbox', 'aria-multiline': 'true' },
      },
      onUpdate: ({ editor }) => {
        if (applying.current || !text) return;
        setText(text, md(editor).getMarkdown(), mine);
      },
    },
    [text],
  );
  // A teammate's typing (or an undo) arriving: the box shows it, your caret stays where it was.
  useEffect(() => {
    if (!editor || !text) return;
    const onChange = (event: Y.YTextEvent, tr: Y.Transaction) => {
      if (tr.origin === mine || editor.isDestroyed) return;
      const next = text.toString();
      if (next === md(editor).getMarkdown()) return;
      const focused = editor.isFocused;
      const { from, to } = editor.state.selection;
      const a = shift(mdOffset(editor, from), event.delta);
      const b = shift(mdOffset(editor, to), event.delta);
      applying.current = true;
      try {
        editor.commands.setContent(next, false);
      } finally {
        applying.current = false;
      }
      if (focused)
        editor.commands.setTextSelection({
          from: posForOffset(editor, a),
          to: posForOffset(editor, b),
        });
    };
    text.observe(onChange);
    return () => text.unobserve(onChange);
  }, [editor, text, mine]);
  // Until the shared text arrives, the saved slide shows as it is.
  useEffect(() => {
    if (!editor || text || editor.isDestroyed) return;
    if (md(editor).getMarkdown() !== fallback) editor.commands.setContent(fallback, false);
  }, [editor, text, fallback]);
  return editor;
}

export function LiveMarkdown({ editor }: { editor: Editor | null }) {
  return <EditorContent editor={editor} className="markdown live-markdown" />;
}
