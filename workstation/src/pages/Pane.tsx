import { useClickAway } from '../app/clickAway.ts';
import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import {
  Archive,
  Columns2,
  Pin,
  Lock,
  Menu,
  MessagesSquare,
  MoreHorizontal,
  SlidersHorizontal,
  Target as GoalIcon,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { api } from '../data/client.ts';
import { Actor, Avatar, Character, agentState } from '../features/agents/Character.tsx';
import { KindIcon, chatTitle, kindName } from '../app/util.tsx';
import { useWorkspace, type Target } from '../app/workspace.tsx';
import { agentLabel, atWork, jobsOutsideRail, usedIn } from '../app/scope.ts';
import type { Resource, User } from '../../shared/types.ts';
import { ChatPage } from './ChatPage.tsx';
import { WhoPage } from './WhoPage.tsx';
import { agentsIn } from '../features/feed/Feed.tsx';
import { PageGoals, goalCount } from '../features/plan/PageGoals.tsx';
import { PageChat } from './PageChat.tsx';
import {
  CHAT_BESIDE_MIN,
  PAGE_CHAT_KINDS,
  chatChoice,
  chatShown,
  rememberChatShown,
  unreadCount,
} from './pageChat.ts';

// Each kind of page loads when one is first opened, so a first visit downloads only what a chat
// needs: the editor, canvas, graph and sheet code stay out of the opening download.
const DocPage = lazy(() => import('./DocPage.tsx').then((m) => ({ default: m.DocPage })));
const SheetPage = lazy(() => import('./SheetPage.tsx').then((m) => ({ default: m.SheetPage })));
const DeckPage = lazy(() => import('./DeckPage.tsx').then((m) => ({ default: m.DeckPage })));
const ProjectPage = lazy(() =>
  import('./ProjectPage.tsx').then((m) => ({ default: m.ProjectPage })),
);
const CanvasPage = lazy(() => import('./CanvasPage.tsx').then((m) => ({ default: m.CanvasPage })));
const GraphPage = lazy(() => import('./GraphPage.tsx').then((m) => ({ default: m.GraphPage })));
const LibraryPage = lazy(() =>
  import('./LibraryPage.tsx').then((m) => ({ default: m.LibraryPage })),
);
const AssetPage = lazy(() => import('./AssetPage.tsx').then((m) => ({ default: m.AssetPage })));
const BrowserPage = lazy(() =>
  import('./BrowserPage.tsx').then((m) => ({ default: m.BrowserPage })),
);

/** Who can open a page, and the way to change it. Only its owner changes it. */
function ShareBox({ page, close }: { page: Resource; close: () => void }) {
  const { s, run, user, space } = useWorkspace();
  const owner = page.ownerId === s.me.id;
  const shared = page.visibility === 'space';
  const members = s.members
    .filter((m) => m.spaceId === page.spaceId)
    .map((m) => user(m.userId))
    .filter((u): u is User => !!u && !u.retired && u.id !== page.ownerId);
  const grants = new Set(page.grants ?? []);
  const row = (u: User) => {
    const has = shared || grants.has(u.id);
    return (
      <li key={u.id}>
        <Actor user={u} jobs={s.jobs} size={20} />
        <span className="truncate">{u.name}</span>
        {shared ? (
          <small>{u.kind === 'agent' ? 'can read and suggest edits' : 'can edit'}</small>
        ) : owner ? (
          <button
            role="switch"
            aria-checked={has}
            aria-label={`${u.name} can open this page`}
            onClick={() =>
              void run(() =>
                api(`/resources/${page.id}/grants`, { body: { userId: u.id, on: !has } }),
              )
            }
          >
            {has ? (u.kind === 'agent' ? 'Can read and suggest' : 'Can edit') : 'Add'}
          </button>
        ) : (
          <small>{has ? 'can open' : ''}</small>
        )}
      </li>
    );
  };
  return (
    <div className="popover share" role="dialog" aria-label="Who can open this page">
      <header>
        <strong>Who can open this page</strong>
        <button aria-label="Close" onClick={close}>
          <X size={13} />
        </button>
      </header>
      {space.kind === 'personal' ? (
        <p>
          <Lock size={12} /> This is in your own space. Only you and your agents see it.
        </p>
      ) : (
        <>
          <div className="seg" role="radiogroup" aria-label="Sharing">
            <button
              role="radio"
              aria-checked={shared}
              disabled={!owner}
              onClick={() =>
                !shared &&
                void run(() =>
                  api(`/resources/${page.id}`, { method: 'PATCH', body: { visibility: 'space' } }),
                )
              }
            >
              <Users size={12} /> Everyone in {space.name}
            </button>
            <button
              role="radio"
              aria-checked={!shared}
              disabled={!owner}
              onClick={() =>
                shared &&
                void run(() =>
                  api(`/resources/${page.id}`, {
                    method: 'PATCH',
                    body: { visibility: 'private' },
                  }),
                )
              }
            >
              <Lock size={12} /> Only people you add
            </button>
          </div>
          <ul>
            <li>
              <Actor user={user(page.ownerId) ?? s.me} jobs={s.jobs} size={20} />
              <span className="truncate">{user(page.ownerId)?.name ?? 'Owner'}</span>
              <small>owner</small>
            </li>
            {members.filter((u) => shared || owner || grants.has(u.id)).map(row)}
          </ul>
          {!owner && (
            <p>Only {user(page.ownerId)?.name ?? 'the owner'} can change who opens this.</p>
          )}
          <p>Agents never change a page on their own. They suggest, and a person accepts.</p>
        </>
      )}
    </div>
  );
}

function PageMenu({ page, close }: { page: Resource; close: () => void }) {
  const { run, notify, closePane, ui } = useWorkspace();
  const index = ui.panes.findIndex((t) => t.type === 'page' && t.id === page.id);
  return (
    <div className="popover menu" role="menu">
      {!page.role && (
        <button
          role="menuitem"
          onClick={() => {
            close();
            void run(() =>
              api(`/resources/${page.id}`, { method: 'PATCH', body: { pinned: !page.pinned } }),
            );
          }}
        >
          <Pin size={13} /> {page.pinned ? 'Unpin' : 'Pin for everyone and their agents'}
        </button>
      )}
      {!page.role && (
        <button
          role="menuitem"
          onClick={() => {
            close();
            void run(() =>
              api(`/resources/${page.id}`, { method: 'PATCH', body: { archived: !page.archived } }),
            ).then(() =>
              notify(
                page.archived
                  ? `“${page.title}” is back in the list.`
                  : `“${page.title}” is in the archive. Find it on the graph.`,
              ),
            );
          }}
        >
          <Archive size={13} /> {page.archived ? 'Bring back from the archive' : 'Archive'}
        </button>
      )}
      {!page.role && (
        <button
          role="menuitem"
          className="danger"
          onClick={() => {
            close();
            void run(() => api(`/resources/${page.id}`, { method: 'DELETE' })).then(() => {
              if (index >= 0) closePane(index);
              notify(`Removed “${page.title}”.`, {
                label: 'Undo',
                run: () => void run(() => api(`/resources/${page.id}/restore`, { body: {} })),
              });
            });
          }}
        >
          <Trash2 size={13} /> Remove this page
        </button>
      )}
    </div>
  );
}

/** One pane in the middle: a small header that says what this is and who can see it, then the page. */
const agentDoing = {
  idle: 'not working on anything',
  working: 'working',
  waiting: 'waiting for a yes',
  failed: 'the last job failed',
};

export function Pane({
  target,
  index,
  active,
  alone,
  grow,
}: {
  target: Target;
  index: number;
  active: boolean;
  alone: boolean;
  /** Its share of the width when two pages are side by side. */
  grow?: number;
}) {
  const { s, ui, setUi, space, resource, run, open, closePane, pick, user, columns } =
    useWorkspace();
  const [popover, setPopover] = useState<'share' | 'menu' | null>(null);
  // A page's goals show along its top when it has any; the Goals button hides or shows them.
  const [goalsShown, setGoalsShown] = useState<boolean | null>(null);
  const head = useRef<HTMLElement>(null);
  useClickAway(!!popover, () => setPopover(null), head);
  const page = target.type === 'page' ? resource(target.id) : undefined;
  const chat = target.type === 'chat' ? s.conversations.find((c) => c.id === target.id) : undefined;
  const who = target.type === 'who' ? user(target.id) : undefined;
  const others = s.presence
    .filter(
      (p) =>
        p.online && ((page && p.resourceId === page.id) || (chat && p.conversationId === chat.id)),
    )
    .map((p) => user(p.userId))
    .filter((u): u is User => !!u);
  const working = atWork(s, { resourceId: page?.id, conversationId: chat?.id });
  const links = page ? usedIn(s, page) : [];
  const feed = page
    ? s.conversations.find((c) => c.kind === 'discussion' && c.resourceId === page.id)
    : undefined;
  const said = feed
    ? s.messages.filter((m) => m.conversationId === feed.id && !m.replyTo && !m.anchor).length
    : 0;
  const talk = async () => {
    const chatFor =
      feed ??
      (await run(() => api<{ id: string }>('/discussions', { body: { resourceId: page!.id } })));
    if (chatFor) open({ type: 'chat', id: chatFor.id }, true);
  };
  // A page's chat, docked on its right where the page kind has one. Shown or hidden as this
  // person last chose for that kind of page; a pane too narrow for it beside the page folds it
  // away, and opening it there shows it in the page's place. It shares the right-hand side with
  // your agent's rail rather than stacking beside it: opening your agent folds the chat, and
  // opening the chat, or arriving on a page with it shown, puts the rail away.
  const hasChat = !!page && PAGE_CHAT_KINDS.includes(page.kind);
  const body = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const el = body.current;
    if (!el || !hasChat) return;
    const fit = () => setNarrow(el.clientWidth < CHAT_BESIDE_MIN);
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(el);
    return () => watch.disconnect();
  }, [hasChat]);
  const [choice, setChoice] = useState(() => (page ? chatChoice(s.me.id, page.kind) : null));
  useEffect(() => {
    if (page) setChoice(chatChoice(s.me.id, page.kind));
  }, [page?.kind, s.me.id]);
  const keptShown = !!page && (choice ?? chatShown(s.me.id, page.kind, said));
  // Arriving on a page whose chat you keep shown, the chat takes the right-hand side.
  useEffect(() => {
    if (hasChat && chatShown(s.me.id, page!.kind, said)) setUi({ railOpen: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page?.id]);
  const [narrowShown, setNarrowShown] = useState(false);
  const drafted = !!page && !!ui.drafts[`page:${page.id}`];
  const chatOpen = hasChat && !ui.railOpen && (narrow ? narrowShown : keptShown || drafted);
  const showChat = (next: boolean) => {
    if (next && ui.railOpen) setUi({ railOpen: false });
    if (narrow) return setNarrowShown(next);
    setChoice(next);
    rememberChatShown(s.me.id, page!.kind, next);
  };
  // Your agent's words put in this page's reply box ("Use as my reply") bring the chat out in the
  // rail's place, so the draft is seen where it would be sent.
  const wasDrafted = useRef(drafted);
  useEffect(() => {
    if (hasChat && drafted && !wasDrafted.current) {
      if (ui.railOpen) setUi({ railOpen: false });
      setNarrowShown(true);
    }
    wasDrafted.current = drafted;
  }, [drafted, hasChat, ui.railOpen, setUi]);
  const unread = hasChat && !chatOpen ? unreadCount(s, feed?.id) : 0;
  const locked = page?.role === 'orientation';
  const goals = page ? goalCount(s.goals, page.id) : '';
  const showGoals = !!page && page.kind !== 'project' && (goalsShown ?? !!goals);
  // A one-to-one chat with a workspace agent: the agent is who you are talking to.
  const chatAgent =
    chat?.kind === 'dm'
      ? chat.participantIds.map((id) => user(id)).find((u) => u?.kind === 'agent')
      : undefined;
  const title = page
    ? page.title
    : chat
      ? chatTitle(chat, s)
      : who
        ? who.name
        : target.type === 'graph'
          ? 'Graph'
          : target.type === 'library'
            ? 'Library'
            : '';
  const sub = page
    ? `${kindName[page.kind]} · ${
        space.kind === 'personal'
          ? 'Only you'
          : page.visibility === 'space'
            ? `Shared with ${space.name}`
            : page.grants?.length
              ? `You and ${page.grants.length} you added`
              : 'Only you'
      }`
    : chat
      ? chat.kind === 'channel'
        ? `Channel · everyone in ${space.name}${(() => {
            const listening = agentsIn(chat, s.users).map((a) => a.name);
            return listening.length ? ` · ${listening.join(', ')} listening` : '';
          })()}`
        : chat.kind === 'agent-private'
          ? 'Private to you'
          : chat.kind === 'dm'
            ? chatAgent
              ? `${chatAgent.purpose || `Shared with ${space.name}`} · only you see this chat`
              : 'Direct messages · only the two of you'
            : 'Page feed'
      : target.type === 'graph'
        ? space.name
        : target.type === 'library'
          ? `What ${space.kind === 'personal' ? 'your space' : space.name} keeps as context · agents search it`
          : who?.kind === 'agent'
            ? `${who.role === 'personal' ? 'Your agent · private to you' : `Shared with ${space.name}`} · ${agentDoing[agentState(who.id, s.jobs)]}`
            : 'Person';
  // An agent is renamed where its name is shown, like a page: its owner, or anyone in its workspace.
  const renamable =
    who?.kind === 'agent' &&
    (who.role === 'personal'
      ? who.ownerId === s.me.id
      : s.members.some((m) => m.spaceId === who.spaceId && m.userId === s.me.id));
  return (
    <section
      className={`pane ${active ? 'is-active' : ''} pane-${target.type}`}
      aria-label={title}
      style={grow === undefined ? undefined : { flexGrow: grow }}
      onPointerDownCapture={() => !active && setUi({ active: index, selection: [] })}
    >
      <header className="pane-head" ref={head}>
        <button
          className="menu-button"
          aria-label="Open the list"
          onClick={() => setUi({ nav: true })}
        >
          <Menu size={16} />
        </button>
        <span className="pane-icon">
          {page ? (
            <KindIcon kind={page.kind} size={16} />
          ) : chat?.kind === 'channel' ? (
            <KindIcon kind="channel" size={16} />
          ) : who?.kind === 'agent' ? (
            <Character agent={who} size={20} state={agentState(who.id, s.jobs)} />
          ) : chatAgent ? (
            <Character agent={chatAgent} size={20} state={agentState(chatAgent.id, s.jobs)} />
          ) : null}
        </span>
        <div className="pane-title">
          {page && !locked ? (
            <input
              defaultValue={page.title}
              key={page.title}
              aria-label="Title"
              onBlur={(e) => {
                const next = e.target.value.trim();
                if (next && next !== page.title)
                  void run(() =>
                    api(`/resources/${page.id}`, { method: 'PATCH', body: { title: next } }),
                  );
              }}
              onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
            />
          ) : renamable && who ? (
            <input
              defaultValue={who.name}
              key={who.name}
              aria-label="Name"
              maxLength={40}
              onBlur={(e) => {
                const next = e.target.value.trim();
                if (next && next !== who.name)
                  void run(() =>
                    api(`/agents/${who.id}`, { method: 'PATCH', body: { name: next } }),
                  );
              }}
              onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
            />
          ) : (
            <h1 className="truncate">{title}</h1>
          )}
          <small className="truncate">
            {page?.visibility === 'private' && space.kind === 'project' && <Lock size={10} />} {sub}
          </small>
          {links.length > 0 && (
            <span className="used-in">
              {links.map((link, i) => {
                const c =
                  link.type === 'chat' ? s.conversations.find((x) => x.id === link.id) : undefined;
                const r = link.type === 'page' ? resource(link.id) : undefined;
                return (
                  <button key={i} onClick={() => open(link, true)} title="Also here. Open beside.">
                    {c ? `#${c.title}` : r?.title}
                  </button>
                );
              })}
            </span>
          )}
        </div>
        <span className="pane-people">
          {page &&
            s.watches
              .filter((w) => w.resourceId === page.id)
              .map((w) => user(w.agentId))
              .filter((a): a is User => !!a && !working.some((x) => x.id === a.id))
              .map((a) => (
                <button
                  key={a.id}
                  className="looks-after"
                  title={`${a.name} looks after this${s.watches.find((w) => w.agentId === a.id && w.resourceId === page.id)?.rule ? `: ${s.watches.find((w) => w.agentId === a.id && w.resourceId === page.id)!.rule}` : ''}. Ask it about this page.`}
                  onClick={() => setUi({ railOpen: true, railText: `@${a.name} ` })}
                >
                  <Character agent={a} size={18} state={agentState(a.id, jobsOutsideRail(s))} />
                  <small>Ask {a.name}</small>
                </button>
              ))}
          {working.map((a) => (
            <span key={a.id} className="at-work" title={`${agentLabel(s, a.id)} is working here`}>
              {/* A quiet presence: the tile alone, its name in the tooltip, so the title keeps its room. */}
              <Character agent={a} size={20} state="working" />
            </span>
          ))}
          {others.map((u) => (
            <span key={u.id} title={`${u.name} is here`}>
              <Avatar user={u} size={20} />
            </span>
          ))}
        </span>
        <span className="pane-actions">
          {chatAgent && (
            <button
              aria-label={`${chatAgent.name}'s settings`}
              title={`${chatAgent.name}'s settings: what it is for, what it looks after, how it makes changes`}
              onClick={() => open({ type: 'who', id: chatAgent.id }, true)}
            >
              <SlidersHorizontal size={15} />
            </button>
          )}
          {page && page.kind === 'doc' && said > 0 && (
            <button
              className="talk-chip"
              title="Go to the conversation at the end of this page"
              onClick={(e) =>
                e.currentTarget
                  .closest('.pane')
                  ?.querySelector('.doc-feed')
                  ?.scrollIntoView({ behavior: 'smooth', block: 'start' })
              }
            >
              <span className="talk-faces">
                {[
                  ...new Set(
                    s.messages
                      .filter((m) => m.conversationId === feed!.id && !m.anchor)
                      .map((m) => m.authorId)
                      .reverse(),
                  ),
                ]
                  .slice(0, 2)
                  .map((id) => user(id))
                  .filter((u): u is User => !!u)
                  .map((u) => (
                    <Avatar key={u.id} user={u} size={16} />
                  ))}
              </span>
              {said}
            </button>
          )}
          {hasChat && (
            <button
              className={unread ? 'chat-toggle unread' : 'chat-toggle'}
              aria-label={chatOpen ? 'Hide chat' : 'Show chat'}
              aria-pressed={chatOpen}
              title={
                chatOpen
                  ? 'Hide the chat on this page'
                  : ui.railOpen
                    ? 'Show the chat on this page in place of your agent'
                    : unread
                      ? `${unread} new in the chat on this page`
                      : 'Show the chat on this page'
              }
              onClick={() => showChat(!chatOpen)}
            >
              <MessagesSquare size={14} /> <span>{unread || said || 'Chat'}</span>
            </button>
          )}
          {page && page.kind !== 'doc' && !hasChat && (
            <button
              aria-label="Talk about this page"
              title="The conversation that belongs to this page"
              onClick={() => void talk()}
            >
              <MessagesSquare size={14} /> <span>{said || 'Talk'}</span>
            </button>
          )}
          {page && page.kind !== 'project' && (
            <button
              aria-label="Goals for this page"
              aria-pressed={showGoals}
              title="What this page is for: its goals, who owns each, and the initiative it serves"
              onClick={() => setGoalsShown(!showGoals)}
            >
              <GoalIcon size={14} /> <span>{goals || 'Goals'}</span>
            </button>
          )}
          {page && (
            <button
              aria-label="Share"
              aria-expanded={popover === 'share'}
              onClick={() => setPopover(popover === 'share' ? null : 'share')}
            >
              <Users size={14} /> <span>Share</span>
            </button>
          )}
          {columns === 2 && (
            <button
              aria-label="Open a page beside this one"
              title="Open a page beside this one"
              onClick={() =>
                pick({ title: 'Open beside', chats: true, onPick: (t) => open(t, true) })
              }
            >
              <Columns2 size={15} />
            </button>
          )}
          {page && (
            <button
              aria-label="More"
              aria-expanded={popover === 'menu'}
              onClick={() => setPopover(popover === 'menu' ? null : 'menu')}
            >
              <MoreHorizontal size={15} />
            </button>
          )}
          {!alone && (
            <button aria-label={`Close ${title}`} title="Close" onClick={() => closePane(index)}>
              <X size={15} />
            </button>
          )}
        </span>
        {popover === 'share' && page && <ShareBox page={page} close={() => setPopover(null)} />}
        {popover === 'menu' && page && <PageMenu page={page} close={() => setPopover(null)} />}
      </header>
      {page && showGoals && (
        <PageGoals page={page} adding={goalsShown === true} close={() => setGoalsShown(false)} />
      )}
      <div
        ref={body}
        className={`pane-body${chatOpen ? (narrow ? ' chat-only' : ' with-chat') : ''}`}
      >
        <Suspense fallback={null}>
          {page?.kind === 'doc' && <DocPage key={page.id} page={page} />}
          {page?.kind === 'sheet' && <SheetPage key={page.id} page={page} />}
          {page?.kind === 'deck' && <DeckPage key={page.id} page={page} />}
          {page?.kind === 'asset' && <AssetPage key={page.id} page={page} />}
          {page?.kind === 'browser' && <BrowserPage key={page.id} page={page} />}
          {page?.kind === 'canvas' && <CanvasPage key={page.id} page={page} active={active} />}
          {page?.kind === 'project' && <ProjectPage key={page.id} page={page} />}
          {chat && <ChatPage key={chat.id} chat={chat} />}
          {target.type === 'graph' && <GraphPage />}
          {target.type === 'library' && <LibraryPage />}
          {who && <WhoPage key={who.id} who={who} />}
        </Suspense>
        {chatOpen && page && <PageChat page={page} onHide={() => showChat(false)} />}
      </div>
    </section>
  );
}
