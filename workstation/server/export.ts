import { InputError, type Store } from './store.ts';
import { list, oneOf } from './sql/index.ts';
import type { Id } from '../shared/types.ts';
import { filePointer } from '../shared/files.ts';

/**
 * A person downloads their data: what is theirs, as far as they can still read it. Their profile
 * and sign-in email, the spaces they are in, the pages they own, every message they wrote, their
 * private chats with their agents (both sides), their agents, the routines they set and the steps
 * they own or added, and the names of the accounts they linked. Never a token or another person's
 * private page. Everything comes through the same access checks as the app itself.
 */
export async function exportMyData(store: Store, userId: Id) {
  const me = await store.user(userId);
  if (!me || me.kind !== 'human') throw new InputError('Unknown person.');
  const sql = store.sql;
  const view = await store.snapshot(userId, [], { id: 'export', label: 'export' });
  const spaceIds = list(
    sql.dialect,
    view.spaces.map((s) => s.id),
  );
  const each = oneOf(sql.dialect);
  const name = new Map(view.users.map((u) => [u.id, u.name]));
  const spaceName = new Map(view.spaces.map((s) => [s.id, s.name]));

  // Agents that answer to them: their own, and any others they made.
  const agents = (
    (await sql.all(
      `select id, name, purpose, instructions, character, created_at from users
         where kind = 'agent' and owner_id = ? and retired = 0 order by created_at`,
      userId,
    )) as Record<string, string | null>[]
  ).map((a) => ({
    id: a.id,
    name: a.name,
    purpose: a.purpose ?? '',
    instructions: a.instructions ?? '',
    character: a.character ?? '',
    createdAt: a.created_at,
  }));

  // Only conversations the app would show them; in their private chats with an agent, both sides.
  const privateChats = new Set(
    view.conversations
      .filter((c) => c.kind === 'agent-private' && c.participantIds.includes(userId))
      .map((c) => c.id),
  );
  const readable = list(
    sql.dialect,
    view.conversations.map((c) => c.id),
  );
  const messages = (
    (await sql.all(
      `select id, conversation_id, author_id, text, reply_to, created_at from messages
         where conversation_id in ${each} and (author_id = ? or conversation_id in ${each})
         order by created_at, rowid`,
      readable,
      userId,
      list(sql.dialect, [...privateChats]),
    )) as Record<string, string | null>[]
  ).map((m) => ({
    id: m.id,
    conversationId: m.conversation_id,
    author: m.author_id === userId ? me.name : (name.get(m.author_id!) ?? 'Someone'),
    text: m.text,
    replyTo: m.reply_to,
    createdAt: m.created_at,
  }));
  const used = new Set(messages.map((m) => m.conversationId));
  const conversations = view.conversations
    .filter((c) => used.has(c.id))
    .map((c) => ({
      id: c.id,
      kind: c.kind,
      title: c.title,
      space: c.spaceId ? (spaceName.get(c.spaceId) ?? null) : null,
    }));

  // A stored picture goes in the download itself, as a data: URL, not as a link into this server.
  const inline = async (body: string) => {
    const pointer = filePointer(body);
    const file = pointer && (await store.readFile(userId, `${pointer.id}.${pointer.ext}`));
    return file ? `data:${file.type};base64,${Buffer.from(file.bytes).toString('base64')}` : body;
  };
  const pages = await Promise.all(
    view.resources
      .filter((r) => r.ownerId === userId)
      .map(async (r) => ({
        id: r.id,
        space: spaceName.get(r.spaceId) ?? null,
        kind: r.kind,
        title: r.title,
        body: await inline(r.body),
        visibility: r.visibility,
        parentId: r.parentId ?? null,
        updatedAt: r.updatedAt,
      })),
  );

  const routines = (
    (await sql.all(
      `select id, agent_id, space_id, instruction, cadence, weekday, time, tz_offset, created_at
         from routines where created_by = ? and space_id in ${each} order by created_at`,
      userId,
      spaceIds,
    )) as Record<string, string | number | null>[]
  ).map((r) => ({
    id: r.id,
    agent: name.get(String(r.agent_id)) ?? 'An agent',
    space: spaceName.get(String(r.space_id)) ?? null,
    instruction: r.instruction,
    cadence: r.cadence,
    weekday: r.weekday,
    time: r.time,
    tzOffset: r.tz_offset,
    createdAt: r.created_at,
  }));

  const goals = (
    (await sql.all(
      `select id, space_id, title, due, done, owner_id, created_by, created_at from goals
         where (owner_id = ? or created_by = ?) and space_id in ${each} order by created_at`,
      userId,
      userId,
      spaceIds,
    )) as Record<string, string | number | null>[]
  ).map((g) => ({
    id: g.id,
    space: spaceName.get(String(g.space_id)) ?? null,
    title: g.title,
    due: g.due,
    done: !!g.done,
    yours: g.owner_id === userId,
    createdAt: g.created_at,
  }));

  const connections = (
    (await sql.all(
      'select provider, account from connections where user_id = ? order by provider',
      userId,
    )) as { provider: string; account: string }[]
  ).map((c) => ({ provider: c.provider, account: c.account }));
  const emails = (
    (await sql.all(
      'select email from identities where user_id = ? and email is not null',
      userId,
    )) as { email: string }[]
  ).map((r) => r.email);

  return {
    exportedAt: new Date().toISOString(),
    profile: {
      id: me.id,
      name: me.name,
      color: me.color,
      emails,
      createdAt: String(
        (await sql.get('select created_at from users where id = ?', userId))!.created_at,
      ),
    },
    spaces: view.spaces.map((s) => ({
      id: s.id,
      kind: s.kind,
      name: s.name,
      yours: s.ownerId === userId,
    })),
    pages,
    conversations,
    messages,
    agents,
    routines,
    goals,
    connections,
  };
}
