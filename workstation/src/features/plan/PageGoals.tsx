import { Target, X } from 'lucide-react';
import { useWorkspace } from '../../app/workspace.tsx';
import type { Resource } from '../../../shared/types.ts';
import { PlanList } from './Plan.tsx';

/** How many of a page's goals are done, as the Goals button shows it: "1/3". */
export function goalCount(goals: { resourceId: string | null; done: boolean }[], pageId: string) {
  const mine = goals.filter((g) => g.resourceId === pageId);
  return mine.length ? `${mine.filter((g) => g.done).length}/${mine.length}` : '';
}

/**
 * A page's goals, along the top of the page: what this page is for, each with where it stands, the
 * initiative it serves, an owner, an agent and a date. Only people who can open the page see them.
 */
export function PageGoals({
  page,
  adding,
  close,
}: {
  page: Resource;
  /** Opened from the Goals button with none yet: start in the add box. */
  adding: boolean;
  close: () => void;
}) {
  const { s } = useWorkspace();
  const has = s.goals.some((g) => g.resourceId === page.id);
  return (
    <div className="page-goals" aria-label="Goals for this page">
      <header>
        <Target size={13} aria-hidden="true" />
        <span>Goals</span>
        <button aria-label="Hide goals" title="Hide goals" onClick={close}>
          <X size={13} />
        </button>
      </header>
      <PlanList spaceId={page.spaceId} resourceId={page.id} autoFocus={adding && !has} />
    </div>
  );
}
