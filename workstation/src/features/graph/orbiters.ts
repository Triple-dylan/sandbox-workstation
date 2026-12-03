import type { Activity, Id, Job } from '../../../shared/types.ts';

/** An agent at work, circling the node it is working on. */
export type Orbiter = {
  agentId: Id;
  /** What it was asked, when this person may read it (their own conversation or a page job). */
  request: string | null;
  /** The page it is on, when this person can open it. */
  resourceId: Id | null;
};

/**
 * Which agents circle which graph node. Built only from what the snapshot already lets this person
 * see: `activity` hides pages and conversations they cannot open, and `jobs` holds only jobs from
 * conversations they are in, so the request text never leaks. An agent on a page orbits that page;
 * one with no page (a chat) orbits the space it is in, or the centre. One orb per agent per node.
 */
export function orbitersOf(
  activity: Activity[],
  jobs: Job[],
  has: (nodeId: Id) => boolean,
  rootId: Id,
  /** Only this space's agents; null in the everything view, where a space is its own node. */
  spaceId: Id | null,
): Map<Id, Orbiter[]> {
  const out = new Map<Id, Orbiter[]>();
  for (const a of activity) {
    if (a.status !== 'working' || (spaceId && a.spaceId !== spaceId)) continue;
    const at =
      a.resourceId && has(a.resourceId)
        ? a.resourceId
        : !spaceId && has(a.spaceId)
          ? a.spaceId
          : rootId;
    const here = out.get(at) ?? [];
    if (here.some((o) => o.agentId === a.agentId)) continue;
    const job = jobs.find(
      (j) =>
        j.agentId === a.agentId &&
        j.status === 'running' &&
        j.spaceId === a.spaceId &&
        (j.targetResourceId ?? null) === a.resourceId,
    );
    here.push({
      agentId: a.agentId,
      request: job?.request.trim() || null,
      resourceId: a.resourceId,
    });
    out.set(at, here);
  }
  return out;
}

/** Most agents drawn circling one node; past this, the last place on the ring says how many more. */
export const ORBIT_MAX = 6;
/** Room between neighbouring agents on a ring, in pixels. */
const ORBIT_SPACING = 6;

/** Where the agents around one node sit, sized to the map so they never swamp it. */
export type OrbitLayout = {
  /** Size of an agent's mark, and of the round plate it sits on. */
  mark: number;
  plate: number;
  /** Radius of the track the agents travel, from the node's centre. */
  ring: number;
  /** How many agents are drawn, and how many more the count stands for (0 when none). */
  shown: number;
  more: number;
  /** Places on the ring: the agents drawn, plus one for the count when there is one. */
  slots: number;
  /** Space between the node's disc and its label, so the label sits clear of the track. */
  labelGap: number;
};

/**
 * Lays out the agents around one node. Marks shrink with the map (full size at scale 1), the track
 * sits just outside the disc and widens until the agents fit without touching, and a crowd past
 * `ORBIT_MAX` folds into a count. The node's label moves below the track, so no agent crosses it.
 */
export function orbitLayout(count: number, discRadius: number, scale: number): OrbitLayout {
  const mark = Math.round(18 + 10 * Math.min(1, Math.max(0, scale)));
  const plate = mark + 8;
  const shown = count > ORBIT_MAX ? ORBIT_MAX - 1 : count;
  const more = count - shown;
  const slots = shown + (more > 0 ? 1 : 0);
  const fit = slots > 1 ? (slots * (plate + ORBIT_SPACING)) / (2 * Math.PI) : 0;
  const ring = Math.ceil(Math.max(discRadius + plate / 2 + 4, fit));
  return {
    mark,
    plate,
    ring,
    shown,
    more,
    slots,
    labelGap: Math.ceil(ring + plate / 2 - discRadius + 4),
  };
}
