import { Link2, Plus, Search, Trash2, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { Choice } from '../../app/Choice.tsx';
import { KindIcon } from '../../app/util.tsx';
import { useWorkspace } from '../../app/workspace.tsx';
import { api } from '../../data/client.ts';
import { nameStyle } from '../agents/Character.tsx';
import { useTaskDrag } from './drag.ts';
import { STATUS_NAMES } from './Plan.tsx';
import {
  dueLabel,
  isLate,
  lanes,
  matches,
  withPending,
  type GroupBy,
  type Lane,
  type Pending,
  type TaskPrefs,
  useTaskPrefs,
} from './tasks.ts';
import {
  GOAL_STATUSES,
  isPage,
  type Goal,
  type GoalStatus,
  type Id,
  type Resource,
} from '../../../shared/types.ts';

/** The people, agents and initiatives a project page's tasks can name. */
export function useTaskContext(page: Resource) {
  const { s, user, run } = useWorkspace();
  const members = s.members.filter((m) => m.spaceId === page.spaceId).map((m) => user(m.userId));
  const people = members.filter((u) => u?.kind === 'human').map((u) => u!);
  const agents = members.filter((u) => u?.kind === 'agent' && !u.retired).map((u) => u!);
  const initiatives = s.initiatives.filter((i) => i.spaceId === page.spaceId);
  const tasks = s.goals.filter((g) => g.resourceId === page.id);
  const patch = (g: Goal, body: Record<string, unknown>) =>
    run(() => api(`/goals/${g.id}`, { method: 'PATCH', body }));
  const add = (title: string, fields: Record<string, unknown> = {}) =>
    run(() =>
      api('/goals', { body: { spaceId: page.spaceId, resourceId: page.id, title, ...fields } }),
    );
  return { people, agents, initiatives, tasks, patch, add, meId: s.me.id };
}

/** Filters and grouping over a project's tasks, above whichever view shows them. */
export function TaskTools({
  page,
  prefs,
  set,
  filtered,
  clear,
}: ReturnType<typeof useTaskPrefs> & { page: Resource }) {
  const { people, initiatives } = useTaskContext(page);
  return (
    <div className="task-tools" role="toolbar" aria-label="Show tasks">
      <span className="task-views" role="radiogroup" aria-label="View">
        {(
          [
            ['board', 'Board'],
            ['list', 'List'],
            ['calendar', 'Calendar'],
          ] as const
        ).map(([view, name]) => (
          <button
            key={view}
            type="button"
            role="radio"
            aria-checked={prefs.view === view}
            className={prefs.view === view ? 'is-on' : ''}
            onClick={() => set({ view })}
          >
            {name}
          </button>
        ))}
      </span>
      {prefs.view !== 'calendar' && (
        <Choice<GroupBy>
          label={prefs.view === 'list' ? 'Groups by' : 'Columns by'}
          value={prefs.group}
          options={[
            ['status', 'By status'],
            ['owner', 'By owner'],
            ['initiative', 'By initiative'],
          ]}
          onChange={(group) => set({ group })}
        />
      )}
      {prefs.view === 'list' && (
        <Choice<TaskPrefs['sort']>
          label="Order"
          value={prefs.sort}
          options={[
            ['order', 'As placed'],
            ['due', 'By date'],
            ['title', 'By name'],
          ]}
          onChange={(sort) => set({ sort })}
        />
      )}
      <Choice
        label="Owner"
        value={prefs.owner}
        options={[
          ['', 'Anyone'],
          ['me', 'Mine'],
          ...people.map((p) => [p.id, p.name] as const),
          ['-', 'No owner'],
        ]}
        onChange={(owner) => set({ owner })}
      />
      {initiatives.length > 0 && (
        <Choice
          label="Initiative"
          value={prefs.initiative}
          options={[
            ['', 'Any initiative'],
            ...initiatives.map((i) => [i.id, i.title] as const),
            ['-', 'No initiative'],
          ]}
          onChange={(initiative) => set({ initiative })}
        />
      )}
      <Choice<TaskPrefs['due']>
        label="Due"
        value={prefs.due}
        options={[
          ['any', 'Any date'],
          ['late', 'Late'],
          ['week', 'Due in a week'],
          ['none', 'No date'],
        ]}
        onChange={(due) => set({ due })}
      />
      <label className="task-find">
        <Search size={13} aria-hidden="true" />
        <input
          value={prefs.text}
          onChange={(e) => set({ text: e.target.value })}
          placeholder="Find a task"
          aria-label="Find a task"
        />
      </label>
      {filtered && (
        <button type="button" className="task-clear" onClick={clear}>
          Clear
        </button>
      )}
    </div>
  );
}

/** The fields a new task gets from the filters in force, so it stays in view once added. */
export function fromFilters(prefs: TaskPrefs, meId: Id) {
  return {
    ...(prefs.owner === 'me' ? { ownerId: meId } : {}),
    ...(prefs.owner && !['me', '-'].includes(prefs.owner) ? { ownerId: prefs.owner } : {}),
    ...(prefs.initiative && prefs.initiative !== '-' ? { initiativeId: prefs.initiative } : {}),
  };
}

/** A task's details, open under its title on any view: everything about it, each one editable. */
export function TaskDetails({ page, g }: { page: Resource; g: Goal }) {
  const { user, resource, pick, run } = useWorkspace();
  const { people, agents, initiatives, patch } = useTaskContext(page);
  const link = resource(g.linkId);
  return (
    <div className="task-details" onPointerDown={(e) => e.stopPropagation()}>
      <Choice<GoalStatus>
        label="Status"
        value={g.status}
        options={GOAL_STATUSES.map((k) => [k, STATUS_NAMES[k]] as const)}
        onChange={(status) => void patch(g, { status })}
      />
      <Choice
        label="Owner"
        value={g.ownerId ?? ''}
        style={nameStyle(user(g.ownerId)?.color)}
        options={[['', 'No owner'], ...people.map((p) => [p.id, p.name] as const)]}
        onChange={(v) => void patch(g, { ownerId: v || null })}
      />
      <Choice
        label="Agent"
        value={g.agentId ?? ''}
        options={[['', 'No agent'], ...agents.map((a) => [a.id, a.name] as const)]}
        onChange={(v) => void patch(g, { agentId: v || null })}
      />
      {(initiatives.length > 0 || g.initiativeId) && (
        <Choice
          label="Initiative it serves"
          value={g.initiativeId ?? ''}
          options={[['', 'No initiative'], ...initiatives.map((i) => [i.id, i.title] as const)]}
          onChange={(v) => void patch(g, { initiativeId: v || null })}
        />
      )}
      <input
        type="date"
        aria-label={`Date for ${g.title}`}
        value={g.due ?? ''}
        onChange={(e) => void patch(g, { due: e.target.value || null })}
      />
      {link ? (
        <span className="task-link-edit">
          <LinkChip page={link} />
          <button
            type="button"
            aria-label="Unlink the page"
            title="Unlink"
            onClick={() => void patch(g, { linkId: null })}
          >
            <X size={12} />
          </button>
        </span>
      ) : (
        <button
          type="button"
          className="task-link-add"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            pick({
              title: 'Link a page to this task',
              anchor: { left: r.left, top: r.bottom + 4 },
              filter: (p) => p.spaceId === page.spaceId && isPage(p.kind) && p.id !== page.id,
              onPick: (t) => {
                if (t.type === 'page') void patch(g, { linkId: t.id });
              },
            });
          }}
        >
          <Link2 size={12} /> Link a page
        </button>
      )}
      <button
        type="button"
        className="task-remove"
        aria-label={`Remove ${g.title}`}
        title="Remove"
        onClick={() => void run(() => api(`/goals/${g.id}`, { method: 'DELETE' }))}
      >
        <Trash2 size={12} />
      </button>
    </div>
  );
}

