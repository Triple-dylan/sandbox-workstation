// What every view of a project's tasks shares (src/features/plan/tasks.ts): filters, the board's
// columns and the list's groups, moves shown before the server confirms them, and the calendar's weeks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addDays,
  lanes,
  matches,
  monthDays,
  today,
  withPending,
  type TaskPrefs,
} from '../src/features/plan/tasks.ts';
import type { Goal, Initiative, User } from '../shared/types.ts';

const goal = (id: string, over: Partial<Goal> = {}): Goal => ({
  id,
  spaceId: 's',
  resourceId: 'p',
  initiativeId: null,
  linkId: null,
  title: id,
  ownerId: null,
  agentId: null,
  due: null,
  status: 'todo',
  done: false,
  position: Number(id.replace(/\D/g, '')) || 0,
  sourceMessageId: null,
  createdBy: 'me',
  ...over,
});
const prefs = (over: Partial<TaskPrefs> = {}): TaskPrefs => ({
  view: 'board',
  group: 'status',
  sort: 'order',
  owner: '',
  initiative: '',
  due: 'any',
  text: '',
  ...over,
});

test('filters: mine, no owner, an initiative, late, within a week, no date, words', () => {
  const now = today();
  const late = goal('g1', { ownerId: 'me', due: addDays(now, -2), initiativeId: 'i1' });
  const soon = goal('g2', { ownerId: 'maya', due: addDays(now, 3), title: 'Book webinars' });
  const later = goal('g3', { due: addDays(now, 30) });
  const lateButDone = goal('g4', { due: addDays(now, -2), status: 'done', done: true });
  const all = [late, soon, later, lateButDone];
  const shown = (p: Partial<TaskPrefs>) =>
    all.filter((g) => matches(g, prefs(p), 'me')).map((g) => g.id);
  assert.deepEqual(shown({}), ['g1', 'g2', 'g3', 'g4']);
  assert.deepEqual(shown({ owner: 'me' }), ['g1']);
  assert.deepEqual(shown({ owner: 'maya' }), ['g2']);
  assert.deepEqual(shown({ owner: '-' }), ['g3', 'g4']);
  assert.deepEqual(shown({ initiative: 'i1' }), ['g1']);
  assert.deepEqual(shown({ initiative: '-' }), ['g2', 'g3', 'g4']);
  assert.deepEqual(shown({ due: 'late' }), ['g1'], 'done is never late');
  assert.deepEqual(shown({ due: 'week' }), ['g1', 'g2']);
  assert.deepEqual(shown({ due: 'none' }), []);
  assert.deepEqual(shown({ text: 'WEBINAR' }), ['g2']);
});

test('columns: by status, owner or initiative, each with a column for none', () => {
  const people = [
    { id: 'me', name: 'Dylan' },
    { id: 'maya', name: 'Maya' },
  ] as User[];
  const initiatives = [{ id: 'i1', title: 'Grow' }] as Initiative[];
  assert.deepEqual(
    lanes('status', people, initiatives).map((l) => l.title),
    ['To do', 'Doing', 'Done'],
  );
  const byOwner = lanes('owner', people, initiatives);
  assert.deepEqual(
    byOwner.map((l) => l.title),
    ['Dylan', 'Maya', 'No owner'],
  );
  // Someone who has left the space falls under No owner, so no task is lost from view.
  assert.equal(byOwner[2].has(goal('g1', { ownerId: 'gone' })), true);
  assert.deepEqual(byOwner[1].sets, { ownerId: 'maya' });
  const byInitiative = lanes('initiative', people, initiatives);
  assert.deepEqual(byInitiative[1].sets, { initiativeId: null });
});

test('a dropped card shows in its new place before the server confirms it', () => {
  const tasks = [goal('g1'), goal('g2'), goal('g3', { status: 'doing' })];
  const moved = withPending(tasks, { g1: { sets: { status: 'doing' }, beforeId: 'g3' } });
  assert.deepEqual(
    moved.map((g) => `${g.status}:${g.id}`),
    ['todo:g2', 'doing:g1', 'doing:g3'],
  );
  const toEnd = withPending(tasks, { g1: { sets: { status: 'done' }, beforeId: null } });
  assert.deepEqual(
    toEnd.map((g) => g.id),
    ['g2', 'g3', 'g1'],
  );
  assert.equal(toEnd[2].done, true);
});

test('a month shows the weeks that hold its days, Monday first', () => {
  const december = monthDays(2026, 11);
  assert.equal(december[0], '2026-11-30');
  assert.equal(december.length, 35);
  assert.equal(december.at(-1), '2027-01-03');
  const august = monthDays(2026, 7); // starts on a Saturday, runs into a sixth week
  assert.equal(august.length, 42);
  assert.ok(august.includes('2026-08-31'));
});
