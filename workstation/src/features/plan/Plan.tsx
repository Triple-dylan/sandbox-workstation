import { Choice } from '../../app/Choice.tsx';
import { nameStyle } from '../agents/Character.tsx';
import { useState } from 'react';
import { ArrowDown, ArrowUp, MessageSquareText, Plus, Trash2 } from 'lucide-react';
import { api } from '../../data/client.ts';
import { useWorkspace } from '../../app/workspace.tsx';
import type { Goal, GoalStatus, Id } from '../../../shared/types.ts';

export const STATUS_NAMES: Record<GoalStatus, string> = {
  todo: 'To do',
  doing: 'Doing',
  done: 'Done',
};

/**
 * The space's steps in order, or with `resourceId` the goals of one page. The board's plan and the
 * Goals card are two views of the same records, so a change in one shows in the other.
 */
export function PlanList({
  spaceId,
  resourceId = null,
  compact = false,
  autoFocus = false,
}: {
  spaceId: Id;
  resourceId?: Id | null;
  compact?: boolean;
  autoFocus?: boolean;
}) {
  const { s, run, user, open } = useWorkspace();
  const [draft, setDraft] = useState('');
  const goals = s.goals.filter(
    (g) => g.spaceId === spaceId && (g.resourceId ?? null) === resourceId,
  );
  const initiatives = s.initiatives.filter((i) => i.spaceId === spaceId);
  const noun = resourceId ? 'goal' : 'step';
  const members = s.members.filter((m) => m.spaceId === spaceId).map((m) => user(m.userId)!);
  const people = members.filter((u) => u?.kind === 'human');
  const agents = members.filter((u) => u?.kind === 'agent' && !u.retired);
  const move = (goal: Goal, direction: 'up' | 'down') =>
    void run(() => api(`/goals/${goal.id}/move`, { body: { direction } }));
  const patch = (goal: Goal, body: Record<string, unknown>) =>
    void run(() => api(`/goals/${goal.id}`, { method: 'PATCH', body }));
  const add = async () => {
    const title = draft.trim();
    if (!title) return;
    setDraft('');
    await run(() => api('/goals', { body: { spaceId, title, resourceId } }));
  };
  const shown = compact ? goals.filter((g) => !g.done).slice(0, 4) : goals;
  return (
    <div className={`plan ${compact ? 'compact' : ''}`}>
      {goals.length === 0 && (
        <p className="card-empty">
          No {noun}s yet.{compact ? '' : ' Add the first one below.'}
        </p>
      )}
      <ol>
        {shown.map((g, index) => {
          const source = g.sourceMessageId && s.messages.find((m) => m.id === g.sourceMessageId);
          return (
            <li key={g.id} className={g.done ? 'done' : ''}>
              <button
                className="plan-check"
                role="checkbox"
                aria-checked={g.done}
                aria-label={`${g.done ? 'Reopen' : 'Complete'} ${g.title}`}
                onClick={() => patch(g, { done: !g.done })}
              />
              {compact ? (
                <span className="plan-title">{g.title}</span>
              ) : (
                <input
                  className="plan-title"
                  defaultValue={g.title}
                  key={g.title}
                  aria-label={resourceId ? 'Goal' : 'Step'}
                  onBlur={(e) =>
                    e.target.value.trim() !== g.title && patch(g, { title: e.target.value })
                  }
                  onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                />
              )}
              {!compact && (
                <span className="plan-meta">
                  {source && (
                    <button
                      title="Open the message this came from"
                      aria-label="Open the message this came from"
                      onClick={() => open({ type: 'chat', id: source.conversationId }, true)}
                    >
                      <MessageSquareText size={12} />
                    </button>
                  )}
                  {resourceId && (
                    <Choice
                      label="Where it stands"
                      value={g.status}
                      options={(Object.keys(STATUS_NAMES) as GoalStatus[]).map(
                        (k) => [k, STATUS_NAMES[k]] as const,
                      )}
                      onChange={(v) => patch(g, { status: v })}
                    />
                  )}
                  {(initiatives.length > 0 || g.initiativeId) && (
                    <Choice
                      label="Initiative it serves"
                      value={g.initiativeId ?? ''}
                      options={[
                        ['', 'Initiative'],
                        ...initiatives.map((i) => [i.id, i.title] as const),
                      ]}
                      onChange={(v) => patch(g, { initiativeId: v || null })}
                    />
                  )}
                  <Choice
                    label="Owner"
                    value={g.ownerId ?? ''}
                    style={nameStyle(user(g.ownerId)?.color)}
                    options={[['', 'Owner'], ...people.map((p) => [p.id, p.name] as const)]}
                    onChange={(v) => patch(g, { ownerId: v || null })}
                  />
                  <Choice
                    label="Agent"
                    value={g.agentId ?? ''}
                    options={[['', 'Agent'], ...agents.map((a) => [a.id, a.name] as const)]}
                    onChange={(v) => patch(g, { agentId: v || null })}
                  />
                  <input
                    type="date"
                    aria-label="Date"
                    value={g.due ?? ''}
                    onChange={(e) => patch(g, { due: e.target.value || null })}
                  />
                  <button
                    className="plan-move"
                    aria-label={`Move ${g.title} earlier`}
                    title="Earlier"
                    disabled={index === 0}
                    onClick={() => move(g, 'up')}
                  >
                    <ArrowUp size={12} />
                  </button>
                  <button
                    aria-label={`Move ${g.title} later`}
                    title="Later"
                    disabled={index === shown.length - 1}
                    onClick={() => move(g, 'down')}
                  >
                    <ArrowDown size={12} />
                  </button>
                  <button
                    aria-label={`Remove ${g.title}`}
                    title="Remove"
                    onClick={() => void run(() => api(`/goals/${g.id}`, { method: 'DELETE' }))}
                  >
                    <Trash2 size={12} />
                  </button>
                </span>
              )}
            </li>
          );
        })}
      </ol>
      {!compact && (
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
            placeholder={resourceId ? 'Add a goal for this page' : 'Add a next step'}
            aria-label={resourceId ? 'Add a goal for this page' : 'Add a next step'}
            autoFocus={autoFocus}
          />
        </form>
      )}
    </div>
  );
}
