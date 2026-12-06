import { useEffect, useState } from 'react';
import { Backups } from './Backups.tsx';
import { Copy, Link2, X } from 'lucide-react';
import { api } from '../data/client.ts';
import { useWorkspace } from './workspace.tsx';
import { DeleteMyData } from './DeleteMyData.tsx';
import { Connections } from '../features/connectors/Connections.tsx';
import { YourAi } from '../features/ai/YourAi.tsx';

/**
 * Every popup shares this frame: a title with a close button, the content, and at most one primary
 * action at the bottom right. Esc and a click outside close it.
 */
function Dialog({
  title,
  children,
  wide,
  onClose,
}: {
  title: string;
  children: React.ReactNode;
  wide?: boolean;
  onClose?: () => void;
}) {
  const { setUi } = useWorkspace();
  const close = onClose ?? (() => setUi({ dialog: null }));
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <section className={`dialog ${wide ? 'wide' : ''}`} role="dialog" aria-label={title}>
        <header>
          <h2>{title}</h2>
          <button aria-label="Close" onClick={close}>
            <X size={15} />
          </button>
        </header>
        {children}
      </section>
    </div>
  );
}

export const shortcuts: [string, string][] = [
  ['⌘ K', 'Find a page, or do something'],
  ['⌘ J', 'Your agent: go to its box; again to fold it away'],
  ['⌘ \\', 'Keep the list open, or let it step aside'],
  ['⌘ ,', 'Settings'],
  ['⌘ /', 'This list of shortcuts'],
  ['Alt N', 'New page'],
  ['Alt G', 'Open the graph'],
  ['Alt L', 'Open the library: files, links and notes kept as context'],
  ['Alt click', 'Open something beside what is open'],
  ['Right click', 'Quick actions for a page, a piece or an agent'],
  ['/', 'In a document, on an empty line: insert a block'],
  ['V T S R F A C', 'On a canvas: select, text, sticky, shape, section, arrow, comment'],
  ['Delete', 'On a canvas: remove what is selected'],
  ['Esc', 'Close whatever is open'],
];

/**
 * Connections in a place of their own, away from this browser's settings: they belong to your
 * account and the workspace, not the browser.
 */
export function ConnectionsDialog() {
  const { space } = useWorkspace();
  return (
    <Dialog title="Connections" wide>
      <Connections />
      <p className="dialog-note">
        Sheets connect to your own Google or Microsoft account. GitHub, outside agents and MCP
        servers belong to {space.name}.
      </p>
    </Dialog>
  );
}

/** The AI your agents and your workspaces' agents run on, and what each has spent. */
export function AiDialog() {
  return (
    <Dialog title="Your AI" wide>
      <YourAi />
    </Dialog>
  );
}

export function Shortcuts() {
  return (
    <Dialog title="Shortcuts">
      <dl className="keys">
        {shortcuts.map(([keys, what]) => (
          <div key={keys}>
            <dt>
              <kbd>{keys}</kbd>
            </dt>
            <dd>{what}</dd>
          </div>
        ))}
      </dl>
      <p className="dialog-note">On Windows and Linux, ⌘ is Ctrl.</p>
    </Dialog>
  );
}

const accents = [null, 20, 110, 160, 210, 265, 330];

