import { EditorContent, useEditor } from '@tiptap/react';
import { formatExtensions } from './extensions.ts';
import { FormatBar, SlashMenu } from './FormatBar.tsx';

/*
 * The text of a canvas note, sticky or shape while someone edits it: the shared formatting, with
 * the short toolbar above the piece. It saves as Markdown when you click away, press Escape or
 * ⌘Enter, as the plain box did.
 */
export function PieceText({
  body,
  onDone,
}: {
  body: string;
  /** The text as Markdown, and how tall it is drawn, to grow the piece. */
  onDone: (markdown: string, height: number) => void;
}) {
  const editor = useEditor({
    extensions: formatExtensions(),
    content: body,
    autofocus: 'all',
    editorProps: {
      attributes: { 'aria-label': 'Text', role: 'textbox', 'aria-multiline': 'true' },
    },
    onBlur: ({ editor, event }) => {
      // Choosing from the toolbar or one of its menus keeps you editing.
      const to = event.relatedTarget as HTMLElement | null;
      if (to?.closest('.piece-format, .format-menu')) return;
      finish(editor);
    },
  });
  const finish = (ed: NonNullable<typeof editor>) =>
    onDone(
      (ed.storage.markdown as { getMarkdown: () => string }).getMarkdown(),
      ed.view.dom.scrollHeight,
    );
  return (
    <>
      {editor && (
        <div
          className="piece-format doc-tools"
          role="toolbar"
          aria-label="Text formatting"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <FormatBar editor={editor} compact />
        </div>
      )}
      <EditorContent
        editor={editor}
        className="markdown piece-edit"
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (editor && (e.key === 'Escape' || (e.key === 'Enter' && (e.metaKey || e.ctrlKey))))
            editor.commands.blur();
          e.stopPropagation();
        }}
      />
      {editor && <SlashMenu editor={editor} />}
    </>
  );
}
