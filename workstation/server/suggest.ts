import type { Store } from './store.ts';
import type { Conversation, Id, Resource, User } from '../shared/types.ts';

/**
 * A change an outside agent (an agent seat) suggests rather than makes: a person in the workspace
 * accepts or declines it where it lands, as they do a built-in agent's. Seats suggest unless their
 * owner turned on edit access for them (Seats.directEdits); the MCP server and the HTTP API both
 * come here.
 */
export type SeatProposal = {
  kind: 'create-doc' | 'edit-doc' | 'edit-cells' | 'add-goal' | 'set-goal';
  /**
   * create-doc: the title. edit-doc: the exact text replaced. edit-cells: the sheet's title.
   * add-goal: the new task. set-goal: the task's text.
   */
  title: string;
  /**
   * create-doc: the Markdown. edit-doc: what replaces it. edit-cells: "B3 = 2800" lines.
   * add-goal: the page's title. set-goal: todo, doing or done.
   */
  body: string;
  resourceId?: Id;
  /** set-goal: the task that moves. */
  goalId?: Id;
};

export async function suggestChange(
  store: Store,
  seat: User,
  input: { spaceId: Id; conversation: Conversation; proposal: SeatProposal; note: string },
) {
  const job = await store.createJob({
    agentId: seat.id,
    spaceId: input.spaceId,
    conversationId: input.conversation.id,
    kind: 'instruction',
    request: input.note || `Suggested by ${seat.name}`,
    targetResourceId: input.proposal.resourceId ?? null,
    runtime: 'outside',
  });
  const approval = await store.createApproval(job, input.proposal);
  await store.setJob(job.id, 'awaiting_approval');
  const message = await store.postMessage(
    seat.id,
    {
      conversationId: input.conversation.id,
      text: input.note || 'I drafted a suggestion for review.',
    },
    { jobId: job.id, approvalId: approval.id, runtime: 'outside' },
  );
  return {
    suggested: true as const,
    suggestionId: approval.id,
    status: 'waiting for a person to accept',
    chatId: input.conversation.id,
    messageId: message.id,
  };
}

/** Where a suggestion goes by default: the page's own discussion, or the workspace's main chat. */
export async function suggestionPlace(
  store: Store,
  seat: User,
  page: Resource | null,
  spaceId: Id,
) {
  if (page) return store.openDiscussion(seat.id, page.id);
  const id = await store.generalChannel(spaceId);
  return id ? await store.conversation(id) : null;
}
