import { list, oneOf, type Sql, type Value } from './sql/index.ts';
import type { Id } from '../shared/types.ts';

/**
 * Deleting a workspace closes it at once (`Store.deleteProject`), but its rows stay so a mistake
 * can still be looked into. After a grace period the purge removes them for good: every page,
 * chat, message, job and agent that belonged to it, and everything hanging off those.
 */

/** Days a deleted workspace's rows are kept before they are purged. */
export const PURGE_AFTER_DAYS = 30;
/** How often the server looks for workspaces past their grace period. */
export const PURGE_EVERY_MS = 6 * 60 * 60 * 1000;

/** The grace period from the environment: `PURGE_AFTER_DAYS`, a whole number of days, 0 or more. */
export function purgeAfterDays(env: NodeJS.ProcessEnv) {
  const raw = env.PURGE_AFTER_DAYS?.trim();
  if (!raw) return PURGE_AFTER_DAYS;
  const days = Number(raw);
  return Number.isInteger(days) && days >= 0 ? days : PURGE_AFTER_DAYS;
}

/** Purges every deleted workspace whose grace period is over. Returns the ids it purged. */
export async function purgeDeletedWorkspaces(
  sql: Sql,
  options: { afterDays?: number; now?: Date } = {},
): Promise<Id[]> {
  const afterDays = options.afterDays ?? PURGE_AFTER_DAYS;
  const cutoff = new Date((options.now ?? new Date()).getTime() - afterDays * 86_400_000);
  const due = (await sql.all(
    `select id from spaces where kind = 'project' and deleted_at is not null and deleted_at <= ?`,
    cutoff.toISOString(),
  )) as { id: Id }[];
  for (const { id } of due) await sql.transaction((tx) => wipeSpace(tx, id));
  return due.map((r) => r.id);
}

/**
 * Purges every deleted page (and arrow, card or other thing on a page) whose grace period is over,
 * in workspaces that are still open. A page counts as deleted from its last change, which is when
 * it was deleted. One with anything inside it that is live, or deleted more recently, waits until
 * that is due too, so nothing (even something restored later) points at a page that no longer
 * exists. Returns the ids it purged.
 */
export async function purgeDeletedPages(
  sql: Sql,
  options: { afterDays?: number; now?: Date } = {},
): Promise<Id[]> {
  const afterDays = options.afterDays ?? PURGE_AFTER_DAYS;
  const cutoff = new Date((options.now ?? new Date()).getTime() - afterDays * 86_400_000);
  const due = (
    await sql.all(
      `select r.id from resources r join spaces s on s.id = r.space_id
       where r.deleted = 1 and r.updated_at <= ? and s.deleted_at is null
         and not exists (select 1 from resources c where c.parent_id = r.id
                         and (c.deleted = 0 or c.updated_at > ?))`,
      cutoff.toISOString(),
      cutoff.toISOString(),
    )
  ).map((r) => r.id as Id);
  if (due.length) await sql.transaction((tx) => wipeResources(tx, due));
  return due;
}

/** Removes these resources and everything hanging off them: history, chats about them, pins. */
async function wipeResources(tx: Sql, resourceIds: Id[]) {
  const each = oneOf(tx.dialect);
  const resources = list(tx.dialect, resourceIds);
  await lockResources(tx, resources);
  const discussions = list(
    tx.dialect,
    (await tx.all(`select id from conversations where resource_id in ${each}`, resources)).map(
      (r) => r.id as Id,
    ),
  );
  const steps: [string, ...Value[]][] = [
    [
      `delete from reactions where message_id in (select id from messages where conversation_id in ${each})`,
      discussions,
    ],
    [`delete from messages where conversation_id in ${each}`, discussions],
    [`delete from participants where conversation_id in ${each}`, discussions],
    [`delete from reads where conversation_id in ${each}`, discussions],
    [
      `delete from channel_pins where conversation_id in ${each} or resource_id in ${each}`,
      discussions,
      resources,
    ],
    [`delete from conversations where id in ${each}`, discussions],
    [`delete from revisions where resource_id in ${each}`, resources],
    [`delete from placements where resource_id in ${each}`, resources],
    [`delete from grants where resource_id in ${each}`, resources],
    [`delete from passage_vectors where resource_id in ${each}`, resources],
    [`delete from doc_states where resource_id in ${each}`, resources],
    [`delete from github_items where resource_id in ${each}`, resources],
    [`delete from watches where resource_id in ${each}`, resources],
    [`delete from goals where resource_id in ${each}`, resources],
    [`delete from resources where id in ${each}`, resources],
  ];
  for (const [query, ...args] of steps) await tx.run(query, ...args);
}

