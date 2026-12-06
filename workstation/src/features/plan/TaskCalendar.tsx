import { ChevronLeft, ChevronRight, Plus } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { fromFilters, TaskDetails, useTaskContext } from './Board.tsx';
import { useTaskDrag } from './drag.ts';
import { dueLabel, isLate, matches, monthDays, today, type TaskPrefs } from './tasks.ts';
import type { Goal, Id, Resource } from '../../../shared/types.ts';

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** Whether the window is phone-narrow, kept current as it resizes. */
function useNarrow() {
  const query = '(max-width: 760px)';
  const [narrow, setNarrow] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const list = matchMedia(query);
    const on = () => setNarrow(list.matches);
    list.addEventListener('change', on);
    return () => list.removeEventListener('change', on);
  }, []);
  return narrow;
}

/**
 * A project's tasks by date: a month with each task on its due day. Drag a task to another day
 * (or onto it from "No date") to move its date; click a day to add a task due then. On a phone the
 * month reads as a list of the days that have something due.
 */
export function TaskCalendar({
  page,
  prefs,
  openId,
  setOpenId,
}: {
  page: Resource;
  prefs: TaskPrefs;
  openId: Id | null;
  setOpenId: (id: Id | null) => void;
}) {
  const { tasks, patch, add, meId } = useTaskContext(page);
  const narrow = useNarrow();
  const now = today();
  const [at, setAt] = useState(() => {
    const d = new Date();
    return { year: d.getFullYear(), month: d.getMonth() };
  });
  const [adding, setAdding] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const calRef = useRef<HTMLDivElement>(null);
  const shown = tasks.filter((g) => matches(g, prefs, meId));
  const days = monthDays(at.year, at.month);
  const inMonth = (day: string) => Number(day.slice(5, 7)) - 1 === at.month;
  const due = (day: string) =>
    shown.filter((g) => g.due === day).sort((a, b) => Number(a.done) - Number(b.done));
  const undated = shown.filter((g) => !g.due && !g.done);
  const open = tasks.find((g) => g.id === openId);
  const title = new Date(at.year, at.month, 1).toLocaleDateString(undefined, {
    month: 'long',
    year: 'numeric',
  });
  const step = (by: number) =>
    setAt(({ year, month }) => {
      const d = new Date(year, month + by, 1);
      return { year: d.getFullYear(), month: d.getMonth() };
    });
  // Where a held task would land: a day ('YYYY-MM-DD') or "No date" ('none').
  const { drag, target, begin, wasDrag } = useTaskDrag<string>({
    aim: (x, y) => {
      const at = (document.elementFromPoint(x, y) as HTMLElement | null)?.closest<HTMLElement>(
        '[data-day]',
      );
      return at && calRef.current?.contains(at) ? at.dataset.day! : null;
    },
    same: (a, b) => a === b,
    drop: (id, day) => {
      const g = tasks.find((t) => t.id === id);
      const due = day === 'none' ? null : day;
      if (g && g.due !== due) void patch(g, { due });
    },
    container: calRef,
  });
  const held = drag ? tasks.find((g) => g.id === drag.id) : undefined;

  const chip = (g: Goal) => (
    <button
      key={g.id}
      type="button"
      className={`cal-task is-${g.status} ${isLate(g) ? 'task-late' : ''} ${openId === g.id ? 'is-open' : ''} ${drag?.id === g.id ? 'is-held' : ''}`}
      title={g.title}
      onPointerDown={(e) => begin(e, g.id)}
      onClick={(e) => {
        e.stopPropagation();
        if (!wasDrag()) setOpenId(openId === g.id ? null : g.id);
      }}
    >
      <span className="truncate">{g.title}</span>
    </button>
  );
  const addForm = (day: string) => (
    <form
      className="cal-add"
      onClick={(e) => e.stopPropagation()}
      onSubmit={(e) => {
        e.preventDefault();
        const text = draft.trim();
        setAdding(null);
        setDraft('');
        if (text) void add(text, { ...fromFilters(prefs, meId), due: day });
      }}
    >
      <input
        autoFocus
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={(e) => e.currentTarget.form?.requestSubmit()}
        onKeyDown={(e) => e.key === 'Escape' && setAdding(null)}
        placeholder="Add a task"
        aria-label={`Add a task due ${dueLabel(day)}`}
      />
    </form>
  );

  const agenda = days.filter((d) => inMonth(d) && due(d).length);
  return (
    <div className={`task-cal ${drag ? 'is-dragging' : ''}`} ref={calRef}>
      <div className="cal-head">
        <button type="button" aria-label="Previous month" onClick={() => step(-1)}>
          <ChevronLeft size={14} />
        </button>
        <strong>{title}</strong>
        <button type="button" aria-label="Next month" onClick={() => step(1)}>
          <ChevronRight size={14} />
        </button>
        <button
          type="button"
          className="cal-today"
          onClick={() => {
            const d = new Date();
            setAt({ year: d.getFullYear(), month: d.getMonth() });
          }}
        >
          Today
        </button>
      </div>
      {narrow ? (
        <ol className="cal-agenda" aria-label={`Due in ${title}`}>
          {adding && (
            <li>
              <h4>{dueLabel(adding)}</h4>
              {addForm(adding)}
            </li>
          )}
          {agenda.length === 0 && !adding && (
            <li className="card-empty">Nothing due this month.</li>
          )}
          {agenda.map((day) => (
            <li key={day} className={day === now ? 'is-today' : ''}>
              <h4>{dueLabel(day)}</h4>
              <div>{due(day).map(chip)}</div>
            </li>
          ))}
        </ol>
      ) : (
        <div className="cal-grid" role="grid" aria-label={title}>
          {WEEKDAYS.map((w) => (
            <div key={w} className="cal-weekday" role="columnheader">
              {w}
            </div>
          ))}
          {days.map((day) => (
            <div
              key={day}
              role="gridcell"
              aria-label={dueLabel(day)}
              className={`cal-day ${inMonth(day) ? '' : 'is-other'} ${day === now ? 'is-today' : ''} ${target === day ? 'is-over' : ''}`}
              data-day={day}
              onClick={() => {
                if (wasDrag()) return;
                setAdding(day);
                setDraft('');
              }}
            >
              <span className="cal-date">{Number(day.slice(8))}</span>
              {due(day).map(chip)}
              {adding === day && addForm(day)}
            </div>
          ))}
        </div>
      )}
      <div data-day="none" className={`cal-undated ${target === 'none' ? 'is-over' : ''}`}>
        <h3>
          No date <small>{undated.length}</small>
        </h3>
        <div>
          {undated.map(chip)}
          {undated.length === 0 && <small>Every open task has a date.</small>}
        </div>
      </div>
      {open && (
        <div className="cal-open task is-open">
          <span className="task-title">{open.title}</span>
          <TaskDetails page={page} g={open} />
        </div>
      )}
      {adding === null && (
        <button
          type="button"
          className="cal-add-today"
          onClick={() => {
            setAt({ year: Number(now.slice(0, 4)), month: Number(now.slice(5, 7)) - 1 });
            setAdding(now);
          }}
        >
          <Plus size={14} /> Add a task due today
        </button>
      )}
      {held && drag && (
        <div
          className="cal-task task-ghost"
          aria-hidden="true"
          style={{
            width: drag.width,
            transform: `translate(${drag.x - drag.offX}px, ${drag.y - drag.offY}px)`,
          }}
        >
          <span className="truncate">{held.title}</span>
        </div>
      )}
    </div>
  );
}
