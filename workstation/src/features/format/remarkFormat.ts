import type { Nodes, Parent, Root, RootContent } from 'mdast';
import { readTag } from '../../../shared/format.ts';

/*
 * Draws the formatting tags of `shared/format.ts` (underline, colour, size, highlight, alignment)
 * wherever Markdown is shown read-only (`Md`: presenting slides, previews, cards). Any other HTML
 * stays escaped text, as before.
 */

function wholeTag(value: string) {
  const v = value.trim();
  const found = readTag(v);
  return found && found.length === v.length ? found.tag : null;
}

/** Inline: pairs an opening tag with its closing one among the same siblings and wraps what is between. */
function wrapInline(parent: Parent) {
  const out: RootContent[] = [];
  const open: { at: number; tag: NonNullable<ReturnType<typeof wholeTag>> }[] = [];
  for (const child of parent.children) {
    const tag = child.type === 'html' ? wholeTag(child.value) : null;
    if (!tag || tag.tag === 'div') {
      out.push(child);
      continue;
    }
    if (!tag.close) {
      open.push({ at: out.length, tag });
      out.push(child);
      continue;
    }
    const start = open.at(-1);
    if (!start || start.tag.tag !== tag.tag) {
      out.push(child);
      continue;
    }
    open.pop();
    const inner = out.splice(start.at).slice(1);
    const t = start.tag;
    const props: Record<string, string> = {};
    if ((t.tag === 'mark' || t.tag === 'span') && t.color) props.dataColor = t.color;
    if (t.tag === 'span' && t.size) props.dataSize = t.size;
    out.push({
      type: 'formatted',
      data: { hName: t.tag, hProperties: props },
      children: inner,
    } as unknown as RootContent);
  }
  parent.children = out;
}

/** Blocks: a `<div align>` line hands its alignment to the paragraphs and headings up to `</div>`. */
function alignBlocks(parent: Parent) {
  let align: string | null = null;
  const out: RootContent[] = [];
  for (const child of parent.children) {
    const tag = child.type === 'html' ? wholeTag(child.value) : null;
    if (tag?.tag === 'div') {
      align = tag.close ? null : (tag.align ?? null);
      continue;
    }
    if (align && align !== 'left' && (child.type === 'paragraph' || child.type === 'heading')) {
      const data = (child.data ??= {}) as { hProperties?: Record<string, unknown> };
      data.hProperties = { ...data.hProperties, className: [`align-${align}`] };
    }
    out.push(child);
  }
  parent.children = out;
}

function walk(node: Nodes) {
  if (!('children' in node)) return;
  for (const child of node.children) walk(child as Nodes);
  if (node.type === 'root') alignBlocks(node);
  wrapInline(node as Parent);
}

export function remarkFormat() {
  return (tree: Root) => walk(tree);
}
