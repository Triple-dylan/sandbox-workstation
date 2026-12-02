import type { Id, Snapshot } from '../../../shared/types.ts';
import { ago } from '../../app/util.tsx';

/** As the server counts it: an agent seen in the last ten minutes is connected. */
const LIVE_MS = 10 * 60_000;

export type SeatState = 'connected' | 'idle' | 'never' | 'off';

/**
 * Whether an agent that runs elsewhere (Claude Code, Codex, Hermes...) can hear you now, worked
 * out from when it last signed in, so it goes quiet on its own once it stops calling in.
 */
export function seatState(s: Snapshot, agentId: Id): { state: SeatState; seenAt: string | null } {
  const p = s.seatPresence?.[agentId];
  if (!p) return { state: 'off', seenAt: null };
  if (p.state === 'connected' && p.seenAt && Date.now() - Date.parse(p.seenAt) >= LIVE_MS)
    return { state: 'idle', seenAt: p.seenAt };
  return p;
}

/** The few words shown beside it in the list. */
export function seatSays(s: Snapshot, agentId: Id) {
  const { state, seenAt } = seatState(s, agentId);
  return state === 'connected'
    ? 'connected'
    : state === 'idle' && seenAt
      ? `last here ${ago(seenAt)}`
      : state === 'never'
        ? 'not connected yet'
        : 'not connected';
}

/** What tagging it will do, in the @ menu: answered now, or read when it next runs. */
export function seatHears(s: Snapshot, agentId: Id, owner: string | undefined) {
  const whose = owner ? `${owner}'s, runs elsewhere` : 'Runs elsewhere';
  return seatState(s, agentId).state === 'connected'
    ? `${whose} · connected now`
    : `${whose} · reads this when it next connects`;
}
