import { useEffect, useMemo, useRef, useState } from 'react';
import { BookmarkMinus, Link2, Pin, PinOff, Plus, Search, Upload } from 'lucide-react';
import { useWorkspace } from '../app/workspace.tsx';
import { KindIcon, ago, excerpt } from '../app/util.tsx';
import { api } from '../data/client.ts';
import { bringIn } from '../features/import/bringIn.ts';
import { GraphPreview } from '../features/graph/GraphPreview.tsx';
import { inLibrary, shelfOf, type Shelf } from '../../shared/library.ts';
import type { Resource } from '../../shared/types.ts';

type Hit = { pageId: string; title: string; kind: string; text: string };
const SHELVES: { id: Shelf | 'all' | 'agents'; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'files', label: 'Files' },
  { id: 'links', label: 'Links' },
  { id: 'pages', label: 'Notes and pages' },
  { id: 'agents', label: 'Read by every agent' },
];

/** Where a library page came from, in a few words. */
function whence(r: Resource) {
  if (r.source?.type === 'link') return r.source.name;
  if (r.source) return `${r.source.name} · ${r.source.type}`;
  return r.kind === 'doc' ? 'Note' : 'Page';
}

/**
 * A space's library: everything kept there as context and reference, with the ways to add more.
 * Files dropped or chosen here, links saved with their text, notes and existing pages all go in;
 * agents search all of it. Choosing one shows it beside the list, as on the graph.
 */