export function Settings() {
  const { ui, setUi, s } = useWorkspace();
  const prefs = ui.prefs;
  const set = (patch: Partial<typeof prefs>) => setUi({ prefs: { ...prefs, ...patch } });
  const seg = <T extends string>(
    label: string,
    value: T,
    options: [T, string][],
    pick: (v: T) => void,
  ) => (
    <div className="setting">
      <span>{label}</span>
      <span className="seg" role="radiogroup" aria-label={label}>
        {options.map(([id, name]) => (
          <button key={id} role="radio" aria-checked={value === id} onClick={() => pick(id)}>
            {name}
          </button>
        ))}
      </span>
    </div>
  );
  return (
    <Dialog title="Settings">
      {seg(
        'Appearance',
        ui.theme,
        [
          ['system', 'Match my device'],
          ['light', 'Light'],
          ['dark', 'Dark'],
        ],
        (theme) => setUi({ theme }),
      )}
      {seg(
        'Text size',
        prefs.size,
        [
          ['s', 'Small'],
          ['m', 'Medium'],
          ['l', 'Large'],
        ],
        (size) => set({ size }),
      )}
      {seg(
        'Spacing',
        prefs.density,
        [
          ['roomy', 'Roomy'],
          ['compact', 'Compact'],
        ],
        (density) => set({ density }),
      )}
      <div className="setting">
        <span>Accent</span>
        <span className="swatches" role="radiogroup" aria-label="Accent">
          {accents.map((hue) => (
            <button
              key={String(hue)}
              role="radio"
              aria-checked={prefs.accent === hue}
              aria-label={hue === null ? 'No accent' : `Accent ${hue}`}
              style={{ background: hue === null ? 'var(--ink)' : `hsl(${hue} 55% 48%)` }}
              onClick={() => set({ accent: hue })}
            />
          ))}
        </span>
      </div>
      {seg(
        'The list',
        prefs.list,
        [
          ['auto', 'Out of the way on pages'],
          ['shown', 'Always shown'],
          ['hidden', 'Only at the edge'],
        ],
        (v) => set({ list: v }),
      )}
      {seg(
        "Teammates' cursors",
        prefs.seeCursors === false ? 'hide' : 'show',
        [
          ['show', 'Show'],
          ['hide', 'Hide'],
        ],
        (v) => set({ seeCursors: v === 'show' }),
      )}
      {seg(
        'Share my cursor',
        prefs.shareCursor === false ? 'off' : 'on',
        [
          ['on', 'On'],
          ['off', 'Off'],
        ],
        (v) => set({ shareCursor: v === 'on' }),
      )}
      <DeviceLink />
      <SignInEmail />
      <Backups />
      <div className="setting">
        <span>Your AI</span>
        <button className="plain" onClick={() => setUi({ dialog: 'ai' })}>
          Keys your agents run on, and what they spend
        </button>
      </div>
      <div className="setting">
        <span>Connections</span>
        <button className="plain" onClick={() => setUi({ dialog: 'connections' })}>
          Sheets, GitHub and outside agents
        </button>
      </div>
      <div className="setting">
        <span>Shortcuts</span>
        <button className="plain" onClick={() => setUi({ dialog: 'shortcuts' })}>
          See them all
        </button>
      </div>
      <div className="setting">
        <span>My data</span>
        <a className="plain" href="/api/me/export" download>
          Download
        </a>
      </div>
      <DeleteMyData />
      <p className="dialog-note">
        Saved in this browser.{' '}
        {s.runtime.id === 'none'
          ? 'Agents are not connected on this server yet: it needs an OpenAI key.'
          : `Without a key of their own, agents answer with this site's ${s.runtime.model || s.runtime.label}${s.runtime.fallback ? `, or ${s.runtime.fallback} when OpenAI is unavailable` : ''}.`}
      </p>
    </Dialog>
  );
}

/** Pasting text in from somewhere else: a transcript, an email, notes. */
export function PasteText() {
  const { space, setUi, run, open } = useWorkspace();
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const save = async () => {
    const { parseText } = await import('../features/import/parse.ts');
    const parsed = parseText(`${title.trim() || 'Pasted text'}.txt`, text)!;
    const made = await run(() =>
      api<{ id: string }>('/resources', {
        body: {
          spaceId: space.id,
          kind: 'doc',
          title: parsed.title,
          body: parsed.body,
          source: { name: 'Pasted text', type: parsed.type },
        },
      }),
    );
    if (made) {
      setUi({ dialog: null });
      open({ type: 'page', id: made.id });
    }
  };
  return (
    <Dialog title="Paste text" wide>
      <input
        value={title}
        placeholder="Title, like Customer call, May 20"
        aria-label="Title"
        onChange={(e) => setTitle(e.target.value)}
      />
      <textarea
        autoFocus
        rows={10}
        value={text}
        placeholder="A transcript, an email thread or notes"
        aria-label="Text"
        onChange={(e) => setText(e.target.value)}
      />
      <div className="dialog-foot">
        <span />
        <button className="primary" disabled={!text.trim()} onClick={() => void save()}>
          Add page
        </button>
      </div>
    </Dialog>
  );
}

