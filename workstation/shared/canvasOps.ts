/**
 * Agents working on a canvas. A canvas is read to an agent as a numbered list of its pieces
 * ("#1 frame: Ideas", "#2 sticky (yellow) in #1: Ship on Friday"), and an agent asks for changes
 * in those terms: pieces to add, text to change, pieces to join with arrows. Where new pieces go
 * is worked out here, in code, so they land tidily and never on top of what is there.
 */
import { SHAPES, STICKY_COLORS } from './types.ts';
import type { Id, Placement, Resource } from './types.ts';

export type CanvasPiece = Pick<Resource, 'id' | 'kind' | 'title' | 'body' | 'style' | 'placement'>;

/** Pieces an agent can add, and the ones whose words it can change. */
const ADDABLE = ['sticky', 'note', 'shape', 'frame'] as const;
type Addable = (typeof ADDABLE)[number];

/** A new piece. `in` puts it in a frame: an existing one by id, or one added here as "+n". */
export type CanvasAdd = {
  kind: Addable;
  text: string;
  color?: string;
  shape?: string;
  in?: string;
};
/** A change, with existing pieces named by id and pieces it adds by "+n" (1-based, in `add`). */
export type CanvasChange = {
  add: CanvasAdd[];
  change: { piece: Id; text?: string; color?: string }[];
  connect: { from: string; to: string }[];
};

export const PIECE_SIZES: Record<Exclude<Addable, 'frame'>, { width: number; height: number }> = {
  note: { width: 240, height: 48 },
  sticky: { width: 168, height: 168 },
  shape: { width: 176, height: 96 },
};
/** The canvas's drawing area, as the canvas page draws it. */
export const STAGE = { width: 4800, height: 3200 };
const GAP = 24;
const MARGIN = 48;
const FRAME_HEAD = 56;
const MAX_ADD = 60;

/** Pieces named in reading order, top to bottom then left to right. Arrows and live windows aren't named. */
export function pieceRefs(pieces: CanvasPiece[]): Map<string, CanvasPiece> {
  const named = pieces
    .filter((p) => p.kind !== 'arrow' && p.kind !== 'screen')
    .sort(
      (a, b) =>
        (a.placement?.y ?? 0) - (b.placement?.y ?? 0) ||
        (a.placement?.x ?? 0) - (b.placement?.x ?? 0) ||
        a.id.localeCompare(b.id),
    );
  return new Map(named.map((p, i) => [`#${i + 1}`, p]));
}

