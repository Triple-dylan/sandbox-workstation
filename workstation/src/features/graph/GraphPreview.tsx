import { useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  BookmarkMinus,
  BookmarkPlus,
  Columns2,
  ExternalLink,
  MessageSquare,
  Pin,
  PinOff,
  Sparkles,
  X,
} from 'lucide-react';
import { useWorkspace } from '../../app/workspace.tsx';
import { KindIcon, Md, ago, deckSlides, kindName } from '../../app/util.tsx';
import { api } from '../../data/client.ts';
import { readSheet, shownRows } from '../../../shared/sheet.ts';
import { toNumber } from '../../../shared/formula.ts';
import { inLibrary } from '../../../shared/library.ts';
import { isPage, type Resource } from '../../../shared/types.ts';
import { isPictureBody } from '../../../shared/files.ts';

/** A saved link's address, only when it is a web address that can be opened safely. */
export function linkOf(page: Resource): URL | null {
  if (page.source?.type !== 'link' || !page.source.url) return null;
  try {
    const url = new URL(page.source.url);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

const WIDTH_KEY = 'sw-graph-preview-width';
const savedWidth = () => {
  try {
    const n = Number(localStorage.getItem(WIDTH_KEY));
    return n >= 320 && n <= 900 ? n : 440;
  } catch {
    return 440;
  }
};

/** What a page holds, shown as it reads: formatted text, a table, slides, what is on a board. */
function Contents({ page }: { page: Resource }) {
  const { s, resource } = useWorkspace();
  if (page.kind === 'doc')
    return page.body.trim() ? (
      <div className="page-read">
        <Md text={page.body} />
      </div>
    ) : (
      <p className="preview-empty">Nothing written yet.</p>
    );
  if (page.kind === 'sheet') {
    const sheet = readSheet(page.body);
    const rows = shownRows(sheet).filter((r) => r.some((c) => c.trim()));
    if (!rows.length) return <p className="preview-empty">An empty sheet.</p>;
    const width = Math.max(...rows.map((r) => r.length));
    return (
      <div className="preview-sheet">
        <table>
          <tbody>
            {rows.slice(0, 40).map((row, r) => (
              <tr key={r} className={r === 0 ? 'head' : ''}>
                {Array.from({ length: width }, (_, c) => (
                  <td key={c} className={toNumber(row[c] ?? '') !== null && r > 0 ? 'num' : ''}>
                    {row[c] ?? ''}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length > 40 && <p className="preview-more">{rows.length - 40} more rows</p>}
      </div>
    );
  }
  if (page.kind === 'deck')
    return (
      <ol className="preview-slides">
        {deckSlides(page.body).map((slide, i) => (
          <li key={i}>
            <span className="preview-slide-n">{i + 1}</span>
            <div className="preview-slide">
              <strong>{slide.title || 'Untitled slide'}</strong>
              {slide.body && <Md text={slide.body} />}
            </div>
          </li>
        ))}
      </ol>
    );
  if (page.kind === 'canvas') {
    const pieces = s.resources.filter((r) => r.parentId === page.id && !r.archived);
    if (!pieces.length) return <p className="preview-empty">Nothing on this board yet.</p>;
    return (
      <ul className="preview-pieces">
        {pieces.slice(0, 30).map((p) => {
          const target =
            p.kind === 'embed' ? resource((JSON.parse(p.body || '{}') as any).resourceId) : null;
          return (
            <li key={p.id}>
              <KindIcon kind={target?.kind ?? p.kind} size={13} />
              <span className="truncate">
                {target?.title ?? (p.kind === 'note' ? p.body.slice(0, 90) : p.title)}
              </span>
            </li>
          );
        })}
      </ul>
    );
  }
  if (page.kind === 'asset' && isPictureBody(page.body))
    return <img className="preview-image" src={page.body} alt={page.title} />;
  if (page.kind === 'browser') {
    try {
      const b = JSON.parse(page.body) as {
        tabs: { url: string; title: string }[];
        active: number;
        text?: string;
      };
      const open = b.tabs[b.active];
      return (
        <div className="page-read">
          {open && (
            <p className="preview-url">
              <ExternalLink size={12} /> {open.title || open.url}
            </p>
          )}
          <p className="preview-text">{(b.text ?? '').slice(0, 4000) || 'Nothing open yet.'}</p>
        </div>
      );
    } catch {
      return <p className="preview-empty">Nothing open yet.</p>;
    }
  }
  return page.body.trim() ? (
    <div className="page-read">
      <Md text={page.body} />
    </div>
  ) : (
    <p className="preview-empty">Empty so far.</p>
  );
}

/**
 * The page chosen on the graph, shown beside it so you can read it without leaving. The graph
 * keeps its place; Open takes you to the page, Open beside keeps both.
 */
export function GraphPreview({
  page,
  onClose,
  beside = 'Show next to the graph',
}: {
  page: Resource;
  onClose: () => void;
  /** The words on the button that opens the page in a second panel. */
  beside?: string;
}) {
  const { s, space, user, open, run, setUi } = useWorkspace();
  const [width, setWidth] = useState(savedWidth);
  const body = useRef<HTMLDivElement>(null);
  // A different page starts at its top. In braces: newer browsers return a promise from
  // scrollTo, which React would take for a cleanup and call when the page changes.
  useEffect(() => {
    body.current?.scrollTo({ top: 0 });
  }, [page.id]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement).closest?.(
        'input, textarea, [contenteditable="true"]',
      );
      if (e.key === 'Escape' && !typing) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const resize = (e: React.PointerEvent) => {
    e.preventDefault();
    const start = e.clientX;
    const from = width;
    let now = from;
    const move = (m: PointerEvent) => {
      now = Math.max(320, Math.min(900, from + start - m.clientX));
      setWidth(now);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      try {
        localStorage.setItem(WIDTH_KEY, String(now));
      } catch {
        // Only a convenience.
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  const patch = (change: { library?: boolean; pinned?: boolean }) =>
    void run(() => api(`/resources/${page.id}`, { method: 'PATCH', body: change }));
  const feed = s.conversations.find((c) => c.kind === 'discussion' && c.resourceId === page.id);
  const talk = feed ? s.messages.filter((m) => m.conversationId === feed.id).length : 0;
  const shared =
    page.visibility === 'private' || space.kind === 'personal'
      ? 'Only you'
      : `Shared with ${space.name}`;
  return (
    <aside className="graph-preview" style={{ width }} aria-label={`Preview: ${page.title}`}>
      <span
        className="graph-preview-edge"
        role="separator"
        aria-label="Resize the preview"
        onPointerDown={resize}
      />
      <header>
        <KindIcon kind={page.kind} size={16} />
        <h2 className="truncate">{page.title}</h2>
        <button aria-label="Close the preview" title="Close (Esc)" onClick={onClose}>
          <X size={15} />
        </button>
      </header>
      <p className="graph-preview-meta">
        {kindName[page.kind]} · {shared} · {user(page.updatedBy)?.name ?? 'someone'},{' '}
        {ago(page.updatedAt)}
        {page.source && !linkOf(page) ? ` · from ${page.source.name} (${page.source.type})` : ''}
      </p>
      {linkOf(page) && (
        <a
          className="graph-preview-link"
          href={linkOf(page)!.href}
          target="_blank"
          rel="noopener noreferrer"
          title={`Saved from ${linkOf(page)!.href}; opens the page as it is now`}
        >
          <ExternalLink size={12} />
          <span className="truncate">
            {linkOf(page)!.host}
            {linkOf(page)!.pathname === '/' ? '' : linkOf(page)!.pathname}
          </span>
        </a>
      )}
      {!page.role && !page.archived && isPage(page.kind) && (
        <p className="graph-preview-context">
          {inLibrary(page) ? (
            <span>
              {page.pinned
                ? 'Read in full by every agent here'
                : 'In the library: agents search it'}
            </span>
          ) : (
            <span>Not in the library</span>
          )}
          {page.library && !page.source && !page.pinned && (
            <button
              title="Take it out of the library; the page stays"
              onClick={() => patch({ library: false })}
            >
              <BookmarkMinus size={12} /> Take out
            </button>
          )}
          {!inLibrary(page) && (
            <button
              title="Keep it as context for this space; agents search it"
              onClick={() => patch({ library: true })}
            >
              <BookmarkPlus size={12} /> Add to the library
            </button>
          )}
          {page.visibility === 'space' && (
            <button
              title={
                page.pinned
                  ? 'Stop every agent reading this in full'
                  : 'Every agent here reads it in full, as standing background'
              }
              onClick={() => patch({ pinned: !page.pinned })}
            >
              {page.pinned ? <PinOff size={12} /> : <Pin size={12} />}{' '}
              {page.pinned ? 'Unpin' : 'Pin for every agent'}
            </button>
          )}
        </p>
      )}
      <div className="graph-preview-body" ref={body}>
        <Contents page={page} />
      </div>
      <footer>
        <button className="primary" onClick={() => open({ type: 'page', id: page.id })}>
          <ArrowUpRight size={13} /> Go to page
        </button>
        <button
          title="The page opens in a second panel; this stays on the left"
          onClick={() => open({ type: 'page', id: page.id }, true)}
        >
          <Columns2 size={13} /> {beside}
        </button>
        <button
          onClick={() =>
            setUi({
              railOpen: true,
              railText: `About ${page.title}: `,
              barExtras: [page.id],
            })
          }
        >
          <Sparkles size={13} /> Ask about it
        </button>
        {talk > 0 && (
          <button onClick={() => open({ type: 'chat', id: feed!.id }, true)}>
            <MessageSquare size={13} /> {talk} said
          </button>
        )}
        {page.archived && (
          <button
            onClick={() =>
              void run(() =>
                api(`/resources/${page.id}`, { method: 'PATCH', body: { archived: false } }),
              )
            }
          >
            Bring back
          </button>
        )}
      </footer>
    </aside>
  );
}
