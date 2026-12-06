import { AccessError, InputError, type Store } from './store.ts';
import type { Id } from '../shared/types.ts';

/**
 * The person who started a workspace hands it to someone else in it. The new owner can then rename
 * it, remove people and delete it; the old owner stays in it as an ordinary member and can leave.
 * Typing the workspace's name confirms it, since only the new owner can hand it back.
 */
export async function handOverProject(
  store: Store,
  actorId: Id,
  spaceId: Id,
  toId: Id,
  confirm: string,
) {
  const space = await store.requireMember(actorId, spaceId);
  if (space.kind !== 'project') throw new InputError('Your private space cannot be handed over.');
  if (space.ownerId !== actorId)
    throw new AccessError(`Only the person who started ${space.name} can do that.`);
  if (toId === actorId) throw new InputError(`You already own ${space.name}.`);
  const to = await store.user(toId);
  if (!to || to.kind !== 'human' || !(await store.isMember(toId, spaceId)))
    throw new InputError(`Choose someone who is in ${space.name}.`);
  if (confirm.trim() !== space.name)
    throw new InputError(`Type ${space.name} exactly to hand it to ${to.name}.`);
  // All three together, or none: a workspace always has exactly one owner. It changes hands only
  // if it is still the actor's, so two hand-overs at once cannot both win.
  await store.sql.transaction(async (tx) => {
    const moved = await tx.run(
      'update spaces set owner_id = ? where id = ? and owner_id = ?',
      toId,
      spaceId,
      actorId,
    );
    if (!moved.changes)
      throw new AccessError(`Only the person who started ${space.name} can do that.`);
    await tx.run(
      `update members set role = 'member' where space_id = ? and user_id = ?`,
      spaceId,
      actorId,
    );
    await tx.run(
      `update members set role = 'owner' where space_id = ? and user_id = ?`,
      spaceId,
      toId,
    );
    // Its AI was the old owner's money: the new owner adds their own (docs/DECISIONS.md, 2026-12-06).
    await tx.run(`delete from ai_keys where owner = 'space' and owner_id = ?`, spaceId);
  });
  store.changed({ type: 'other', touched: { spaces: [spaceId] } });
  return (await store.space(spaceId))!;
}
