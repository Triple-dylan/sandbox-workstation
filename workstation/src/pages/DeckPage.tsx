import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Play, Plus, Trash2, X } from 'lucide-react';
import type * as Y from 'yjs';
import { useWorkspace } from '../app/workspace.tsx';
import { Md, deckSlides } from '../app/util.tsx';
import type { Resource } from '../../shared/types.ts';
import { useShareCursor, useTeamCursors } from '../features/presence/cursors.ts';
import { Avatar } from '../features/agents/Character.tsx';
import { useCollab } from '../features/collab/useCollab.ts';
import { FormatBar, SlashMenu } from '../features/format/FormatBar.tsx';
import { LiveMarkdown, useLiveMarkdown } from '../features/format/LiveMarkdown.tsx';
import {
  addSlide,
  moveSlide,
  readDeck,
  removeSlide,
  slideIds,
  setText,
  slideText,
} from '../../shared/deck.ts';
import { stripFormat } from '../../shared/format.ts';

/**
 * A deck: a list of slides, each a title and some writing, with a way to present them. Everyone
 * on it edits one shared history (`shared/deck.ts`), so changes merge as they are typed; the
 * server saves the slides to the page.
 */
export function DeckPage({ page }: { page: Resource }) {
  const { user } = useWorkspace();
  const team = useTeamCursors(page.id);
  const shareSpot = useShareCursor(page.id);
  const onSlide = (i: number) =>
    Object.entries(team).flatMap(([id, c]) =>
      c.kind === 'slide' && c.slide === i && user(id) ? [user(id)!] : [],
    );
  const live = useCollab(page.id, page.role !== 'orientation');
  const doc = live?.doc ?? null;
  // Until the shared history arrives, the saved slides show as they are.
  const [slides, setSlides] = useState(() => deckSlides(page.body));
  const [ids, setIds] = useState<string[]>([]);
  useEffect(() => {
    if (!doc) return;
    const read = () => {
      setSlides(readDeck(doc));
      setIds(slideIds(doc));
    };
    read();
    doc.on('update', read);
    return () => doc.off('update', read);
  }, [doc]);
  const [at, setAt] = useState(0);
  const [presenting, setPresenting] = useState(false);
  // Stay on the slide you were on when a teammate adds, removes or moves others.
  const onId = useRef<string | null>(null);
  const found = onId.current ? ids.indexOf(onId.current) : -1;
  const index = Math.max(0, Math.min(found >= 0 ? found : at, slides.length - 1));
  onId.current = ids[index] ?? null;
  // Which slide you are on, for teammates.
  useEffect(() => shareSpot({ kind: 'slide', slide: index }), [index]); // eslint-disable-line react-hooks/exhaustive-deps
  const go = (i: number) => {
    onId.current = ids[i] ?? null;
    setAt(i);
  };
  const slide = slides[index] ?? { title: '', body: '' };
  const id = ids[index];
  // The slide's text is formatted like a document's, kept in its live shared text.
  const bodyText = doc && id ? slideText(doc, id, 'body') : null;
  const body = useLiveMarkdown({
    text: bodyText,
    fallback: slide.body,
    placeholder: 'What this slide says. Type / for lists and headings',
    label: 'Slide text',
  });
  const move = (by: number) => {
    const to = index + by;
    if (!doc || !id || to < 0 || to >= slides.length) return;
    moveSlide(doc, id, to);
    // Follow the slide you moved.
    onId.current = id;
    setAt(to);
  };
  useEffect(() => {
    if (!presenting) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPresenting(false);
      if (e.key === 'ArrowRight' || e.key === ' ') go(Math.min(slides.length - 1, index + 1));
      if (e.key === 'ArrowLeft') go(Math.max(0, index - 1));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [presenting, slides.length, index, ids]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="deck-page">
      <div className="deck-main">
        <ol className="deck-list" aria-label="Slides">
          {slides.map((x, i) => (
            <li key={ids[i] ?? i}>
              <button aria-current={i === index} onClick={() => go(i)}>
                <small>{i + 1}</small>
                <span className="thumb">
                  {onSlide(i).length > 0 && (
                    <span className="slide-who">
                      {onSlide(i).map((u) => (
                        <Avatar key={u.id} user={u} size={16} />
                      ))}
                    </span>
                  )}
                  <strong>{x.title || 'Untitled slide'}</strong>
                  <span>
                    {stripFormat(x.body)
                      .replace(/[#*_`>-]/g, ' ')
                      .slice(0, 60)}
                  </span>
                </span>
              </button>
            </li>
          ))}
          <li>
            <button
              className="add"
              disabled={!doc}
              onClick={() => {
                if (!doc) return;
                const made = addSlide(doc, slides.length);
                onId.current = made;
                setAt(slides.length);
              }}
            >
              <Plus size={14} /> Slide
            </button>
          </li>
        </ol>
        <div className="deck-stage">
          <div className="deck-tools">
            <span>
              Slide {index + 1} of {slides.length}
            </span>
            <button
              aria-label="Move slide earlier"
              disabled={!doc || index === 0}
              onClick={() => move(-1)}
            >
              <ArrowUp size={13} />
            </button>
            <button
              aria-label="Move slide later"
              disabled={!doc || index === slides.length - 1}
              onClick={() => move(1)}
            >
              <ArrowDown size={13} />
            </button>
            <button
              aria-label="Delete slide"
              disabled={!doc || !id || slides.length === 1}
              onClick={() => {
                if (!doc || !id) return;
                removeSlide(doc, id);
                go(Math.max(0, index - 1));
              }}
            >
              <Trash2 size={13} />
            </button>
            <button className="primary" onClick={() => setPresenting(true)}>
              <Play size={13} /> Present
            </button>
          </div>
          {body && bodyText && (
            <div className="doc-tools deck-format" role="toolbar" aria-label="Slide text">
              <FormatBar editor={body} />
            </div>
          )}
          <div className="slide">
            <LiveField
              text={doc && id ? slideText(doc, id, 'title') : null}
              fallback={slide.title}
              placeholder="Slide title"
              label="Slide title"
            />
            <LiveMarkdown editor={body} />
            {body && bodyText && <SlashMenu editor={body} />}
          </div>
        </div>
      </div>
      {presenting && (
        <div
          className="present"
          role="dialog"
          aria-label="Presenting"
          onClick={() => go(Math.min(slides.length - 1, index + 1))}
        >
          <button
            aria-label="Stop presenting"
            onClick={(e) => {
              e.stopPropagation();
              setPresenting(false);
            }}
          >
            <X size={18} />
          </button>
          <div className="present-slide">
            <h1>{slide.title}</h1>
            <Md text={slide.body} />
          </div>
          <small>
            {index + 1} / {slides.length} · arrow keys to move, Esc to stop
          </small>
        </div>
      )}
    </div>
  );
}

/**
 * A slide's title tied to its live text: your typing goes into it as small edits, and
 * a teammate's typing shows as it arrives without moving your cursor.
 */
function LiveField({
  text,
  fallback,
  placeholder,
  label,
}: {
  text: Y.Text | null;
  fallback: string;
  placeholder: string;
  label: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!text) {
      el.value = fallback;
      return;
    }
    if (el.value !== text.toString()) el.value = text.toString();
    const onChange = (event: Y.YTextEvent) => {
      const next = text.toString();
      if (el.value === next) return;
      // Shift your selection past what arrived before it.
      let start = el.selectionStart ?? 0;
      let end = el.selectionEnd ?? 0;
      let pos = 0;
      for (const op of event.delta) {
        if (op.retain) pos += op.retain;
        else if (typeof op.insert === 'string') {
          const n = op.insert.length;
          if (pos < start) start += n;
          if (pos < end) end += n;
          pos += n;
        } else if (op.delete) {
          const n = op.delete;
          if (pos < start) start -= Math.min(n, start - pos);
          if (pos < end) end -= Math.min(n, end - pos);
        }
      }
      const focused = document.activeElement === el;
      el.value = next;
      if (focused) el.setSelectionRange(start, end);
    };
    text.observe(onChange);
    return () => text.unobserve(onChange);
  }, [text, fallback]);
  const onInput = () => {
    const el = ref.current;
    if (!el || !text) return;
    setText(text, el.value);
  };
  const props = {
    placeholder,
    'aria-label': label,
    readOnly: !text,
    onInput,
  };
  return <input ref={ref} {...props} defaultValue={fallback} />;
}
