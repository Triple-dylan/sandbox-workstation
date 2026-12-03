import { Extension } from '@tiptap/react';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { Node as PmNode } from '@tiptap/pm/model';
import { wikiLinks } from '../../../shared/links.ts';

export type LinkTarget = { id: string; title: string };
type Storage = {
  /** The page a link points to, if there is one. Set by the page on every render. */
  resolve: (target: string) => LinkTarget | undefined;
  open: (id: string, beside: boolean) => void;
};

const key = new PluginKey('wiki-links');

function draw(doc: PmNode, resolve: Storage['resolve']) {
  const found: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    // One character for anything that isn't text, so offsets line up with positions.
    const text = node.textBetween(0, node.content.size, undefined, '￼');
    for (const link of wikiLinks(text)) {
      const at = (n: number) => pos + 1 + n;
      const page = resolve(link.target);
      found.push(
        Decoration.inline(at(link.index), at(link.index + link.length), {
          class: page ? 'wiki-link' : 'wiki-link missing',
          'data-target': link.target,
          title: page ? `Open ${page.title}` : `No page called “${link.target}” here yet`,
        }),
      );
      // The brackets, and the name when other text is shown, stay in the text but step back.
      if (link.shownFrom > link.index)
        found.push(Decoration.inline(at(link.index), at(link.shownFrom), { class: 'wiki-mark' }));
      if (link.shownTo < link.index + link.length)
        found.push(
          Decoration.inline(at(link.shownTo), at(link.index + link.length), {
            class: 'wiki-mark',
          }),
        );
    }
    return false;
  });
  return DecorationSet.create(doc, found);
}

/**
 * `[[links]]` in a document, as Markdown knowledge bases write them: drawn as links, and a click
 * opens the page (with Ctrl or ⌘, beside). The text itself is unchanged, so the file it syncs
 * with keeps its links exactly as written.
 */
export const WikiLinks = Extension.create<object, Storage>({
  name: 'wikiLinks',
  addStorage() {
    return { resolve: () => undefined, open: () => undefined };
  },
  addProseMirrorPlugins() {
    const storage = this.storage;
    return [
      new Plugin({
        key,
        props: {
          decorations: (state) => draw(state.doc, storage.resolve),
          handleClick: (_view, _pos, event) => {
            if (event.shiftKey || event.button !== 0) return false;
            const el = (event.target as Element | null)?.closest?.('.wiki-link');
            const target = el?.getAttribute('data-target');
            const page = target ? storage.resolve(target) : undefined;
            if (!page) return false;
            storage.open(page.id, event.metaKey || event.ctrlKey);
            return true;
          },
        },
      }),
    ];
  },
});
