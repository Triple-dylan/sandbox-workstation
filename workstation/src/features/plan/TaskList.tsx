import { Plus } from 'lucide-react';
import { useState } from 'react';
import { Choice } from '../../app/Choice.tsx';
import { useWorkspace } from '../../app/workspace.tsx';
import { nameStyle } from '../agents/Character.tsx';
import { fromFilters, LinkChip, TaskDetails, useTaskContext } from './Board.tsx';
import { STATUS_NAMES } from './Plan.tsx';
import { dueLabel, isLate, lanes, matches, type TaskPrefs } from './tasks.ts';
import {
  GOAL_STATUSES,
  type Goal,
  type GoalStatus,
  type Id,
  type Resource,
} from '../../../shared/types.ts';

/**
 * A project's tasks as a list: one row each, in the same groups as the board's columns, with
 * status, owner and date changed right on the row. Good for many tasks, and for reading on a phone.
 */
export function TaskList({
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
  const { user, resource } = useWorkspace();
  const { people, initiatives, tasks, patch, add, meId } = useTaskContext(page);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const shown = tasks.filter((g) => matches(g, prefs, meId));
  const order = (a: Goal, b: Goal) =>
    prefs.sort === 'due'
      ? (a.due ?? '9999').localeCompare(b.due ?? '9999') || a.position - b.position
      : prefs.sort === 'title'
        ? a.title.localeCompare(b.title)
        : a.position - b.position;

  return (
    <div className="task-list">
      {lanes(prefs.group, people, initiatives).map((lane) => {
        const here = shown.filter((g) => lane.has(g)).sort(order);
        const draft = drafts[lane.key] ?? '';
        return (
          <section key={lane.key} className="task-group" aria-label={lane.title}>
            <h3>
              <span className="truncate" style={nameStyle(lane.color)}>
                {lane.title}
              </span>{' '}
              <small>{here.length}</small>
            </h3>
            <ol>
              {here.map((g) => {
                const owner = user(g.ownerId);
                const agent = user(g.agentId);
                const link = resource(g.linkId);
                const initiative = initiatives.find((i) => i.id === g.initiativeId);
                const open = openId === g.id;
                return (
                  <li
                    key={g.id}
                    className={`task-row ${g.done ? 'done' : ''} ${open ? 'is-open' : ''}`}
                  >
                    <div className="task-row-line">
                      <Choice<GoalStatus>
                        label="Status"
                        value={g.status}
                        options={GOAL_STATUSES.map((k) => [k, STATUS_NAMES[k]] as const)}
                        onChange={(status) => void patch(g, { status })}
                      />
                      {open ? (
                        <input
                          className="task-title"
                          defaultValue={g.title}
                          key={g.title}
                          aria-label="Task"
                          autoFocus
                          onBlur={(e) =>
                            e.target.value.trim() &&
                            e.target.value.trim() !== g.title &&
                            void patch(g, { title: e.target.value })
                          }
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                            if (e.key === 'Escape') setOpenId(null);
                          }}
                        />
                      ) : (
                        <button
                          type="button"
                          className="task-title"
                          aria-expanded={false}
                          onClick={() => setOpenId(g.id)}
                        >
                          {g.title}
                        </button>
                      )}
                      <span className="task-row-facts">
                        <span className="truncate" style={nameStyle(owner?.color)}>
                          {prefs.group !== 'owner' ? owner?.name : ''}
                        </span>
                        <span className="truncate" style={nameStyle(agent?.color)}>
                          {agent?.name}
                        </span>
                        <span className="truncate">
                          {prefs.group !== 'initiative' ? initiative?.title : ''}
                        </span>
                        <span className="task-row-link">{link && <LinkChip page={link} />}</span>
                        <span className={`task-row-due ${isLate(g) ? 'task-late' : ''}`}>
                          {g.due ? `${dueLabel(g.due)}${isLate(g) ? ' · late' : ''}` : ''}
                        </span>
                      </span>
                    </div>
                    {open && <TaskDetails page={page} g={g} />}
                  </li>
                );
              })}
            </ol>
            <form
              className="plan-add"
              onSubmit={(e) => {
                e.preventDefault();
                const title = draft.trim();
                if (!title) return;
                setDrafts((d) => ({ ...d, [lane.key]: '' }));
                void add(title, { ...fromFilters(prefs, meId), ...lane.sets });
              }}
            >
              <Plus size={14} />
              <input
                value={draft}
                onChange={(e) => setDrafts((d) => ({ ...d, [lane.key]: e.target.value }))}
                placeholder="Add a task"
                aria-label={`Add a task to ${lane.title}`}
              />
            </form>
          </section>
        );
      })}
    </div>
  );
}