const centre = (p: Placement) => ({ x: p.x + p.width / 2, y: p.y + p.height / 2 });
const inside = (outer: Placement, inner: Placement) => {
  const c = centre(inner);
  return (
    c.x > outer.x && c.x < outer.x + outer.width && c.y > outer.y && c.y < outer.y + outer.height
  );
};
/** The frame a piece sits in, if any: the smallest one around its centre. */
function frameOf(piece: CanvasPiece, frames: CanvasPiece[]) {
  if (!piece.placement || piece.kind === 'frame') return undefined;
  return frames
    .filter((f) => f.placement && inside(f.placement, piece.placement!))
    .sort(
      (a, b) => a.placement!.width * a.placement!.height - b.placement!.width * b.placement!.height,
    )[0];
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** A canvas as an agent reads it: every piece by its name, what it says, and the arrows. */
export function describeCanvas(
  pieces: CanvasPiece[],
  selected: ReadonlySet<Id> = new Set(),
  limit = 150,
): string {
  const refs = pieceRefs(pieces);
  if (!refs.size) return 'An empty canvas. Nothing is on it yet.';
  const nameOf = new Map([...refs].map(([ref, p]) => [p.id, ref]));
  const frames = [...refs.values()].filter((p) => p.kind === 'frame');
  /** One piece, as a line: its name, what it is, the frame it is in, and its words. */
  function pieceLine(ref: string, p: CanvasPiece, frame: CanvasPiece | undefined) {
    const where = frame ? ` in ${nameOf.get(frame.id)}` : '';
    const words = oneLine(p.body).slice(0, 300);
    switch (p.kind) {
      case 'sticky':
        return `${ref} sticky (${p.style || 'yellow'})${where}: ${words}`;
      case 'shape':
        return `${ref} shape (${p.style || 'rect'})${where}: ${words}`;
      case 'note':
        return `${ref} ${p.style === 'heading' ? 'heading' : 'text'}${where}: ${words}`;
      case 'frame':
        return `${ref} frame: ${words || 'Section'}`;
      case 'embed':
        return `${ref} card for the page "${p.title}"${where}`;
      case 'image':
        return `${ref} picture${where}: ${p.title}`;
      case 'pin':
        return `${ref} pinned message${where}: ${oneLine(p.title)}`;
      case 'plan':
        return `${ref} the plan${where}`;
      default:
        return `${ref} ${p.kind}${where}: ${words || p.title}`;
    }
  }
  const lines = [...refs].slice(0, limit).map(([ref, p]) => {
    const line = pieceLine(ref, p, frameOf(p, frames));
    return selected.has(p.id) ? `${line} [selected]` : line;
  });
  if (refs.size > limit) lines.push(`… and ${refs.size - limit} more pieces`);
  const arrows = pieces
    .filter((p) => p.kind === 'arrow')
    .map((p) => {
      try {
        const { from, to } = JSON.parse(p.body) as { from?: Id; to?: Id };
        const a = from && nameOf.get(from);
        const b = to && nameOf.get(to);
        return a && b ? `${a} → ${b}` : null;
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  if (arrows.length) lines.push(`Arrows: ${arrows.join(', ')}`);
  return lines.join('\n');
}

/**
 * Reads an agent's "edit-canvas" body, written against the canvas's piece names, into a change
 * that names pieces by id, so it reads the same when a person decides it later. A string is a
 * problem, worded as an instruction back to the agent.
 */
export function readCanvasOp(body: string, refs: Map<string, CanvasPiece>): CanvasChange | string {
  let parsed: any;
  try {
    parsed = JSON.parse(body);
  } catch {
    return 'The "body" of edit-canvas is not one JSON object.';
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    return 'The "body" of edit-canvas is not one JSON object.';
  const list = (key: string) => (Array.isArray(parsed[key]) ? (parsed[key] as any[]) : []);
  const adds = list('add');
  const changes = list('change');
  const joins = list('connect');
  if (!adds.length && !changes.length && !joins.length)
    return 'Your edit-canvas changes nothing. Give "add", "change" or "connect".';
  if (adds.length > MAX_ADD) return `Add at most ${MAX_ADD} pieces at a time.`;
  const ref = (value: unknown) => {
    const name = String(value ?? '').trim();
    return /^\d+$/.test(name) ? `#${name}` : name;
  };
  const out: CanvasChange = { add: [], change: [], connect: [] };
  for (const [i, a] of adds.entries()) {
    const kind = String(a?.kind ?? 'sticky');
    if (!(ADDABLE as readonly string[]).includes(kind))
      return `add ${i + 1}: "kind" must be one of ${ADDABLE.join(', ')}.`;
    const text = String(a?.text ?? '')
      .trim()
      .slice(0, 2000);
    if (!text && kind !== 'frame') return `add ${i + 1}: give its "text".`;
    const piece: CanvasAdd = { kind: kind as Addable, text: text || 'Section' };
    if (kind === 'sticky' && a.color !== undefined && a.color !== null) {
      if (!(STICKY_COLORS as readonly string[]).includes(a.color))
        return `add ${i + 1}: "color" must be one of ${STICKY_COLORS.join(', ')}.`;
      piece.color = a.color;
    }
    if (kind === 'shape' && a.shape !== undefined && a.shape !== null) {
      if (!(SHAPES as readonly string[]).includes(a.shape))
        return `add ${i + 1}: "shape" must be one of ${SHAPES.join(', ')}.`;
      piece.shape = a.shape;
    }
    if (a.in !== undefined && a.in !== null && a.in !== '' && kind !== 'frame') {
      const into = ref(a.in);
      const added = /^\+(\d+)$/.exec(into);
      if (added) {
        const n = Number(added[1]);
        if (n === i + 1 || String(adds[n - 1]?.kind) !== 'frame')
          return `add ${i + 1}: "in" ${into} is not a frame you are adding.`;
        piece.in = into;
      } else {
        const frame = refs.get(into);
        if (!frame || frame.kind !== 'frame')
          return `add ${i + 1}: "in" ${into} is not a frame on this canvas.`;
        piece.in = frame.id;
      }
    }
    out.add.push(piece);
  }
  for (const [i, c] of changes.entries()) {
    const name = ref(c?.piece);
    const piece = refs.get(name);
    if (!piece)
      return `change ${i + 1}: there is no piece ${name || '(none given)'} on this canvas.`;
    if (!['sticky', 'note', 'shape', 'frame'].includes(piece.kind))
      return `change ${i + 1}: ${name} is a ${piece.kind}; only stickies, text, shapes and frames have words to change.`;
    const next: CanvasChange['change'][number] = { piece: piece.id };
    if (typeof c.text === 'string' && c.text.trim()) next.text = c.text.trim().slice(0, 2000);
    if (c.color !== undefined && c.color !== null) {
      if (piece.kind !== 'sticky' || !(STICKY_COLORS as readonly string[]).includes(c.color))
        return `change ${i + 1}: only a sticky has a "color", one of ${STICKY_COLORS.join(', ')}.`;
      next.color = c.color;
    }
    if (!next.text && !next.color) return `change ${i + 1}: give the new "text".`;
    out.change.push(next);
  }
  const end = (value: unknown): string | null => {
    const name = ref(value);
    const added = /^\+(\d+)$/.exec(name);
    if (added) return Number(added[1]) >= 1 && Number(added[1]) <= adds.length ? name : null;
    return refs.get(name)?.id ?? null;
  };
  for (const [i, j] of joins.entries()) {
    const from = end(j?.from);
    const to = end(j?.to);
    if (!from || !to)
      return `connect ${i + 1}: "from" and "to" must each be a piece on the canvas (#n) or one you add (+n).`;
    if (from !== to) out.connect.push({ from, to });
  }
  return out;
}

/** A stored change, read back. Null if it isn't one. */
export function storedCanvasOp(body: string): CanvasChange | null {
  try {
    const p = JSON.parse(body);
    if (!p || typeof p !== 'object') return null;
    return {
      add: Array.isArray(p.add) ? p.add : [],
      change: Array.isArray(p.change) ? p.change : [],
      connect: Array.isArray(p.connect) ? p.connect : [],
    };
  } catch {
    return null;
  }
}

/** What a change does, in a few words for the person deciding it. */
export function canvasOpSummary(op: CanvasChange) {
  const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const kinds = new Map<string, number>();
  for (const a of op.add) kinds.set(a.kind, (kinds.get(a.kind) ?? 0) + 1);
  const names: Record<string, [string, string]> = {
    sticky: ['sticky', 'stickies'],
    note: ['line of text', 'lines of text'],
    shape: ['shape', 'shapes'],
    frame: ['frame', 'frames'],
  };
  const parts = [...kinds].map(([k, n]) => count(n, names[k][0], names[k][1]));
  const said = [
    parts.length ? `add ${parts.join(', ')}` : '',
    op.change.length ? `change ${count(op.change.length, 'piece')}` : '',
    op.connect.length ? `draw ${count(op.connect.length, 'arrow')}` : '',
  ].filter(Boolean);
  return said.join(', ').replace(/^./, (c) => c.toUpperCase());
}

/**
 * Where each added piece goes, and frames that grow to hold what is put in them. New frames and
 * loose pieces are laid out in a row under everything on the canvas (or beside it, when there is
 * no room below); pieces put in an existing frame go under what is already in it.
 */
export function layoutAdds(existing: CanvasPiece[], adds: CanvasAdd[]) {
  const placements: Placement[] = new Array(adds.length);
  const grow = new Map<Id, Placement>();
  const sizeOf = (a: CanvasAdd) => PIECE_SIZES[a.kind as Exclude<Addable, 'frame'>];
  /** Flows pieces left to right in rows no wider than `width`, from (x, y). Returns the height used. */
  const flow = (items: number[], x: number, y: number, width: number) => {
    let cx = x;
    let cy = y;
    let row = 0;
    for (const i of items) {
      const size = sizeOf(adds[i]);
      if (cx > x && cx + size.width > x + width) {
        cx = x;
        cy += row + GAP;
        row = 0;
      }
      placements[i] = { x: cx, y: cy, ...size };
      cx += size.width + GAP;
      row = Math.max(row, size.height);
    }
    return items.length ? cy + row - y : 0;
  };
  const frameInner = 3 * PIECE_SIZES.sticky.width + 2 * GAP;
  const placed = existing.filter((p) => p.placement && p.kind !== 'arrow');

  // Into frames already on the canvas: under what each holds now, growing the frame to fit.
  const frames = placed.filter((p) => p.kind === 'frame');
  for (const frame of frames) {
    const items = adds.flatMap((a, i) => (a.in === frame.id ? [i] : []));
    if (!items.length) continue;
    const f = frame.placement!;
    const held = placed.filter((p) => p !== frame && frameOf(p, frames)?.id === frame.id);
    const top = Math.max(
      f.y + FRAME_HEAD,
      ...held.map((p) => p.placement!.y + p.placement!.height + GAP),
    );
    const used = flow(items, f.x + GAP, top, Math.max(f.width - 2 * GAP, PIECE_SIZES.note.width));
    const bottom = top + used + GAP;
    if (bottom > f.y + f.height) grow.set(frame.id, { ...f, height: bottom - f.y });
  }

  // New frames, each with what goes in it, then loose pieces: blocks side by side.
  type Block = { width: number; height: number; place: (x: number, y: number) => void };
  const blocks: Block[] = [];
  adds.forEach((a, i) => {
    if (a.kind !== 'frame') return;
    const items = adds.flatMap((b, j) => (b.in === `+${i + 1}` ? [j] : []));
    // Measured at the origin, then moved into place.
    const height = FRAME_HEAD + (items.length ? flow(items, 0, 0, frameInner) + GAP : 120);
    const width = Math.max(frameInner + 2 * GAP, 360);
    blocks.push({
      width,
      height,
      place: (x, y) => {
        placements[i] = { x, y, width, height };
        flow(items, x + GAP, y + FRAME_HEAD, frameInner);
      },
    });
  });
  const loose = adds.flatMap((a, i) => (a.kind !== 'frame' && !a.in ? [i] : []));
  if (loose.length) {
    const width = 4 * (PIECE_SIZES.sticky.width + GAP) - GAP;
    const height = flow(loose, 0, 0, width);
    blocks.push({ width, height, place: (x, y) => void flow(loose, x, y, width) });
  }
  if (!blocks.length) return { placements, grow };
  // What is on the canvas now, frames as they will be once grown, and pieces just put into them.
  const taken = [
    ...placed.map((p) => grow.get(p.id) ?? p.placement!),
    ...placements.filter(Boolean),
  ];
  const bottom = Math.max(0, ...taken.map((p) => p.y + p.height));
  const right = Math.max(0, ...taken.map((p) => p.x + p.width));
  const tallest = Math.max(...blocks.map((b) => b.height));
  // Under everything if it fits; otherwise in a column to the right of it.
  let x = MARGIN;
  let y = placed.length ? bottom + MARGIN : MARGIN;
  if (y + tallest > STAGE.height - MARGIN && placed.length) {
    x = Math.min(right + MARGIN, STAGE.width - MARGIN - blocks[0].width);
    y = MARGIN;
  }
  const left = x;
  let row = 0;
  for (const b of blocks) {
    if (x > left && x + b.width > STAGE.width - MARGIN) {
      x = left;
      y += row + MARGIN;
      row = 0;
    }
    b.place(x, Math.max(MARGIN, Math.min(y, STAGE.height - MARGIN - b.height)));
    x += b.width + MARGIN;
    row = Math.max(row, b.height);
  }
  return { placements, grow };
}
