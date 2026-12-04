import { cellEdits } from '../../shared/formula.ts';
import { readOp, runOp } from '../../shared/sheetOps.ts';
import { readCanvasOp, type CanvasPiece } from '../../shared/canvasOps.ts';
import { exactOnPage } from '../../shared/markdownQuote.ts';
import type { CellRange, JobKind, Proposal } from '../../shared/types.ts';
import type { AgentResult } from './runtime.ts';

/** What an answer is checked against: only things the agent was actually given. */
export type CheckContext = {
  kind: JobKind;
  /** Titles of every page the agent may read, lower-cased. */
  titles: Set<string>;
  /** The page an edit would change, if there is one in question. */
  editTarget: { title: string; body: string } | null;
  colleagues: string[];
  /** Titles of the sheets the agent may change, lower-cased. */
  sheets: Set<string>;
  /** A sheet's cells by its title, for working out what a sheet-ops proposal would do. */
  sheetRows?: (title: string) => string[][] | null;
  /** The cells the person chose, when the request is anchored on a sheet. */
  chosen?: { title: string; range: CellRange } | null;
  /** A canvas the agent read, by the title an edit-canvas gives, with its pieces by name. */
  canvas?: (title: string) => { title: string; names: Map<string, CanvasPiece> } | null;
  /** Titles of the goals the agent may see, lower-cased: the plan's and those of pages it can open. */
  goals?: Set<string>;
};

/** What an edit-doc gives as its "title" to replace the whole page in question. */
export const WHOLE_PAGE = '(whole page)';

/**
 * An edit to a document that quotes the words as a person sees them ("We ship on Friday") is
 * pointed at the Markdown those words are written in ("We **ship** on Friday"), so it applies.
 */
export function fitToPage(result: AgentResult, ctx: CheckContext): AgentResult {
  const p = result.proposal;
  if (p?.kind !== 'edit-doc' || !ctx.editTarget) return result;
  // A restructure or rewrite of the whole page names the page, not every word of it.
  if (p.title.trim() === WHOLE_PAGE || p.title === ctx.editTarget.body)
    return { ...result, proposal: { ...p, title: ctx.editTarget.body, whole: true } };
  if (ctx.editTarget.body.includes(p.title)) return result;
  const exact = exactOnPage(ctx.editTarget.body, p.title);
  return exact ? { ...result, proposal: { ...p, title: exact } } : result;
}

/** What is wrong with an edit-canvas proposal, or null when it would apply. */
export function canvasOpProblem(p: Proposal, ctx: CheckContext): string | null {
  const canvas = ctx.canvas?.(p.title) ?? null;
  if (!canvas)
    return `"${p.title}" is not a canvas you were given. For "edit-canvas", "title" is a canvas's exact title.`;
  const op = readCanvasOp(p.body, canvas.names);
  return typeof op === 'string' ? `Your edit-canvas on "${canvas.title}": ${op}` : null;
}

/** What is wrong with an add-goal or set-goal proposal, or null when it would apply. */
export function goalProblem(p: Proposal, ctx: CheckContext): string | null {
  if (p.kind === 'add-goal') {
    const page = p.body.trim().toLowerCase();
    if (page ? !ctx.titles.has(page) : !ctx.editTarget)
      return page
        ? `"${p.body.trim()}" is not a page you were given. For "add-goal", "body" is the exact title of the page the goal is for.`
        : 'You proposed "add-goal" but no page is in question. Put the exact title of the page in "body".';
  }
  if (p.kind === 'set-goal') {
    if (!['todo', 'doing', 'done'].includes(p.body.trim().toLowerCase()))
      return 'For "set-goal", "body" is one of todo, doing or done.';
    if (!ctx.goals?.has(p.title.trim().toLowerCase()))
      return `"${p.title}" is not a goal you were given. For "set-goal", "title" is a goal's exact text.`;
  }
  return null;
}

/** What is wrong with a sheet-ops proposal, or null when it would run. */
export function sheetOpProblem(p: Proposal, ctx: CheckContext): string | null {
  const rows = ctx.sheetRows?.(p.title) ?? null;
  if (!ctx.sheets.has(p.title.trim().toLowerCase()) || !rows)
    return `"${p.title}" is not a sheet you were given. For "sheet-ops", "title" is a sheet's exact title.`;
  const chosen =
    ctx.chosen && ctx.chosen.title.toLowerCase() === p.title.trim().toLowerCase()
      ? ctx.chosen.range
      : null;
  const op = readOp(p.body, chosen);
  if (typeof op === 'string') return `Your sheet-ops body: ${op}`;
  const result = runOp(rows, op);
  return result.ok ? null : `Your sheet-ops on "${p.title}" cannot run: ${result.error}`;
}

/**
 * Problems with a model's answer that the model can fix if told. Each is written as an
 * instruction back to the model, so the same text serves as feedback for one retry.
 */