export function LibraryPage() {
  const { s, space, user, open, run, notify, pick, setUi, ui } = useWorkspace();
  const [shelf, setShelf] = useState<(typeof SHELVES)[number]['id']>('all');
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [link, setLink] = useState('');
  const [saving, setSaving] = useState(false);
  const [dropping, setDropping] = useState(false);
  const files = useRef<HTMLInputElement>(null);

  const items = useMemo(
    () =>
      s.resources
        .filter((r) => r.spaceId === space.id && inLibrary(r))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [s.resources, space.id],
  );
  const shown = items.filter((r) =>
    shelf === 'all' ? true : shelf === 'agents' ? !!r.pinned : shelfOf(r) === shelf,
  );
  const chosen = items.find((r) => ui.selection.length === 1 && r.id === ui.selection[0]);

  // Searching asks the server, which looks by words and by meaning, as agents do.
  useEffect(() => {
    const q = query.trim();
    if (!q) return setHits(null);
    let current = true;
    const wait = setTimeout(() => {
      api<{ hits: Hit[] }>(`/library?spaceId=${space.id}&q=${encodeURIComponent(q)}`).then(
        (r) => current && setHits(r.hits),
        () => current && setHits([]),
      );
    }, 250);
    return () => {
      current = false;
      clearTimeout(wait);
    };
  }, [query, space.id]);

  const add = async (chosenFiles: File[]) => {
    if (!chosenFiles.length) return;
    notify(
      `Adding ${chosenFiles.length === 1 ? chosenFiles[0].name : `${chosenFiles.length} files`}…`,
    );
    const result = await bringIn(chosenFiles, { spaceId: space.id, library: true });
    notify(
      [
        result.made.length
          ? `Added ${result.made.length === 1 ? `“${result.made[0].title}”` : `${result.made.length} files`} to the library.`
          : '',
        result.skipped.length
          ? `Could not read ${result.skipped.join(', ')}. Text, Markdown, transcripts, CSV, Word, Excel, PowerPoint and pictures work.`
          : '',
      ]
        .filter(Boolean)
        .join(' '),
    );
    if (result.made.length === 1) setUi({ selection: [result.made[0].id] });
  };
  const saveLink = async (e: React.FormEvent) => {
    e.preventDefault();
    const url = link.trim();
    if (!url || saving) return;
    setSaving(true);
    const saved = await run(() =>
      api<{ page: Resource; read: boolean; problem?: string }>('/library/link', {
        body: { spaceId: space.id, url: /^[a-z]+:/i.test(url) ? url : `https://${url}` },
      }),
    );
    setSaving(false);
    if (!saved) return;
    setLink('');
    setUi({ selection: [saved.page.id] });
    notify(
      saved.read
        ? `Saved “${saved.page.title}” with its text.`
        : `Saved the link, but its text couldn't be read: ${saved.problem}`,
    );
  };
  const note = async () => {
    const made = await run(() =>
      api<Resource>('/resources', {
        body: { spaceId: space.id, kind: 'doc', title: 'Untitled note', body: '', library: true },
      }),
    );
    if (made) open({ type: 'page', id: made.id }, true);
  };
  const addPage = () =>
    pick({
      title: 'Add which page to the library?',
      filter: (r) => r.spaceId === space.id && !inLibrary(r) && !r.role && !r.archived,
      onPick: (t) =>
        t.type === 'page' &&
        void run(() =>
          api(`/resources/${t.id}`, { method: 'PATCH', body: { library: true } }),
        ).then((ok) => ok && setUi({ selection: [t.id] })),
    });
  const set = (r: Resource, patch: { library?: boolean; pinned?: boolean }) =>
    void run(() => api(`/resources/${r.id}`, { method: 'PATCH', body: patch }));

  const row = (r: Resource, said?: string) => {
    const who = user(r.updatedBy)?.name ?? 'someone';
    return (
      <li key={r.id} className={chosen?.id === r.id ? 'is-chosen' : ''}>
        <button
          className="library-item"
          aria-pressed={chosen?.id === r.id}
          onClick={() => setUi({ selection: chosen?.id === r.id ? [] : [r.id] })}
          onDoubleClick={() => open({ type: 'page', id: r.id })}
        >
          <KindIcon kind={r.source?.type === 'link' ? 'browser' : r.kind} size={16} />
          <span className="library-item-text">
            <strong className="truncate">{r.title}</strong>
            <small className="truncate">
              {whence(r)} · {who}, {ago(r.updatedAt)}
              {r.pinned ? ' · read by every agent' : ''}
              {r.visibility === 'private' && space.kind !== 'personal' ? ' · only you' : ''}
            </small>
            <span className="library-item-said">{said ?? excerpt(r, 140)}</span>
          </span>
        </button>
        <span className="library-item-tools">
          {r.visibility === 'space' && (
            <button
              title={
                r.pinned
                  ? 'Stop every agent reading this in full'
                  : 'Every agent here reads it in full, as standing background'
              }
              aria-label={
                r.pinned ? `Unpin ${r.title} for agents` : `Pin ${r.title} for every agent`
              }
              onClick={() => set(r, { pinned: !r.pinned })}
            >
              {r.pinned ? <PinOff size={14} /> : <Pin size={14} />}
            </button>
          )}
          {r.library && !r.source && (
            <button
              title="Take it out of the library; the page stays"
              aria-label={`Take ${r.title} out of the library`}
              onClick={() => set(r, { library: false, pinned: false })}
            >
              <BookmarkMinus size={14} />
            </button>
          )}
        </span>
      </li>
    );
  };

  const found = hits
    ? hits.flatMap((h) => {
        const r = items.find((x) => x.id === h.pageId);
        return r ? [{ r, said: h.text.replace(/\s+/g, ' ').slice(0, 200) }] : [];
      })
    : null;
  const seen = new Set<string>();

  return (
    <div
      className={`library-page ${dropping ? 'is-dropping' : ''}`}
      onDragOver={(e) => {
        if (![...e.dataTransfer.types].includes('Files')) return;
        e.preventDefault();
        setDropping(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropping(false);
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return;
        // Kept here: the window's own drop would bring them in as plain pages.
        e.preventDefault();
        setDropping(false);
        void add([...e.dataTransfer.files]);
      }}
    >
      <div className="library-main">
        <div className="library-add">
          <button onClick={() => files.current?.click()}>
            <Upload size={14} /> Add files
          </button>
          <form onSubmit={saveLink} className="library-link">
            <Link2 size={14} />
            <input
              value={link}
              onChange={(e) => setLink(e.target.value)}
              placeholder="Paste a link to save the page"
              aria-label="Link to save"
              inputMode="url"
            />
            {link.trim() && (
              <button type="submit" disabled={saving}>
                {saving ? 'Reading…' : 'Save'}
              </button>
            )}
          </form>
          <button onClick={() => void note()}>
            <Plus size={14} /> Write a note
          </button>
          <button onClick={addPage}>
            <Plus size={14} /> Add a page
          </button>
          <input
            ref={files}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              void add([...(e.target.files ?? [])]);
              e.target.value = '';
            }}
          />
        </div>
        <div className="library-find">
          <label className="library-search">
            <Search size={14} />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`Search ${items.length} in the library, by words or meaning`}
              aria-label="Search the library"
            />
          </label>
          {!query.trim() && (
            <div className="library-shelves" role="radiogroup" aria-label="Show">
              {SHELVES.map((x) => (
                <button
                  key={x.id}
                  role="radio"
                  aria-checked={shelf === x.id}
                  onClick={() => setShelf(x.id)}
                >
                  {x.label}
                </button>
              ))}
            </div>
          )}
        </div>
        {found ? (
          found.length ? (
            <ul className="library-list">
              {found.map(({ r, said }) => {
                if (seen.has(r.id)) return null;
                seen.add(r.id);
                return row(r, said);
              })}
            </ul>
          ) : (
            <p className="library-empty">Nothing in the library matches that.</p>
          )
        ) : shown.length ? (
          <ul className="library-list">{shown.map((r) => row(r))}</ul>
        ) : (
          <p className="library-empty">
            {items.length
              ? 'Nothing on this shelf yet.'
              : `Nothing kept here yet. Drop files on this page, paste a link, or write a note: everyone in ${space.kind === 'personal' ? 'your space' : space.name} and its agents can draw on what you add.`}
          </p>
        )}
      </div>
      {chosen && (
        <GraphPreview page={chosen} beside="Show beside" onClose={() => setUi({ selection: [] })} />
      )}
    </div>
  );
}
