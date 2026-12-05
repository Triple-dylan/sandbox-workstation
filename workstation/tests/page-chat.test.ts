import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chatChoice,
  chatShown,
  inChat,
  names,
  rememberChatShown,
  unreadCount,
  workingOnPage,
} from '../src/pages/pageChat.ts';
import { askedBy } from '../src/app/scope.ts';
import type { Activity, Job, Message, Snapshot } from '../shared/types.ts';

// A page's chat: shown or hidden as each person last chose, per kind of page; what counts as
// said in it; and agents' work shown once.
const storage = () => {
  const saved = new Map<string, string>();
  return {
    getItem: (k: string) => saved.get(k) ?? null,
    setItem: (k: string, v: string) => void saved.set(k, v),
  };
};

test("a person's own choice to show or hide the chat is theirs, per kind of page, and wins", () => {
  const box = storage();
  assert.equal(chatShown('dylan', 'browser', 0, box), true, 'a Browser page starts with it');
  assert.equal(chatShown('dylan', 'sheet', 0, box), false, 'an empty chat takes no room');
  assert.equal(chatShown('dylan', 'sheet', 2, box), true, 'until something is said there');
  rememberChatShown('dylan', 'browser', false, box);
  assert.equal(chatShown('dylan', 'browser', 5, box), false);
  assert.equal(chatChoice('dylan', 'canvas', box), null, 'another kind keeps its own choice');
  assert.equal(chatShown('maya', 'browser', 0, box), true, 'another person on the same computer');
  rememberChatShown('dylan', 'sheet', true, box);
  assert.equal(chatShown('dylan', 'sheet', 0, box), true);
  assert.equal(chatShown('dylan', 'browser', 0, undefined), true, 'no storage: the default');
  const broken = { getItem: () => '{not json', setItem: () => undefined };
  assert.equal(chatChoice('dylan', 'browser', broken), null);
});

const msg = (id: string, authorId: string, createdAt: string, extra: Partial<Message> = {}) =>
  ({
    id,
    conversationId: 'talk',
    authorId,
    text: id,
    createdAt,
    anchor: null,
    replyTo: null,
    addressedTo: null,
    ...extra,
  }) as Message;

test('the chat counts what others said since you read it, leaving out comments on a quote', () => {
  const s = {
    me: { id: 'dylan' },
    lastRead: { talk: '2026-12-05T10:00:00Z' },
    messages: [
      msg('old', 'maya', '2026-12-05T09:00:00Z'),
      msg('mine', 'dylan', '2026-12-05T10:05:00Z'),
      msg('new', 'maya', '2026-12-05T10:06:00Z'),
      msg('quote', 'jon', '2026-12-05T10:07:00Z', {
        anchor: { resourceId: 'page', quote: 'x' },
      } as Partial<Message>),
      msg('on-quote', 'maya', '2026-12-05T10:08:00Z', { replyTo: 'quote' }),
      msg('elsewhere', 'maya', '2026-12-05T10:09:00Z', { conversationId: 'general' }),
    ],
  } as unknown as Snapshot;
  assert.equal(unreadCount(s, 'talk'), 1);
  assert.equal(unreadCount(s, undefined), 0);
  assert.deepEqual(
    s.messages.filter(inChat(s, 'talk')).map((m) => m.id),
    ['old', 'mine', 'new'],
  );
});

test('agents at work on the page are named once; one answering in the chat is left to the chat', () => {
  const work = (agentId: string, conversationId: string | null): Activity => ({
    agentId,
    spaceId: 'launch',
    resourceId: 'browser',
    conversationId,
    status: 'working',
    since: '2026-12-05T10:00:00Z',
  });
  const s = {
    me: { id: 'dylan' },
    users: [
      { id: 'dylan', kind: 'human' },
      { id: 'scout', kind: 'agent', name: 'Scout', role: 'space' },
      { id: 'editor', kind: 'agent', name: 'Editor', role: 'space' },
    ],
    conversations: [],
    activity: [work('scout', 'talk'), work('editor', null), work('editor', 'general')],
    jobs: [],
  } as unknown as Snapshot;
  assert.deepEqual(
    workingOnPage(s, 'browser', 'talk').map((a) => a.id),
    ['editor'],
  );
  assert.deepEqual(workingOnPage(s, 'other-page', 'talk'), []);
  assert.equal(names(['Scout']), 'Scout');
  assert.equal(names(['Scout', 'Editor', 'Keeper']), 'Scout, Editor and Keeper');
});

test("an agent's working sign belongs to the message it answers, not every earlier one", () => {
  const job = {
    id: 'j',
    agentId: 'scout',
    conversationId: 'talk',
    status: 'running',
    createdAt: '2026-12-05T10:10:00Z',
  } as Job;
  const messages = [
    msg('a', 'maya', '2026-12-05T10:00:00Z'),
    msg('b', 'jon', '2026-12-05T10:01:00Z'),
    msg('ask', 'dylan', '2026-12-05T10:09:59Z', { addressedTo: 'scout' }),
    msg('later', 'maya', '2026-12-05T10:11:00Z'),
  ];
  assert.equal(askedBy(messages, job)?.id, 'ask');
  // Asked in a thread: the reply that asked.
  const inThread = [
    ...messages.slice(0, 2),
    msg('r', 'dylan', '2026-12-05T10:09:00Z', { replyTo: 'a' }),
  ];
  assert.equal(askedBy(inThread, job)?.replyTo, 'a');
  // A message to another agent is not what this one answers.
  const toOther = [
    messages[0],
    msg('x', 'dylan', '2026-12-05T10:09:00Z', { addressedTo: 'editor' }),
  ];
  assert.equal(askedBy(toOther, job)?.id, 'a');
});