/** A linked page, opened beside this one. */
export function LinkChip({ page }: { page: Resource }) {
  const { open } = useWorkspace();
  return (
    <button
      type="button"
      className="task-link"
      title={`Open ${page.title} beside this one`}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        open({ type: 'page', id: page.id }, true);
      }}
    >
      <KindIcon kind={page.kind} size={12} />
      <span className="truncate">{page.title}</span>
    </button>
  );
}

/** The short facts on a card or row: initiative, owner, agent, date, linked page. */
export function TaskFacts({ page, g, group }: { page: Resource; g: Goal; group?: GroupBy }) {
  const { user, resource } = useWorkspace();
  const { initiatives } = useTaskContext(page);
  const initiative = initiatives.find((i) => i.id === g.initiativeId);
  const owner = user(g.ownerId);
  const agent = user(g.agentId);
  const link = resource(g.linkId);
  return (
    <span className="task-facts">
      {group !== 'status' && (
        <span className={`goal-status is-${g.status}`}>{STATUS_NAMES[g.status]}</span>
      )}
      {group !== 'owner' && owner && <span style={nameStyle(owner.color)}>{owner.name}</span>}
      {agent && <span style={nameStyle(agent.color)}>{agent.name}</span>}
      {g.due && (
        <span className={isLate(g) ? 'task-late' : ''}>
          {dueLabel(g.due)}
          {isLate(g) ? ' · late' : ''}
        </span>
      )}
      {group !== 'initiative' && initiative && (
        <span className="task-initiative truncate">{initiative.title}</span>
      )}
      {link && <LinkChip page={link} />}
    </span>
  );
}

/**
 * A project's tasks as a board: a column per status, owner or initiative. Cards move by dragging
 * (a mouse at once, a finger after a short hold so the page still scrolls), and every column takes
 * a new card at its foot. Each move is one PATCH through the store's checks; everyone with the page
 * open sees it through the live stream.
 */