export function problemsWith(result: AgentResult, ctx: CheckContext): string[] {
  const problems: string[] = [];
  if (result.malformed)
    problems.push(
      'Your answer was not a single JSON object in the required shape. Return only that object.',
    );
  const asked = ctx.kind === 'ask' || ctx.kind === 'instruction';
  if (asked && !result.skip && !result.reply && !result.proposal && !result.malformed)
    problems.push('Your answer had no "reply". Someone asked you something: answer it.');
  const unknown = (result.sources ?? []).filter((t) => !ctx.titles.has(t.toLowerCase()));
  if (unknown.length)
    problems.push(
      `These "sources" are not pages you were given: ${unknown.map((t) => `"${t}"`).join(', ')}. Use exact page titles from context, or leave them out.`,
    );
  const p = result.proposal;
  if (p?.kind === 'edit-doc') {
    if (!ctx.editTarget)
      problems.push(
        'You proposed "edit-doc" but no page is in question. Ask which page to change, or propose "create-doc" instead.',
      );
    else if (!ctx.editTarget.body.includes(p.title))
      problems.push(
        `The text to replace ("title" of your edit-doc) does not appear on "${ctx.editTarget.title}" exactly. Copy it character for character from the page, including punctuation and line breaks.`,
      );
  }
  if (p?.kind === 'edit-cells') {
    if (!ctx.sheets.has(p.title.trim().toLowerCase()))
      problems.push(
        `"${p.title}" is not a sheet you were given. For "edit-cells", "title" is a sheet's exact title.`,
      );
    if (!cellEdits(p.body))
      problems.push(
        'The "body" of your edit-cells is not one change per line like "B3 = 2800". Write only lines of a cell and its value.',
      );
  }
  if (p?.kind === 'sheet-ops') {
    const problem = sheetOpProblem(p, ctx);
    if (problem) problems.push(problem);
  }
  if (p?.kind === 'edit-canvas') {
    const problem = canvasOpProblem(p, ctx);
    if (problem) problems.push(problem);
  }
  if (p) {
    const problem = goalProblem(p, ctx);
    if (problem) problems.push(problem);
  }
  if (result.handoff) {
    const to = result.handoff.to.toLowerCase();
    if (!ctx.colleagues.some((c) => c.toLowerCase() === to))
      problems.push(
        ctx.colleagues.length
          ? `"${result.handoff.to}" is not one of your colleagues (${ctx.colleagues.join(', ')}). Use an exact name or answer yourself.`
          : `You have no colleagues to hand work to. Answer yourself.`,
      );
  }
  return problems;
}

/**
 * After the one retry, removes whatever is still wrong so nothing false is posted, and says
 * plainly in the reply what was left out.
 */
export function keepOnlyValid(result: AgentResult, ctx: CheckContext): AgentResult {
  const out: AgentResult = { ...result };
  const notes: string[] = [];
  if (out.sources) out.sources = out.sources.filter((t) => ctx.titles.has(t.toLowerCase()));
  if (
    out.proposal?.kind === 'edit-doc' &&
    (!ctx.editTarget || !ctx.editTarget.body.includes(out.proposal.title))
  ) {
    delete out.proposal;
    notes.push(
      ctx.editTarget
        ? `I couldn't match the text to change on "${ctx.editTarget.title}", so I haven't suggested an edit.`
        : "I couldn't tell which page to change, so I haven't suggested an edit. Open the page or select the text and ask again.",
    );
  }
  if (
    out.proposal?.kind === 'edit-cells' &&
    (!ctx.sheets.has(out.proposal.title.trim().toLowerCase()) || !cellEdits(out.proposal.body))
  ) {
    delete out.proposal;
    notes.push("I couldn't put that change to the sheet together, so I haven't suggested it.");
  }
  if (out.proposal?.kind === 'sheet-ops') {
    const problem = sheetOpProblem(out.proposal, ctx);
    if (problem) {
      delete out.proposal;
      notes.push(
        `I couldn't set that up on the sheet: ${problem.replace(/^Your sheet-ops[^:]*: /, '')}`,
      );
    }
  }
  if (out.proposal?.kind === 'edit-canvas') {
    const problem = canvasOpProblem(out.proposal, ctx);
    if (problem) {
      delete out.proposal;
      notes.push(
        `I couldn't put that change to the canvas together, so I haven't suggested it: ${problem.replace(/^Your edit-canvas on "[^"]*": /, '')}`,
      );
    }
  }
  if (out.proposal && goalProblem(out.proposal, ctx)) {
    delete out.proposal;
    notes.push("I couldn't tell which page or goal that was for, so I haven't suggested it.");
  }
  if (
    out.handoff &&
    !ctx.colleagues.some((c) => c.toLowerCase() === out.handoff!.to.toLowerCase())
  ) {
    notes.push(
      `I couldn't hand this to "${out.handoff.to}": there's no colleague by that name here.`,
    );
    delete out.handoff;
  }
  if (out.malformed && !out.reply)
    out.reply = "I couldn't put an answer together. Try asking again.";
  delete out.malformed;
  if (notes.length) out.reply = [out.reply, ...notes].filter(Boolean).join('\n\n');
  return out;
}
