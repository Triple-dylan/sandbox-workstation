import { test } from 'node:test';
import assert from 'node:assert/strict';
import { atWork, jobsOutsideRail, workOutsideRail } from '../src/app/scope.ts';
import type { Activity, Job, Snapshot } from '../shared/types.ts';

// A request made in your rail shows working once, in the rail. Pages, the list and the graph
// show other work, so a teammate's request is still visible to you.
const me = { id: 'dylan', kind: 'human' };
const mine = { id: 'dylans-agent', kind: 'agent', role: 'personal', ownerId: 'dylan' };
const team = { id: 'space-agent', kind: 'agent', role: 'space', ownerId: null };
const work = (agentId: string, conversationId: string | null): Activity => ({
  agentId,
  spaceId: 'launch',
  resourceId: 'brief',
  conversationId,
  status: 'working',
  since: '2026-12-03T00:00:00Z',
});
const job = (agentId: string, conversationId: string | null, kind: Job['kind']) =>
  ({ id: `${agentId}-${kind}`, agentId, conversationId, kind, status: 'running' }) as Job;
const snapshot = (activity: Activity[], jobs: Job[]) =>
  ({
    me,
    users: [me, mine, team],
    conversations: [
      { id: 'rail', kind: 'agent-private', participantIds: ['dylan', 'dylans-agent'] },
      { id: 'general', kind: 'channel', participantIds: ['dylan', 'maya'] },
    ],
    activity,
    jobs,
  }) as unknown as Snapshot;

test('work asked for in your rail, handed on or not, is left off the page, list and graph', () => {
  const s = snapshot(
    [work('dylans-agent', 'rail'), work('space-agent', 'rail')],
    [
      job('dylans-agent', 'rail', 'ask'),
      job('space-agent', 'rail', 'instruction'),
      job('dylans-agent', null, 'maintenance'),
    ],
  );
  assert.deepEqual(workOutsideRail(s), []);
  assert.deepEqual(jobsOutsideRail(s), []);
  assert.deepEqual(atWork(s, { resourceId: 'brief' }), []);
});

test('work someone else asked for still shows on the page', () => {
  const s = snapshot(
    [work('space-agent', 'general')],
    [job('space-agent', 'general', 'instruction'), job('space-agent', null, 'maintenance')],
  );
  assert.deepEqual(
    atWork(s, { resourceId: 'brief' }).map((u) => u.id),
    ['space-agent'],
  );
  assert.equal(jobsOutsideRail(s).length, 2);
});
