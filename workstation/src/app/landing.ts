import type { Id, Snapshot, Space } from '../../shared/types.ts';

/**
 * The space to show: the one this browser had open, if this person still has it; else the one they
 * were last in on any browser (so a new computer, or a cleared browser, lands where they left off);
 * else their first shared workspace; else their own private space.
 */
export function landingSpace(s: Snapshot, remembered: Id | null): Space {
  const last = s.spaces
    .filter((x) => x.visitedAt)
    .sort((a, b) => (a.visitedAt! < b.visitedAt! ? 1 : a.visitedAt! > b.visitedAt! ? -1 : 0))[0];
  return (
    s.spaces.find((x) => x.id === remembered) ??
    last ??
    s.spaces.find((x) => x.kind === 'project') ??
    s.spaces[0]
  );
}
