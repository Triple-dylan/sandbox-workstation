import { ArrowLeft, ArrowRight, Plus, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Choice } from '../app/Choice.tsx';
import { KindIcon } from '../app/util.tsx';
import { useWorkspace } from '../app/workspace.tsx';
import { api } from '../data/client.ts';
import { nameStyle } from '../features/agents/Character.tsx';
import { InitiativeList } from '../features/plan/Initiatives.tsx';
import { STATUS_NAMES } from '../features/plan/Plan.tsx';
import { GOAL_STATUSES, type Goal, type GoalStatus, type Resource } from '../../shared/types.ts';

/**
 * A project manager page: what the project is for, the space's initiatives, the project's own
 * tasks on a board (to do, doing, done), and the goals set on the space's other pages. The tasks
 * are this page's goals, so an agent reads and suggests them the same way.
 */
export function ProjectPage({ page }: { page: Resource }) {
  const { s, space, run, user, open, resource } = useWorkspace();
  const [about, setAbout] = useState(page.body);
  const sent = useRef(page.body);
  const [draft, setDraft] = useState('');
  const [dragging, setDragging] = useState<string | null>(null);
  // A teammate's change to the description shows unless you are typing in it.
  const typing = useRef(false);
  useEffect(() => {
    if (page.body === sent.current || typing.current) return;
    sent.current = page.body;
    setAbout(page.body);
  }, [page.body]);
  const saveAbout = () => {
    typing.current = false;
    if (about === sent.current) return;
    sent.current = about;
    void run(() => api(`/resources/${page.id}`, { method: 'PATCH', body: { body: about } }));
  };

  const tasks = s.goals.filter((g) => g.resourceId === page.id);
  const elsewhere = s.goals.filter(
    (g) => g.spaceId === page.spaceId && g.resourceId && g.resourceId !== page.id,
  );
  const initiatives = s.initiatives.filter((i) => i.spaceId === page.spaceId);
  const members = s.members.filter((m) => m.spaceId === page.spaceId).map((m) => user(m.userId));
  const people = members.filter((u) => u?.kind === 'human');
  const agents = members.filter((u) => u?.kind === 'agent' && !u.retired);
  const patch = (g: Goal, body: Record<string, unknown>) =>
    void run(() => api(`/goals/${g.id}`, { method: 'PATCH', body }));
  const add = async () => {
    const title = draft.trim();
    if (!title) return;
    setDraft('');
    await run(() => api('/goals', { body: { spaceId: page.spaceId, resourceId: page.id, title } }));
  };
  const step = (status: GoalStatus, by: -1 | 1) =>
    GOAL_STATUSES[GOAL_STATUSES.indexOf(status) + by] as GoalStatus | undefined;

  const card = (g: Goal) => (
    <li
      key={g.id}
      className={`task ${g.done ? 'done' : ''}`}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData('text/plain', g.id);
        setDragging(g.id);
      }}
      onDragEnd={() => setDragging(null)}
    >
      <input
        className="task-title"
        defaultValue={g.title}
        key={g.title}
        aria-label="Task"
        onBlur={(e) => e.target.value.trim() !== g.title && patch(g, { title: e.target.value })}
        onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
      />
      <span className="plan-meta">
        {(initiatives.length > 0 || g.initiativeId) && (
          <Choice
            label="Initiative it serves"
            value={g.initiativeId ?? ''}
            options={[['', 'Initiative'], ...initiatives.map((i) => [i.id, i.title] as const)]}
            onChange={(v) => patch(g, { initiativeId: v || null })}
          />
        )}
        <Choice
          label="Owner"
          value={g.ownerId ?? ''}
          style={nameStyle(user(g.ownerId)?.color)}
          options={[['', 'Owner'], ...people.map((p) => [p!.id, p!.name] as const)]}
          onChange={(v) => patch(g, { ownerId: v || null })}
        />
        <Choice
          label="Agent"
          value={g.agentId ?? ''}
          options={[['', 'Agent'], ...agents.map((a) => [a!.id, a!.name] as const)]}
          onChange={(v) => patch(g, { agentId: v || null })}
        />
        <input
          type="date"
          aria-label={`Date for ${g.title}`}
          value={g.due ?? ''}
          onChange={(e) => patch(g, { due: e.target.value || null })}
        />
        <span className="task-moves">
          {step(g.status, -1) && (
            <button
              aria-label={`Move ${g.title} back to ${STATUS_NAMES[step(g.status, -1)!]}`}
              title={`Back to ${STATUS_NAMES[step(g.status, -1)!]}`}
              onClick={() => patch(g, { status: step(g.status, -1) })}
            >
              <ArrowLeft size={12} />
            </button>
          )}
          {step(g.status, 1) && (
            <button
              aria-label={`Move ${g.title} on to ${STATUS_NAMES[step(g.status, 1)!]}`}
              title={`On to ${STATUS_NAMES[step(g.status, 1)!]}`}
              onClick={() => patch(g, { status: step(g.status, 1) })}
            >
              <ArrowRight size={12} />
            </button>
          )}
          <button
            aria-label={`Remove ${g.title}`}
            title="Remove"
            onClick={() => void run(() => api(`/goals/${g.id}`, { method: 'DELETE' }))}
          >
            <Trash2 size={12} />
          </button>
        </span>
      </span>
    </li>
  );

  // Goals on other pages, grouped by the initiative they serve; open ones first.
  const groups = [
    ...initiatives.map((i) => ({ id: i.id, title: i.title })),
    { id: '', title: 'Not tied to an initiative' },
  ]
    .map((group) => ({
      ...group,
      goals: elsewhere
        .filter((g) => (g.initiativeId ?? '') === group.id)
        .sort((a, b) => Number(a.done) - Number(b.done)),
    }))
    .filter((group) => group.goals.length);

  return (
    <div className="project-page">
      <div className="project-inner">
        <textarea
          className="project-about"
          value={about}
          placeholder="What this project is for, and what done looks like"
          aria-label="What this project is for"
          rows={Math.min(6, Math.max(2, about.split('\n').length))}
          onChange={(e) => {
            typing.current = true;
            setAbout(e.target.value);
          }}
          onBlur={saveAbout}
        />

        <section aria-label="Initiatives">
          <h2>
            Initiatives <small>for everyone in {space.name}</small>
          </h2>
          <InitiativeList spaceId={page.spaceId} />
        </section>

        <section aria-label="Tasks">
          <h2>
            Tasks{' '}
            <small>
              {tasks.filter((t) => t.done).length} of {tasks.length} done
            </small>
          </h2>
          <div className="board-cols">
            {GOAL_STATUSES.map((status) => {
              const here = tasks.filter((t) => t.status === status);
              return (
                <div
                  key={status}
                  className={`board-col ${dragging ? 'can-drop' : ''}`}
                  role="group"
                  aria-label={STATUS_NAMES[status]}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    const goal = tasks.find((t) => t.id === e.dataTransfer.getData('text/plain'));
                    setDragging(null);
                    if (goal && goal.status !== status) patch(goal, { status });
                  }}
                >
                  <h3>
                    {STATUS_NAMES[status]} <small>{here.length}</small>
                  </h3>
                  <ol>{here.map(card)}</ol>
                  {status === 'todo' && (
                    <form
                      className="plan-add"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void add();
                      }}
                    >
                      <Plus size={14} />
                      <input
                        value={draft}
                        onChange={(e) => setDraft(e.target.value)}
                        placeholder="Add a task"
                        aria-label="Add a task"
                      />
                    </form>
                  )}
                </div>
              );
            })}
          </div>
        </section>

        <section aria-label="Goals on other pages">
          <h2>
            Goals on other pages <small>that you can open</small>
          </h2>
          {groups.length === 0 ? (
            <p className="card-empty">
              None yet. Any page can have goals: open it and use its Goals button.
            </p>
          ) : (
            groups.map((group) => (
              <div key={group.id || 'none'} className="across">
                <h3>{group.title}</h3>
                <ul>
                  {group.goals.map((g) => {
                    const on = resource(g.resourceId!);
                    return (
                      <li key={g.id} className={g.done ? 'done' : ''}>
                        <span className={`goal-status is-${g.status}`}>
                          {STATUS_NAMES[g.status]}
                        </span>
                        <span className="across-title">{g.title}</span>
                        {on && (
                          <button
                            className="across-page"
                            title="Open beside this one"
                            onClick={() => open({ type: 'page', id: on.id }, true)}
                          >
                            <KindIcon kind={on.kind} size={12} /> {on.title}
                          </button>
                        )}
                        {g.ownerId && (
                          <small style={nameStyle(user(g.ownerId)?.color)}>
                            {user(g.ownerId)?.name}
                          </small>
                        )}
                        {g.due && <small>{g.due}</small>}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))
          )}
        </section>
      </div>
    </div>
  );
}
