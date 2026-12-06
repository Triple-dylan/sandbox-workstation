import { useEffect, useRef, useState } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import { KindIcon } from '../app/util.tsx';
import { useWorkspace } from '../app/workspace.tsx';
import { api } from '../data/client.ts';
import { nameStyle } from '../features/agents/Character.tsx';
import { formatExtensions } from '../features/format/extensions.ts';
import { FormatBar, SlashMenu } from '../features/format/FormatBar.tsx';
import Placeholder from '@tiptap/extension-placeholder';
import { InitiativeList } from '../features/plan/Initiatives.tsx';
import { TaskBoard, TaskTools } from '../features/plan/Board.tsx';
import { STATUS_NAMES } from '../features/plan/Plan.tsx';
import { TaskCalendar } from '../features/plan/TaskCalendar.tsx';
import { TaskList } from '../features/plan/TaskList.tsx';
import { useTaskPrefs } from '../features/plan/tasks.ts';
import type { Id, Resource } from '../../shared/types.ts';

/**
 * A project manager page: what the project is for, the space's initiatives, the project's own
 * tasks on a board (columns by status, owner or initiative), and the goals set on the space's
 * other pages. The tasks are this page's goals, so an agent reads and suggests them the same way.
 */
export function ProjectPage({ page }: { page: Resource }) {
  const { s, space, user, open, resource } = useWorkspace();
  const tasks = s.goals.filter((g) => g.resourceId === page.id);
  const elsewhere = s.goals.filter(
    (g) => g.spaceId === page.spaceId && g.resourceId && g.resourceId !== page.id,
  );
  const initiatives = s.initiatives.filter((i) => i.spaceId === page.spaceId);
  const view = useTaskPrefs(page.id);
  const [openId, setOpenId] = useState<Id | null>(null);
  const done = tasks.filter((t) => t.done).length;
  // Escape closes an open task in any view, unless a menu is open over it.
  useEffect(() => {
    if (!openId) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('[role="menu"]')) setOpenId(null);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [openId]);

  // Goals on other pages, grouped by the initiative they serve; open ones first.
  const groups = [
    ...initiatives.map((i) => ({ id: i.id, title: i.title })),
    { id: '', title: 'Not tied to an initiative' },
  ]
    .map((group) => ({
      ...group,
      goals: elsewhere
        .filter((g) => (g.initiativeId ?? '') === group.id)
        .sort((a, b) => Number(a.done) - Number(b.done)),
    }))
    .filter((group) => group.goals.length);

  return (
    <div className="project-page">
      <div className="project-inner">
        <ProjectAbout page={page} />

        <section aria-label="Initiatives">
          <h2>
            Initiatives <small>for everyone in {space.name}</small>
          </h2>
          <InitiativeList spaceId={page.spaceId} />
        </section>

        <section aria-label="Tasks">
          <h2>
            Tasks{' '}
            <small>
              {done} of {tasks.length} done
            </small>
            {tasks.length > 0 && (
              <span
                className="task-progress"
                role="progressbar"
                aria-label="Tasks done"
                aria-valuenow={Math.round((done / tasks.length) * 100)}
              >
                <span style={{ width: `${(done / tasks.length) * 100}%` }} />
              </span>
            )}
          </h2>
          <TaskTools page={page} {...view} />
          {view.prefs.view === 'list' ? (
            <TaskList page={page} prefs={view.prefs} openId={openId} setOpenId={setOpenId} />
          ) : view.prefs.view === 'calendar' ? (
            <TaskCalendar page={page} prefs={view.prefs} openId={openId} setOpenId={setOpenId} />
          ) : (
            <TaskBoard page={page} prefs={view.prefs} openId={openId} setOpenId={setOpenId} />
          )}
        </section>

        <section aria-label="Goals on other pages">
          <h2>
            Goals on other pages <small>that you can open</small>
          </h2>
          {groups.length === 0 ? (
            <p className="card-empty">
              None yet. Any page can have goals: open it and use its Goals button.
            </p>
          ) : (
            groups.map((group) => (
              <div key={group.id || 'none'} className="across">
                <h3>{group.title}</h3>
                <ul>
                  {group.goals.map((g) => {
                    const on = resource(g.resourceId!);
                    return (
                      <li key={g.id} className={g.done ? 'done' : ''}>
                        <span className={`goal-status is-${g.status}`}>
                          {STATUS_NAMES[g.status]}
                        </span>
                        <span className="across-title">{g.title}</span>
                        {on && (
                          <button
                            className="across-page"
                            title="Open beside this one"
                            onClick={() => open({ type: 'page', id: on.id }, true)}
                          >
                            <KindIcon kind={on.kind} size={12} /> {on.title}
                          </button>
                        )}
                        {g.ownerId && (
                          <small style={nameStyle(user(g.ownerId)?.color)}>
                            {user(g.ownerId)?.name}
                          </small>
                        )}
                        {g.due && <small>{g.due}</small>}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))
          )}
        </section>
      </div>
    </div>
  );
}

/**
 * What the project is for: formatted like a document, with the short toolbar while you write.
 * Saves as Markdown when you click away; a teammate's change shows unless you are writing.
 */
function ProjectAbout({ page }: { page: Resource }) {
  const { run } = useWorkspace();
  const sent = useRef(page.body);
  const [editing, setEditing] = useState(false);
  const editor = useEditor({
    extensions: formatExtensions({
      extra: [
        Placeholder.configure({
          placeholder: 'What this project is for, and what done looks like',
        }),
      ],
    }),
    content: page.body,
    editorProps: {
      attributes: {
        'aria-label': 'What this project is for',
        role: 'textbox',
        'aria-multiline': 'true',
      },
    },
    onFocus: () => setEditing(true),
    onBlur: ({ editor, event }) => {
      // Choosing from the toolbar or one of its menus keeps you writing.
      const to = event.relatedTarget as HTMLElement | null;
      if (to?.closest('.project-format, .format-menu')) return;
      setEditing(false);
      const next = (editor.storage.markdown as { getMarkdown: () => string }).getMarkdown();
      if (next === sent.current) return;
      sent.current = next;
      void run(() => api(`/resources/${page.id}`, { method: 'PATCH', body: { body: next } }));
    },
  });
  useEffect(() => {
    if (!editor || editor.isDestroyed || page.body === sent.current || editor.isFocused) return;
    sent.current = page.body;
    editor.commands.setContent(page.body, false);
  }, [page.body, editor]);
  return (
    <div className="project-about">
      {editor && editing && (
        <div className="project-format doc-tools" role="toolbar" aria-label="Text formatting">
          <FormatBar editor={editor} compact />
        </div>
      )}
      <EditorContent editor={editor} className="markdown" />
      {editor && <SlashMenu editor={editor} />}
    </div>
  );
}
