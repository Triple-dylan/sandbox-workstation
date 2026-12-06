import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Choice } from '../../app/Choice.tsx';
import { useWorkspace } from '../../app/workspace.tsx';
import { api } from '../../data/client.ts';
import { nameStyle } from '../agents/Character.tsx';
import type { Id, Initiative, InitiativeStatus } from '../../../shared/types.ts';

export const INITIATIVE_NAMES: Record<InitiativeStatus, string> = {
  active: 'Active',
  paused: 'Paused',
  done: 'Done',
};

/**
 * The space's initiatives: what everyone in it is working toward. The same list shows on every
 * project page in the space, and every agent working in the space reads it.
 */
export function InitiativeList({ spaceId }: { spaceId: Id }) {
  const { s, run, user } = useWorkspace();
  const [draft, setDraft] = useState('');
  const initiatives = s.initiatives.filter((i) => i.spaceId === spaceId);
  const people = s.members
    .filter((m) => m.spaceId === spaceId)
    .map((m) => user(m.userId))
    .filter((u) => u?.kind === 'human');
  const patch = (i: Initiative, body: Record<string, unknown>) =>
    void run(() => api(`/initiatives/${i.id}`, { method: 'PATCH', body }));
  const move = (i: Initiative, direction: 'up' | 'down') =>
    void run(() => api(`/initiatives/${i.id}/move`, { body: { direction } }));
  const add = async () => {
    const title = draft.trim();
    if (!title) return;
    setDraft('');
    await run(() => api('/initiatives', { body: { spaceId, title } }));
  };
  return (
    <div className="initiatives">
      {initiatives.length === 0 && (
        <p className="card-empty">
          No initiatives yet. Name what the whole space is working toward, and goals on any page can
          say which one they serve.
        </p>
      )}
      <ol>
        {initiatives.map((i, index) => {
          const served = s.goals.filter((g) => g.initiativeId === i.id);
          return (
            <li key={i.id} className={`initiative is-${i.status}`}>
              <div className="initiative-line">
                <Choice
                  label="Initiative status"
                  value={i.status}
                  options={(Object.keys(INITIATIVE_NAMES) as InitiativeStatus[]).map(
                    (k) => [k, INITIATIVE_NAMES[k]] as const,
                  )}
                  onChange={(v) => patch(i, { status: v })}
                />
                <input
                  className="initiative-title"
                  defaultValue={i.title}
                  key={i.title}
                  aria-label="Initiative"
                  onBlur={(e) =>
                    e.target.value.trim() !== i.title && patch(i, { title: e.target.value })
                  }
                  onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                />
                {served.length > 0 && (
                  <small className="initiative-count" title="Goals that serve it, done of all">
                    <span
                      className="task-progress"
                      role="progressbar"
                      aria-label={`${i.title}: goals done`}
                      aria-valuenow={Math.round(
                        (served.filter((g) => g.done).length / served.length) * 100,
                      )}
                    >
                      <span
                        style={{
                          width: `${(served.filter((g) => g.done).length / served.length) * 100}%`,
                        }}
                      />
                    </span>
                    {served.filter((g) => g.done).length}/{served.length} goals
                  </small>
                )}
              </div>
              <input
                className="initiative-detail"
                defaultValue={i.detail}
                key={i.detail}
                placeholder="What done looks like"
                aria-label={`What done looks like for ${i.title}`}
                onBlur={(e) =>
                  e.target.value.trim() !== i.detail && patch(i, { detail: e.target.value })
                }
                onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
              />
              <span className="plan-meta">
                <Choice
                  label="Initiative owner"
                  value={i.ownerId ?? ''}
                  style={nameStyle(user(i.ownerId)?.color)}
                  options={[['', 'Owner'], ...people.map((p) => [p!.id, p!.name] as const)]}
                  onChange={(v) => patch(i, { ownerId: v || null })}
                />
                <input
                  type="date"
                  aria-label={`Date for ${i.title}`}
                  value={i.due ?? ''}
                  onChange={(e) => patch(i, { due: e.target.value || null })}
                />
                <button
                  className="plan-move"
                  aria-label={`Move ${i.title} earlier`}
                  title="Earlier"
                  disabled={index === 0}
                  onClick={() => move(i, 'up')}
                >
                  <ArrowUp size={12} />
                </button>
                <button
                  aria-label={`Move ${i.title} later`}
                  title="Later"
                  disabled={index === initiatives.length - 1}
                  onClick={() => move(i, 'down')}
                >
                  <ArrowDown size={12} />
                </button>
                <button
                  aria-label={`Remove ${i.title}`}
                  title="Remove. Goals that serve it stay."
                  onClick={() => void run(() => api(`/initiatives/${i.id}`, { method: 'DELETE' }))}
                >
                  <Trash2 size={12} />
                </button>
              </span>
            </li>
          );
        })}
      </ol>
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
          placeholder="Add an initiative for the whole space"
          aria-label="Add an initiative for the whole space"
        />
      </form>
    </div>
  );
}