/**
 * Clears out invite links and sign-in links that can never be used again: expired ones, replaced
 * invites, and used sign-in links and email confirmations. Nothing reads them once they are dead, and someone opening one
 * is told it has expired whether or not its row is still there. Returns how many it removed.
 */
export async function clearDeadLinks(sql: Sql, now = new Date()) {
  const at = now.toISOString();
  const invites = await sql.run('delete from invites where revoked = 1 or expires_at <= ?', at);
  const signIns = await sql.run('delete from signin_links where used = 1 or expires_at <= ?', at);
  const emails = await sql.run(
    'delete from email_confirmations where used = 1 or expires_at <= ?',
    at,
  );
  return { invites: invites.changes, signIns: signIns.changes, emails: emails.changes };
}

/**
 * Locks the pages about to be removed, before anything hanging off them. Saving a page locks its
 * row and then its revision; a removal that took the revisions first could deadlock with a save
 * (or an agent's upkeep) under way. Taken in id order, so two removals never cross either.
 * SQLite has one writer at a time, so there it is a no-op.
 */
export async function lockResources(tx: Sql, resources: Value) {
  if (tx.dialect !== 'postgres') return;
  const each = oneOf(tx.dialect);
  await tx.all(`select id from resources where id in ${each} order by id for update`, resources);
}

/**
 * Removes a space and everything in it. Also removes the agents that belonged to it and any
 * one-to-one chats people had with them. Run it inside a transaction, so it is all or nothing.
 */
export async function wipeSpace(tx: Sql, spaceId: Id) {
  const ids = async (query: string, ...args: Value[]) =>
    (await tx.all(query, ...args)).map((r) => r.id as Id);
  const each = oneOf(tx.dialect);
  const agentIds = await ids(
    `select id from users where kind = 'agent' and role = 'project' and space_id = ?`,
    spaceId,
  );
  const agents = list(tx.dialect, agentIds);
  const conversationIds = [
    ...(await ids('select id from conversations where space_id = ?', spaceId)),
    ...(await ids(
      `select distinct c.id from conversations c join participants p on p.conversation_id = c.id
       where c.kind = 'dm' and p.user_id in ${each}`,
      agents,
    )),
  ];
  const conversations = list(tx.dialect, conversationIds);
  const resources = list(
    tx.dialect,
    await ids('select id from resources where space_id = ?', spaceId),
  );
  await lockResources(tx, resources);
  const messages = list(
    tx.dialect,
    await ids(`select id from messages where conversation_id in ${each}`, conversations),
  );
  const skills = list(tx.dialect, await ids('select id from skills where space_id = ?', spaceId));
  const steps: [string, ...Value[]][] = [
    [`delete from reactions where message_id in ${each}`, messages],
    [`delete from messages where conversation_id in ${each}`, conversations],
    [`delete from participants where conversation_id in ${each}`, conversations],
    [`delete from reads where conversation_id in ${each}`, conversations],
    [
      `delete from channel_pins where conversation_id in ${each} or resource_id in ${each}`,
      conversations,
      resources,
    ],
    [`delete from conversations where id in ${each}`, conversations],
    [`delete from revisions where resource_id in ${each}`, resources],
    [`delete from placements where resource_id in ${each}`, resources],
    [`delete from grants where resource_id in ${each}`, resources],
    [`delete from passage_vectors where resource_id in ${each}`, resources],
    [`delete from doc_states where resource_id in ${each}`, resources],
    [`delete from github_items where resource_id in ${each}`, resources],
    [`delete from watches where resource_id in ${each} or agent_id in ${each}`, resources, agents],
    ['delete from resources where space_id = ?', spaceId],
    [`delete from agent_skills where skill_id in ${each} or agent_id in ${each}`, skills, agents],
    ['delete from skills where space_id = ?', spaceId],
    ['delete from approvals where space_id = ?', spaceId],
    ['delete from jobs where space_id = ?', spaceId],
    ['delete from assignments where space_id = ?', spaceId],
    ['delete from routines where space_id = ?', spaceId],
    ['delete from agent_requests where space_id = ?', spaceId],
    ['delete from goals where space_id = ?', spaceId],
    ['delete from initiatives where space_id = ?', spaceId],
    ['delete from browser_states where space_id = ?', spaceId],
    ['delete from github_installs where space_id = ?', spaceId],
    ['delete from mcp_servers where space_id = ?', spaceId],
    [`delete from agent_usage where scope = 'space' and key = ?`, spaceId],
    ['delete from invites where space_id = ?', spaceId],
    [`delete from members where space_id = ? or user_id in ${each}`, spaceId, agents],
    [`delete from users where id in ${each}`, agents],
    ['delete from spaces where id = ?', spaceId],
  ];
  for (const [query, ...args] of steps) await tx.run(query, ...args);
}