function copy(text: string, notify: (t: string) => void, what: string) {
  void navigator.clipboard?.writeText(text).then(
    () => notify(`${what} copied.`),
    () => notify('Copy did not work here. Select the link and copy it.'),
  );
}

/**
 * The address a sign-in link can be emailed to if this device is lost: the Google one, or one
 * confirmed here. Hidden when this server cannot send email.
 */
function SignInEmail() {
  const { notify } = useWorkspace();
  type Emails = { available: boolean; emails: { email: string; from: 'google' | 'confirmed' }[] };
  const [state, setState] = useState<Emails | null>(null);
  const [email, setEmail] = useState('');
  const [sentTo, setSentTo] = useState('');
  const load = () => api<Emails>('/me/emails').then(setState, () => setState(null));
  useEffect(() => {
    void load();
  }, []);
  if (!state?.available) return null;
  const confirmed = state.emails.find((e) => e.from === 'confirmed');
  const google = state.emails.find((e) => e.from === 'google');
  return (
    <div className="setting stack">
      <span>Email for signing in</span>
      {state.emails.length > 0 && (
        <small>
          If you lose this device, ask for a sign-in link at{' '}
          {state.emails.map((e, i) => (
            <span key={e.email}>
              {i > 0 && ' or '}
              <b>{e.email}</b>
              {e.from === 'google' && ' (Google)'}
            </span>
          ))}{' '}
          on the sign-in page.
        </small>
      )}
      {sentTo ? (
        <small role="status">
          Open the link we sent to <b>{sentTo}</b> to confirm it. It works once, for 15 minutes.
        </small>
      ) : (
        <form
          className="link-out"
          onSubmit={(e) => {
            e.preventDefault();
            void api<{ email: string }>('/me/emails', { body: { email } }).then(
              (r) => {
                setSentTo(r.email);
                setEmail('');
              },
              (err) => notify((err as Error).message),
            );
          }}
        >
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder={confirmed || google ? 'Use another address' : 'you@example.com'}
            aria-label="Email for signing in"
            autoComplete="email"
          />
          <button className="primary" type="submit" disabled={!email.trim()}>
            Confirm
          </button>
        </form>
      )}
      {confirmed && (
        <button
          className="plain"
          onClick={() =>
            void api('/me/emails', { method: 'DELETE' }).then(
              () => load(),
              (e) => notify((e as Error).message),
            )
          }
        >
          Stop using {confirmed.email}
        </button>
      )}
    </div>
  );
}

/** A link to sign in as yourself on another device. One use, fifteen minutes. */
function DeviceLink() {
  const { notify } = useWorkspace();
  const [link, setLink] = useState('');
  return (
    <div className="setting stack">
      <span>Sign in on another device</span>
      {link ? (
        <span className="link-out">
          <input
            readOnly
            value={link}
            aria-label="Sign-in link"
            onFocus={(e) => e.target.select()}
          />
          <button className="primary" onClick={() => copy(link, notify, 'Sign-in link')}>
            <Copy size={13} /> Copy
          </button>
        </span>
      ) : (
        <button
          className="plain"
          onClick={() =>
            void api<{ token: string }>('/signin-links', { body: {} }).then(
              (r) => setLink(`${location.origin}/?signin=${r.token}`),
              (e) => notify((e as Error).message),
            )
          }
        >
          <Link2 size={13} /> Make a sign-in link
        </button>
      )}
      <small>Works once, for 15 minutes. Anyone with it can sign in as you.</small>
    </div>
  );
}
