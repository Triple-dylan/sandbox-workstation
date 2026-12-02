import { useEffect, useRef, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { api } from '../../data/client.ts';
import { useWorkspace } from '../../app/workspace.tsx';
import type { Resource } from '../../../shared/types.ts';

type Row = [string, string];
const FIELD_NAME = /^[A-Za-z_][\w-]{0,39}$/;

/**
 * A page's fields, shown above its text: the header of a Markdown note (type, status, owner…),
 * kept in step with the file by the sync. Each is edited in place and saved when you leave it.
 */
export function DocFields({
  page,
  locked,
  adding,
  onAdded,
}: {
  page: Resource;
  locked: boolean;
  /** Asked for a new, empty field (from the page's tools). */
  adding: boolean;
  onAdded: () => void;
}) {
  const { run, notify } = useWorkspace();
  const saved = page.fields ?? [];
  const [rows, setRows] = useState<Row[]>(saved);
  // Unsaved changes here: a change arriving from elsewhere waits until they're saved, so it
  // can't wipe a field you're still typing.
  const dirty = useRef(false);
  const edit = (change: (r: Row[]) => Row[]) => {
    dirty.current = true;
    setRows(change);
  };
  // Someone else's change (or the sync's) shows as soon as it arrives.
  const savedKey = JSON.stringify(saved);
  useEffect(() => {
    if (!dirty.current) setRows(JSON.parse(savedKey) as Row[]);
  }, [savedKey]);
  useEffect(() => {
    if (!adding) return;
    edit((r) => (r.some(([k]) => !k) ? r : [...r, ['', '']]));
    onAdded();
  }, [adding, onAdded]);
  if (!rows.length) return null;

  const save = (next: Row[]) => {
    if (!dirty.current) return setRows(JSON.parse(savedKey) as Row[]);
    const kept = next.filter(([k]) => k.trim());
    const bad = kept.find(([k]) => !FIELD_NAME.test(k.trim()));
    if (bad) return notify(`“${bad[0]}” can't be a field name: letters, digits, - and _.`);
    dirty.current = false;
    const clean = kept.map(([k, v]) => [k.trim(), v] as Row);
    if (JSON.stringify(clean) === savedKey) return setRows(clean);
    void run(() => api(`/resources/${page.id}`, { method: 'PATCH', body: { fields: clean } }));
  };
  const set = (i: number, at: 0 | 1, value: string) =>
    edit((r) =>
      r.map((row, j) => (j === i ? ((at ? [row[0], value] : [value, row[1]]) as Row) : row)),
    );
  const leave = (e: React.FocusEvent) => {
    // Moving between a field's name and its value isn't leaving it.
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    save(rows);
  };

  return (
    <dl className="doc-fields" aria-label="Fields" onBlur={leave}>
      {rows.map(([k, v], i) => (
        <div className="doc-field" key={i}>
          <dt>
            {locked ? (
              k
            ) : (
              <input
                aria-label="Field name"
                value={k}
                placeholder="name"
                autoFocus={!k && i === rows.length - 1}
                onChange={(e) => set(i, 0, e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && (e.currentTarget as HTMLInputElement).blur()}
              />
            )}
          </dt>
          <dd>
            {locked ? (
              v
            ) : (
              <input
                aria-label={k ? `${k}` : 'Field value'}
                value={v}
                onChange={(e) => set(i, 1, e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && (e.currentTarget as HTMLInputElement).blur()}
              />
            )}
            {!locked && (
              <button
                className="doc-field-remove"
                aria-label={`Remove ${k || 'this field'}`}
                title="Remove"
                onClick={() => {
                  const next = rows.filter((_, j) => j !== i);
                  edit(() => next);
                  save(next);
                }}
              >
                <X size={12} />
              </button>
            )}
          </dd>
        </div>
      ))}
      {!locked && (
        <button className="doc-field-add" onClick={() => edit((r) => [...r, ['', '']])}>
          <Plus size={12} /> Add a field
        </button>
      )}
    </dl>
  );
}
