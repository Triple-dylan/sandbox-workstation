import { PanelRightClose } from 'lucide-react';
import { useWorkspace } from '../app/workspace.tsx';
import { Character } from '../features/agents/Character.tsx';
import { Feed } from '../features/feed/Feed.tsx';
import type { Resource } from '../../shared/types.ts';
import { usePageFeed } from './PageFeed.tsx';
import { inChat, names, workingOnPage } from './pageChat.ts';

/**
 * A page's own conversation as a live chat docked on the page's right: everyone who can open the
 * page talks here, with its agents. It is the page's shared talk; your agent's rail stays
 * yours. Hidden and shown from the page's header.
 */
export function PageChat({ page, onHide }: { page: Resource; onHide: () => void }) {
  const { s, space } = useWorkspace();
  const { feed, ensure } = usePageFeed(page);
  const working = workingOnPage(s, page.id, feed?.id);
  const placeholder =
    space.kind === 'personal'
      ? 'A note to yourself about this page'
      : page.visibility === 'space'
        ? `Message everyone on this ${page.kind === 'browser' ? 'browser' : 'page'}`
        : 'Message the people you added';
  return (
    <aside className="page-chat" aria-label="Chat on this page">
      <header className="page-chat-head">
        <strong>Chat</strong>
        <small className="truncate">
          {space.kind === 'personal'
            ? 'Only you'
            : page.visibility === 'space'
              ? space.name
              : 'People added to this page'}
        </small>
        <button aria-label="Hide chat" title="Hide chat" onClick={onHide}>
          <PanelRightClose size={15} />
        </button>
      </header>
      {working.length > 0 && (
        // One quiet line for agents at work on the page itself; answers in this chat show under
        // the message they answer.
        <p className="page-chat-work" aria-live="polite">
          {working.slice(0, 3).map((a) => (
            <Character key={a.id} agent={a} size={16} state="working" />
          ))}
          <span className="truncate">
            {names(working.map((a) => a.name))} {working.length === 1 ? 'is' : 'are'} working on
            this page
          </span>
        </p>
      )}
      <Feed
        key={feed?.id ?? 'new'}
        conversation={feed}
        ensure={ensure}
        draftKey={`page:${page.id}`}
        placeholder={placeholder}
        filter={feed ? inChat(s, feed.id) : undefined}
        empty={
          page.kind === 'browser'
            ? 'Talk about what is on the screen here. Mention an agent with @ to ask it about the open tab.'
            : 'Talk about this page here. It stays with the page.'
        }
      />
    </aside>
  );
}