export function TaskBoard({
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
  const { people, initiatives, tasks, patch, add, meId } = useTaskContext(page);
  const [pending, setPending] = useState<Record<Id, Pending>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const boardRef = useRef<HTMLDivElement>(null);

  const columns = lanes(prefs.group, people, initiatives);
  const shown = withPending(tasks, pending).filter((g) => matches(g, prefs, meId));
  const laneOf = (key: string) => columns.find((c) => c.key === key);

  const commit = async (g: Goal, lane: Lane, before: Id | null) => {
    const inLane = shown.filter((t) => lane.has(t));
    const at = inLane.findIndex((t) => t.id === g.id);
    if (at >= 0 && (inLane[at + 1]?.id ?? null) === before) return;
    setPending((p) => ({ ...p, [g.id]: { sets: lane.sets, beforeId: before } }));
    try {
      await patch(g, { ...lane.sets, beforeId: before });
    } finally {
      setPending(({ [g.id]: _done, ...rest }) => rest);
    }
  };

  // Where the pointer is over the board: which column, and which card it would land before.
  const aim = (x: number, y: number, id: Id) => {
    const col = (document.elementFromPoint(x, y) as HTMLElement | null)?.closest<HTMLElement>(
      '[data-lane]',
    );
    if (!col || !boardRef.current?.contains(col)) return null;
    let before: Id | null = null;
    for (const card of col.querySelectorAll<HTMLElement>('[data-card]')) {
      if (card.dataset.card === id) continue;
      const r = card.getBoundingClientRect();
      if (y < r.top + r.height / 2) {
        before = card.dataset.card!;
        break;
      }
    }
    return { lane: col.dataset.lane!, before };
  };

  const { drag, target, begin, wasDrag } = useTaskDrag({
    aim,
    same: (x, y) => x.lane === y.lane && x.before === y.before,
    drop: (id, t) => {
      const g = tasks.find((task) => task.id === id);
      const lane = laneOf(t.lane);
      if (g && lane) void commit(g, lane, t.before);
    },
    container: boardRef,
  });

  const held = drag ? tasks.find((t) => t.id === drag.id) : undefined;
  const gap = (key: string) =>
    held && <li key={`gap-${key}`} className="task-gap" style={{ height: drag!.height }} />;

  return (
    <div
      ref={boardRef}
      className={`board-cols ${held ? 'is-dragging' : ''}`}
      style={{ ['--lanes' as string]: columns.length }}
    >
      {columns.map((lane) => {
        const here = shown.filter((g) => lane.has(g));
        const done = here.filter((g) => g.done).length;
        const aimed = target?.lane === lane.key ? target : null;
        const draft = drafts[lane.key] ?? '';
        return (
          <div
            key={lane.key}
            data-lane={lane.key}
            className={`board-col ${aimed ? 'is-target' : ''}`}
            role="group"
            aria-label={lane.title}
          >
            <h3>
              <span className="truncate" style={nameStyle(lane.color)}>
                {lane.title}
              </span>{' '}
              <small>
                {prefs.group === 'status' || !here.length ? here.length : `${done}/${here.length}`}
              </small>
            </h3>
            <ol>
              {here.map((g) => [
                aimed && aimed.before === g.id ? gap(g.id) : null,
                <li
                  key={g.id}
                  data-card={g.id}
                  className={`task ${g.done ? 'done' : ''} ${drag?.id === g.id ? 'is-held' : ''} ${openId === g.id ? 'is-open' : ''}`}
                  onPointerDown={(e) => {
                    if (openId === g.id) return;
                    const at = e.target as HTMLElement;
                    if (at.closest('input, a, textarea, .task-details, .task-link')) return;
                    begin(e, g.id);
                  }}
                  onClick={(e) => {
                    if (wasDrag()) return;
                    if ((e.target as HTMLElement).closest('input, .task-details, .task-link'))
                      return;
                    setOpenId(openId === g.id ? null : g.id);
                  }}
                >
                  {openId === g.id ? (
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
                    <button type="button" className="task-title" aria-expanded={false}>
                      {g.title}
                    </button>
                  )}
                  {openId === g.id ? (
                    <TaskDetails page={page} g={g} />
                  ) : (
                    <TaskFacts page={page} g={g} group={prefs.group} />
                  )}
                </li>,
              ])}
              {aimed && aimed.before === null && gap('end')}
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
          </div>
        );
      })}
      {held && drag && (
        <div
          className="task task-ghost"
          aria-hidden="true"
          style={{
            width: drag.width,
            transform: `translate(${drag.x - drag.offX}px, ${drag.y - drag.offY}px) rotate(1.5deg)`,
          }}
        >
          <span className="task-title">{held.title}</span>
          <TaskFacts page={page} g={held} group={prefs.group} />
        </div>
      )}
    </div>
  );
}
