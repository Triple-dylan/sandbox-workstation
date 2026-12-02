import { useEffect, useState } from 'react';
import { ExternalLink, RefreshCw, TriangleAlert } from 'lucide-react';
import { api } from '../../data/client.ts';
import { useWorkspace } from '../../app/workspace.tsx';
import { readSheet } from '../../../shared/sheet.ts';
import type { Resource } from '../../../shared/types.ts';
import { ago } from '../../app/util.tsx';
import { connect } from './connect.ts';

const NAMES = { google: 'Google Sheets', microsoft: 'Excel' } as const;

/**
 * Where a linked sheet lives and when it last matched. Opening it brings in the original's
 * changes; edits here go out as they are made.
 */
export function LinkStatus({ page }: { page: Resource }) {
  const { run, user, s } = useWorkspace();
  const link = readSheet(page.body).link;
  const [busy, setBusy] = useState(false);
  const sync = () => {
    setBusy(true);
    void run(() => api(`/resources/${page.id}/sync`, { body: {} })).finally(() => setBusy(false));
  };
  useEffect(() => {
    if (link && (!link.syncedAt || Date.now() - Date.parse(link.syncedAt) > 30_000)) sync();
    // Once per opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page.id]);
  if (!link) return null;
  const name = NAMES[link.provider];
  // The one who linked it can mend a lapsed or dropped sign-in right here, and come back to it.
  const mine = link.linkedBy === s.me.id;
  const connector = s.connectors?.find((c) => c.id === link.provider);
  const reconnect =
    !!link.error &&
    mine &&
    !!connector?.ready &&
    (!connector.account || /sign-in|disconnected/i.test(link.error));
  const linker = mine ? 'you' : (user(link.linkedBy)?.name ?? 'someone');
  return (
    <span className={`link-status ${link.error ? 'is-error' : ''}`}>
      {link.error ? <TriangleAlert size={13} /> : null}
      <span
        className="truncate"
        title={
          link.error ??
          `${link.note ? `${link.note} ` : ''}Linked by ${linker}, tab "${link.tab}". Reads and writes through ${mine ? 'your' : `${linker}'s`} ${name} account. Changes go both ways.`
        }
      >
        {link.error
          ? link.error
          : `${name} · ${link.syncedAt ? `in sync ${ago(link.syncedAt)}` : 'not synced yet'}${link.note ? ' · part of it' : ''}`}
      </span>
      {reconnect ? (
        <button
          className="link-fix"
          onClick={() => connect(link.provider, { then: 'open', pageId: page.id })}
        >
          Connect again
        </button>
      ) : null}
      <button
        onClick={sync}
        disabled={busy}
        title={`Bring in ${name}'s latest`}
        aria-label="Sync now"
      >
        <RefreshCw size={12} className={busy ? 'spin' : ''} />
      </button>
      <a
        href={link.url}
        target="_blank"
        rel="noreferrer"
        title={`Open in ${name}`}
        aria-label={`Open in ${name}`}
      >
        <ExternalLink size={12} />
      </a>
    </span>
  );
}
