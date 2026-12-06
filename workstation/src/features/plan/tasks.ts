import { useEffect, useState } from 'react';
import {
  GOAL_STATUSES,
  type Goal,
  type GoalStatus,
  type Id,
  type Initiative,
  type User,
} from '../../../shared/types.ts';

/**
 * What every view of a project's tasks shares: the tasks are the project page's goals (one record,
 * `Goal`), and each view is only a way of laying them out. Filters and the chosen layout are a
 * person's own, kept in this browser per page.
 */

export const STATUS_NAMES: Record<GoalStatus, string> = {
  todo: 'To do',
  doing: 'Doing',
  done: 'Done',
};

export type GroupBy = 'status' | 'owner' | 'initiative';
export type DueFilter = 'any' | 'late' | 'week' | 'none';
export type TaskView = 'board' | 'list' | 'calendar';
export type ListSort = 'order' | 'due' | 'title';
export type TaskPrefs = {
  view: TaskView;
  group: GroupBy;
  /** How the list orders tasks inside each group: as placed on the board, by date, or by name. */
  sort: ListSort;
  /** '' anyone, 'me', '-' no owner, or a person's id. */
  owner: string;
  /** '' any, '-' none, or an initiative's id. */
  initiative: string;
  due: DueFilter;
  text: string;
};

const DEFAULTS: TaskPrefs = {
  view: 'board',
  group: 'status',
  sort: 'order',
  owner: '',
  initiative: '',
  due: 'any',
  text: '',
};

export function useTaskPrefs(pageId: Id) {
  const key = `sandbox.tasks.${pageId}`;
  const [prefs, setPrefs] = useState<TaskPrefs>(() => {
    try {
      return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(key) ?? '{}'), text: '' };
    } catch {
      return DEFAULTS;
    }
  });
  useEffect(() => {
    const { text: _text, ...kept } = prefs;
    localStorage.setItem(key, JSON.stringify(kept));
  }, [key, prefs]);
  const set = (patch: Partial<TaskPrefs>) => setPrefs((p) => ({ ...p, ...patch }));
  const filtered =
    prefs.owner !== '' || prefs.initiative !== '' || prefs.due !== 'any' || prefs.text !== '';
  const clear = () => set({ owner: '', initiative: '', due: 'any', text: '' });
  return { prefs, set, filtered, clear };
}

/** Today as YYYY-MM-DD in this person's own time zone. */
export function today(at = new Date()) {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}
export function addDays(day: string, n: number) {
  const [y, m, d] = day.split('-').map(Number);
  return today(new Date(y, m - 1, d + n));
}
export const isLate = (g: Goal) => !!g.due && !g.done && g.due < today();

/** A due date as people say it: Today, Tomorrow, Jun 5, or Jun 5 2028 outside this year. */
export function dueLabel(day: string) {
  const now = today();
  if (day === now) return 'Today';
  if (day === addDays(now, 1)) return 'Tomorrow';
  if (day === addDays(now, -1)) return 'Yesterday';
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(y !== new Date().getFullYear() ? { year: 'numeric' } : {}),
  });
}

export function matches(g: Goal, prefs: TaskPrefs, meId: Id) {
  if (prefs.owner === 'me' && g.ownerId !== meId) return false;
  if (prefs.owner === '-' && g.ownerId) return false;
  if (prefs.owner && !['me', '-'].includes(prefs.owner) && g.ownerId !== prefs.owner) return false;
  if (prefs.initiative === '-' && g.initiativeId) return false;
  if (prefs.initiative && prefs.initiative !== '-' && g.initiativeId !== prefs.initiative)
    return false;
  if (prefs.due === 'late' && !isLate(g)) return false;
  if (prefs.due === 'none' && g.due) return false;
  if (prefs.due === 'week' && (!g.due || g.done || g.due > addDays(today(), 7))) return false;
  const words = prefs.text.trim().toLowerCase();
  if (words && !g.title.toLowerCase().includes(words)) return false;
  return true;
}

/**
 * One column of a board, or one group of a list: which tasks fall in it, and the fields a task
 * gets when it is dropped or added there.
 */
export type Lane = {
  key: string;
  title: string;
  color?: string;
  has: (g: Goal) => boolean;
  sets: { status?: Goal['status']; ownerId?: Id | null; initiativeId?: Id | null };
};

export function lanes(group: GroupBy, people: User[], initiatives: Initiative[]): Lane[] {
  if (group === 'owner') {
    const ids = new Set(people.map((p) => p.id));
    return [
      ...people.map((p) => ({
        key: p.id,
        title: p.name,
        color: p.color,
        has: (g: Goal) => g.ownerId === p.id,
        sets: { ownerId: p.id },
      })),
      {
        key: '-',
        title: 'No owner',
        has: (g: Goal) => !g.ownerId || !ids.has(g.ownerId),
        sets: { ownerId: null },
      },
    ];
  }
  if (group === 'initiative') {
    const ids = new Set(initiatives.map((i) => i.id));
    return [
      ...initiatives.map((i) => ({
        key: i.id,
        title: i.title,
        has: (g: Goal) => g.initiativeId === i.id,
        sets: { initiativeId: i.id },
      })),
      {
        key: '-',
        title: 'No initiative',
        has: (g: Goal) => !g.initiativeId || !ids.has(g.initiativeId),
        sets: { initiativeId: null },
      },
    ];
  }
  return GOAL_STATUSES.map((status) => ({
    key: status,
    title: STATUS_NAMES[status],
    has: (g: Goal) => g.status === status,
    sets: { status },
  }));
}

/** A move not yet confirmed by the server, shown at once so a dropped card does not jump back. */
export type Pending = { sets: Lane['sets'] & { due?: string | null }; beforeId?: Id | null };

/** The tasks in their order, with moves still on their way applied. */
export function withPending(tasks: Goal[], pending: Record<Id, Pending>) {
  let out = [...tasks].sort((a, b) => a.position - b.position);
  for (const [goalId, move] of Object.entries(pending)) {
    const at = out.findIndex((g) => g.id === goalId);
    if (at < 0) continue;
    const goal = { ...out[at], ...move.sets };
    if (move.sets.status) goal.done = move.sets.status === 'done';
    out.splice(at, 1);
    if (move.beforeId === undefined) out.splice(at, 0, goal);
    else {
      const before = move.beforeId ? out.findIndex((g) => g.id === move.beforeId) : -1;
      out.splice(before < 0 ? out.length : before, 0, goal);
    }
    out = out.map((g, index) => ({ ...g, position: index + 1 }));
  }
  return out;
}

/** The weeks shown for a month, Monday first. */
export function monthDays(year: number, month: number) {
  const first = new Date(year, month, 1);
  const lead = (first.getDay() + 6) % 7;
  const start = today(new Date(year, month, 1 - lead));
  const days = Array.from({ length: 42 }, (_, n) => addDays(start, n));
  // Only the weeks that hold a day of the month.
  return Number(days[35].slice(8)) <= 14 ? days.slice(0, 35) : days;
}
