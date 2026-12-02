import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { ApiError, isSuggested, SandboxClient, type Page, type PageInfo } from './client.ts';
import {
  formatFile,
  freePath,
  freeSlugPath,
  frontFields,
  headerFor,
  mergeFields,
  moveFile,
  nameFor,
  normal,
  parseFile,
  readText,
  removeFile,
  replaceFront,
  sameFields,
  scan,
  slugFor,
  titleFromPath,
  withFields,
  writeText,
  type Fields,
} from './files.ts';
import { hasConflict, merge } from './merge.ts';

/**
 * Two-way sync between a folder of Markdown files (a knowledge base like Mimir's Well, a repo's
 * docs, an agent's memory folder) and a Sandbox workspace, or one folder in it.
 *
 * It runs beside the files and talks to Sandbox through the outside-agent API as an agent seat, so
 * it reads and writes exactly what that seat may: its edits carry the seat's name, and until the
 * seat's owner gives it edit access they arrive as suggestions a person accepts. Folders map to
 * folders and docs to `.md` files. Sheets, decks and canvases stay in Sandbox.
 *
 * Each run compares both sides with what they were at the last sync, kept in `.sandbox/state.json`
 * beside the files: a side that changed alone wins, and a doc changed on both sides is merged line
 * by line. When the same lines changed on both sides the file gets conflict markers and is left
 * alone until someone settles them. Nothing is overwritten that the sync hasn't seen.
 */

export type Config = {
  /** The Sandbox server, like https://sandbox.example. */
  url: string;
  spaceId: string;
  /** The Sandbox folder the files mirror; null for the whole workspace. */
  folderId: string | null;
  /** Docs made from new files: shared with the workspace, or private to the seat. */
  visibility: 'space' | 'private';
  /** Paths (files or folders, relative, with `/`) the sync leaves alone. */
  ignore?: string[];
  /**
   * How files made from new Sandbox pages are named: after the title ("Gift ideas.md", the
   * default), or as a slug unique across the whole folder ("gift-ideas.md"), for knowledge bases
   * that link by file name.
   */
  names?: 'title' | 'slug';
  /**
   * Front matter (the lines between `---`, without them) put on files made from new Sandbox
   * pages, for knowledge bases that require a header. `{title}` and `{date}` (YYYY-MM-DD) are
   * filled in.
   */
  header?: string;
  /**
   * Keep each file's front matter as the page's fields in Sandbox, editable on either side, and
   * its file name as the name other pages link to it by (`[[name]]`). Off unless set.
   */
  fields?: boolean;
};

type Entry = {
  path: string;
  title: string;
  /** The doc's text at the last sync, as Sandbox holds it: the base for merging. */
  base: string;
  updatedAt: string;
  parentId: string | null;
  /** Front matter kept in the file only. */
  front: string;
  /** Whether the file carries the title as its first heading. */
  h1: boolean;
  /** An edit sent as a suggestion, waiting for a person. */
  suggestion?: string;
  /** The text of a declined suggestion, so it isn't sent again unchanged. */
  declined?: string;
  /** Where the file was before it was moved on disk, until the move reaches Sandbox. */
  movedFrom?: string;
  /** The page's fields at the last sync (with `fields` on): the base for merging them. */
  fields?: Fields;
  /** The link name Sandbox has for it: the file's name without `.md`. */
  name?: string;
  /** Fields and name Sandbox refused, so they aren't sent again unchanged. */
  fieldsHeld?: string;
};
type Pending = { suggestionId: string; body: string; declined?: boolean };
type State = {
  version: 1;
  /** Folder id to its directory, relative, '' for the top. */
  folders: Record<string, string>;
  pages: Record<string, Entry>;
  /** New files sent as suggestions, by path, until a person accepts or declines them. */
  pending: Record<string, Pending>;
  /** How many pages that aren't docs were left in Sandbox last time. */
  others?: number;
};

export type Report = {
  pulled: string[];
  pushed: string[];
  created: string[];
  suggested: string[];
  removed: string[];
  archived: string[];
  moved: string[];
  conflicts: string[];
  notes: string[];
};

export const CONFIG_DIR = '.sandbox';
const configPath = (root: string) => join(root, CONFIG_DIR, 'sync.json');
const statePath = (root: string) => join(root, CONFIG_DIR, 'state.json');

export async function readConfig(root: string): Promise<Config> {
  let raw: string;
  try {
    raw = await readFile(configPath(root), 'utf8');
  } catch {
    throw new Error(`No sync set up in ${root}. Run "init" there first.`);
  }
  const config = JSON.parse(raw) as Config;
  if (!config.url || !config.spaceId) throw new Error(`${configPath(root)} needs url and spaceId.`);
  return {
    url: config.url,
    spaceId: config.spaceId,
    folderId: config.folderId ?? null,
    visibility: config.visibility === 'private' ? 'private' : 'space',
    ignore: Array.isArray(config.ignore) ? config.ignore.map(String) : [],
    names: config.names === 'slug' ? 'slug' : 'title',
    header: typeof config.header === 'string' ? config.header : '',
    ...(config.fields === true ? { fields: true } : {}),
  };
}

/** What .sandbox/sync.json holds as it stands, even half filled in; null when there's none. */
export async function readConfigFile(root: string): Promise<Partial<Config> | null> {
  try {
    return JSON.parse(await readFile(configPath(root), 'utf8')) as Partial<Config>;
  } catch {
    return null;
  }
}

export async function writeConfig(root: string, config: Config) {
  await mkdir(join(root, CONFIG_DIR), { recursive: true });
  await writeFile(configPath(root), JSON.stringify(config, null, 2) + '\n');
}

async function readState(root: string): Promise<State> {
  try {
    const state = JSON.parse(await readFile(statePath(root), 'utf8')) as State;
    return {
      version: 1,
      folders: state.folders ?? {},
      pages: state.pages ?? {},
      pending: state.pending ?? {},
      others: state.others ?? 0,
    };
  } catch {
    return { version: 1, folders: {}, pages: {}, pending: {} };
  }
}

async function writeState(root: string, state: State) {
  await mkdir(join(root, CONFIG_DIR), { recursive: true });
  // Written whole and then moved into place, so a run cut short never leaves half a file.
  const temp = statePath(root) + '.tmp';
  const sorted = {
    version: 1,
    folders: Object.fromEntries(Object.entries(state.folders).sort()),
    pages: Object.fromEntries(
      Object.entries(state.pages).sort(([, a], [, b]) => a.path.localeCompare(b.path)),
    ),
    pending: Object.fromEntries(Object.entries(state.pending).sort()),
    others: state.others ?? 0,
  };
  await writeFile(temp, JSON.stringify(sorted, null, 2) + '\n');
  await rename(temp, statePath(root));
}

const dirOf = (path: string) => {
  const dir = posix.dirname(path);
  return dir === '.' ? '' : dir;
};
const stem = (path: string) => posix.basename(path).replace(/\.md$/i, '');
const conflictCopy = (path: string) => path.replace(/\.md$/i, '') + '.sandbox.md';

export async function syncOnce(
  root: string,
  token: string,
  options: { client?: SandboxClient } = {},
): Promise<Report> {
  const config = await readConfig(root);
  const client = options.client ?? new SandboxClient(config.url, token);
  const state = await readState(root);
  const report: Report = {
    pulled: [],
    pushed: [],
    created: [],
    suggested: [],
    removed: [],
    archived: [],
    moved: [],
    conflicts: [],
    notes: [],
  };
  const save = () => writeState(root, state);
  const top = config.folderId;

  // Folders: the ones under the synced folder, each with the directory it maps to.
  const allFolders = await client.folders(config.spaceId);
  const byId = new Map(allFolders.map((f) => [f.id, f]));
  if (top && !byId.has(top))
    throw new Error('The synced folder is gone, or this agent can no longer see it.');
  const dirs = new Map<string | null, string>([[top, '']]);
  const placing = (id: string): string | null => {
    if (dirs.has(id)) return dirs.get(id)!;
    const folder = byId.get(id);
    if (!folder) return null;
    const parentDir =
      folder.parentId === top ? '' : folder.parentId ? placing(folder.parentId) : null;
    if (parentDir === null) return null;
    // Two folders of the same name side by side get "(2)", in a steady order.
    const siblings = allFolders
      .filter(
        (f) =>
          f.parentId === folder.parentId &&
          nameFor(f.title).toLowerCase() === nameFor(folder.title).toLowerCase(),
      )
      .map((f) => f.id)
      .sort();
    const n = siblings.indexOf(folder.id) + 1;
    const dir = posix.join(
      parentDir,
      n > 1 ? `${nameFor(folder.title)} (${n})` : nameFor(folder.title),
    );
    dirs.set(id, dir);
    return dir;
  };
  for (const folder of allFolders) if (folder.id !== top) placing(folder.id);
  const inScope = (parentId: string | null) => dirs.has(parentId);

  // A folder renamed or moved in Sandbox renames its directory, files and all.
  for (const [id, dir] of dirs) {
    if (id === null || id === top) continue;
    const before = state.folders[id];
    if (
      before !== undefined &&
      before !== dir &&
      existsSync(join(root, before)) &&
      !existsSync(join(root, dir))
    ) {
      await mkdir(join(root, dirOf(dir)), { recursive: true });
      await rename(join(root, before), join(root, dir));
      for (const entry of Object.values(state.pages))
        if (entry.path.startsWith(before + '/')) entry.path = dir + entry.path.slice(before.length);
      report.moved.push(`${before}/ → ${dir}/`);
    }
  }
  state.folders = Object.fromEntries(
    [...dirs].filter(([id]) => id !== null && id !== top),
  ) as Record<string, string>;
  const folderForDir = new Map([...dirs].map(([id, dir]) => [dir.toLowerCase(), id]));
  // The folder for a directory, made in Sandbox when it doesn't exist yet.
  const ensureFolder = async (dir: string): Promise<string | null> => {
    if (folderForDir.has(dir.toLowerCase())) return folderForDir.get(dir.toLowerCase())!;
    const parent = await ensureFolder(dirOf(dir));
    try {
      const made = await client.createFolder(config.spaceId, posix.basename(dir), parent);
      folderForDir.set(dir.toLowerCase(), made.id);
      dirs.set(made.id, dir);
      state.folders[made.id] = dir;
      return made.id;
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 403) throw error;
      report.notes.push(
        `Couldn't make the folder ${dir} in Sandbox without edit access, so its pages go in ${dirs.get(parent) || 'the top'}.`,
      );
      folderForDir.set(dir.toLowerCase(), parent);
      return parent;
    }
  };

  // Pages: docs in the synced folders. Other kinds stay in Sandbox.
  const listing = await client.pages(config.spaceId);
  const remote = new Map<string, PageInfo>();
  let others = 0;
  for (const page of listing) {
    if (!inScope(page.parentId)) continue;
    if (page.kind === 'doc') remote.set(page.id, page);
    else others++;
  }
  // Said once, and again only when the number changes.
  if (others !== (state.others ?? 0) && others)
    report.notes.push(
      `${others} sheet${others === 1 ? '' : 's'}, deck${others === 1 ? '' : 's'} or canvas${others === 1 ? '' : 'es'} in the synced folders stay in Sandbox only.`,
    );
  state.others = others;
  const fetched = new Map<string, Page>();
  const fetchPage = async (id: string) => {
    if (!fetched.has(id)) fetched.set(id, await client.page(id));
    return fetched.get(id)!;
  };

  // Files on disk.
  const files = new Map<string, string>();
  for (const path of await scan(root, config.ignore ?? []))
    files.set(path, (await readText(root, path)) ?? '');
  const taken = new Set([...files.keys()].map((p) => p.toLowerCase()));
  const tracked = () => new Set(Object.values(state.pages).map((e) => e.path));

  // New files sent as suggestions: linked to their page once a person accepts.
  for (const [path, pending] of Object.entries(state.pending)) {
    const text = files.get(path);
    if (text === undefined) {
      delete state.pending[path];
      continue;
    }
    const parsed = parseFile(text);
    if (pending.declined) {
      if (parsed.body !== pending.body) delete state.pending[path];
      continue;
    }
    const answer = await client.suggestion(pending.suggestionId);
    if (answer.status === 'approved' && answer.pageId) {
      const page = await fetchPage(answer.pageId);
      state.pages[page.id] = {
        path,
        title: page.title,
        base: normal(page.body),
        updatedAt: page.updatedAt,
        parentId: page.parentId,
        front: parsed.front,
        h1: parsed.title !== null,
      };
      delete state.pending[path];
    } else if (answer.status === 'declined') pending.declined = true;
  }

  // Files moved or renamed on disk: a tracked file that is gone, and an untracked one with its text.
  {
    const known = tracked();
    const loose = [...files.keys()].filter((p) => !known.has(p) && !state.pending[p]);
    for (const entry of Object.values(state.pages)) {
      if (files.has(entry.path)) continue;
      const found = loose.find((p) => parseFile(files.get(p)!).body === entry.base);
      if (!found) continue;
      loose.splice(loose.indexOf(found), 1);
      entry.movedFrom = entry.movedFrom ?? entry.path;
      entry.path = found;
    }
  }

  // A new file and a new page with the same title in the same folder are the same doc, first time
  // round: linked rather than doubled. Different text is then merged like any other change.
  {
    const known = tracked();
    const knownIds = new Set(Object.keys(state.pages));
    for (const [path, text] of files) {
      if (known.has(path) || state.pending[path]) continue;
      const parsed = parseFile(text);
      const title = (parsed.title ?? titleFromPath(path)).toLowerCase();
      const dir = dirOf(path).toLowerCase();
      const match = [...remote.values()].find(
        (p) =>
          !knownIds.has(p.id) &&
          p.title.toLowerCase() === title &&
          (dirs.get(p.parentId) ?? '').toLowerCase() === dir,
      );
      if (!match) continue;
      const page = await fetchPage(match.id);
      const same = normal(page.body) === parsed.body;
      state.pages[match.id] = {
        path,
        title: page.title,
        base: same ? parsed.body : '',
        updatedAt: same ? page.updatedAt : '',
        parentId: page.parentId,
        front: parsed.front,
        h1: parsed.title !== null,
      };
      knownIds.add(match.id);
    }
  }

  // Writes a doc's file from Sandbox, keeping the file's front matter and heading.
  const writeFrom = async (entry: Entry, page: Page, body = page.body) => {
    let text: string;
    if (entry.h1) text = formatFile(entry.front, page.title, body);
    else text = formatFile(entry.front, null, body);
    await writeText(root, entry.path, text);
    files.set(entry.path, text);
    entry.base = normal(page.body);
    entry.title = page.title;
    entry.updatedAt = page.updatedAt;
    entry.parentId = page.parentId;
  };

  // Sends the file's text (and title) to Sandbox as an edit made from the copy at `base`.
  const push = async (
    id: string,
    entry: Entry,
    body: string,
    title: string,
    baseUpdatedAt: string,
    retry = true,
  ): Promise<void> => {
    if (entry.suggestion) {
      const answer = await client.suggestion(entry.suggestion);
      if (answer.status === 'waiting') {
        report.suggested.push(`${entry.path} (still waiting for a person)`);
        return;
      }
      if (answer.status === 'declined') entry.declined = body;
      delete entry.suggestion;
      if (answer.status === 'approved') return; // Sandbox now holds it; the next run catches up.
    }
    if (entry.declined !== undefined) {
      if (entry.declined === body) return;
      delete entry.declined;
    }
    const patch: { body?: string; title?: string; baseUpdatedAt: string } = { baseUpdatedAt };
    if (body !== entry.base) patch.body = body;
    if (title !== entry.title) patch.title = title;
    if (patch.body === undefined && patch.title === undefined) return;
    let result;
    try {
      result = await client.editPage(id, patch);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && retry) {
        const now = error.data.page as Page;
        fetched.set(id, now);
        return reconcile(id, entry, { body, title }, now, false);
      }
      if (!(error instanceof ApiError) || ![400, 403].includes(error.status)) throw error;
      // Renaming needs edit access, but the text can still go as a suggestion.
      const retitled = error.status === 403 && /edit access/.test(error.message);
      if (retitled && patch.title !== undefined && patch.body !== undefined) {
        report.notes.push(`${entry.path}: renaming needs edit access, so only its text was sent.`);
        delete patch.title;
        try {
          result = await client.editPage(id, patch);
        } catch (again) {
          if (!(again instanceof ApiError) || ![400, 403].includes(again.status)) throw again;
          error = again;
        }
      }
      if (!result) {
        // Refused (a page Sandbox keeps, like a workspace's About page): not sent again unchanged.
        report.notes.push(`${entry.path}: ${(error as Error).message}`);
        entry.declined = body;
        await save();
        return;
      }
    }
    if (isSuggested(result)) {
      entry.suggestion = result.suggestionId;
      report.suggested.push(entry.path);
    } else {
      const page = result as Page;
      entry.base = normal(page.body);
      entry.title = page.title;
      entry.updatedAt = page.updatedAt;
      entry.parentId = page.parentId;
      report.pushed.push(entry.path);
    }
    await save();
  };

  // A doc changed on both sides: merged, written to the file and sent back, or left with markers.
  const reconcile = async (
    id: string,
    entry: Entry,
    local: { body: string; title: string },
    page: Page,
    retry: boolean,
  ): Promise<void> => {
    const theirs = normal(page.body);
    const title =
      local.title !== entry.title && page.title === entry.title ? local.title : page.title;
    if (local.title !== entry.title && page.title !== entry.title && local.title !== page.title)
      report.notes.push(`${entry.path}: renamed on both sides; Sandbox's "${page.title}" kept.`);
    if (local.body === theirs) {
      await writeFrom(entry, page, local.body);
      if (title !== page.title) await push(id, entry, theirs, title, page.updatedAt, retry);
      return;
    }
    const merged = merge(local.body, entry.base, theirs);
    if (!merged) {
      // No git to merge with: Sandbox's version goes beside the file for a person to compare.
      const copy = conflictCopy(entry.path);
      await writeText(root, copy, formatFile(entry.front, page.title, page.body));
      entry.base = theirs;
      entry.updatedAt = page.updatedAt;
      entry.title = page.title;
      report.conflicts.push(
        `${entry.path} (Sandbox's version is in ${copy}; delete it once the file is right)`,
      );
      return;
    }
    if (!merged.clean) {
      const text = formatFile(entry.front, entry.h1 ? title : null, merged.text);
      await writeText(root, entry.path, text);
      files.set(entry.path, text);
      entry.base = theirs;
      entry.updatedAt = page.updatedAt;
      entry.title = page.title;
      report.conflicts.push(entry.path);
      return;
    }
    const body = normal(merged.text);
    const text = formatFile(entry.front, entry.h1 ? title : null, body);
    await writeText(root, entry.path, text);
    files.set(entry.path, text);
    entry.base = theirs;
    entry.updatedAt = page.updatedAt;
    entry.title = page.title;
    report.pulled.push(entry.path);
    await push(id, entry, body, title, page.updatedAt, retry);
  };

  // Every doc the sync already knows.
  for (const [id, entry] of Object.entries(state.pages)) {
    const info = remote.get(id);
    const text = files.get(entry.path);
    if (!info) {
      // Gone from Sandbox (deleted, archived, moved out of the folder or no longer shared).
      delete state.pages[id];
      if (text === undefined) continue;
      const parsed = parseFile(text);
      if (parsed.body === entry.base && (parsed.title ?? entry.title) === entry.title) {
        await removeFile(root, entry.path);
        files.delete(entry.path);
        report.removed.push(entry.path);
      } else
        report.notes.push(
          `${entry.path} was removed in Sandbox after you changed it, so it goes back as a new doc.`,
        );
      continue;
    }
    if (text === undefined) {
      // Deleted on disk: archived in Sandbox (it stays in Sandbox's archive), unless it changed there.
      if (info.updatedAt === entry.updatedAt) {
        try {
          await client.editPage(id, { archived: true, baseUpdatedAt: entry.updatedAt });
          delete state.pages[id];
          remote.delete(id);
          report.archived.push(entry.path);
          await save();
          continue;
        } catch (error) {
          if (!(error instanceof ApiError) || ![403, 409].includes(error.status)) throw error;
          if (error.status === 403)
            report.notes.push(
              `${entry.path}: deleting it here doesn't archive it without edit access, so it comes back.`,
            );
        }
      }
      const page = await fetchPage(id);
      taken.add(entry.path.toLowerCase());
      await writeFrom(entry, page);
      report.pulled.push(entry.path);
      continue;
    }
    if (hasConflict(text) || existsSync(join(root, conflictCopy(entry.path)))) {
      report.conflicts.push(`${entry.path} (still to settle)`);
      continue;
    }
    const parsed = parseFile(text);
    entry.front = parsed.front;
    entry.h1 = parsed.title !== null;
    const local = { body: parsed.body, title: parsed.title ?? entry.title };
    const localChanged = local.body !== entry.base || local.title !== entry.title;

    // Moves: on disk, the page follows into the folder for the new directory; in Sandbox, the file
    // follows into the new folder's directory.
    if (entry.movedFrom) {
      const from = entry.movedFrom;
      delete entry.movedFrom;
      if (dirOf(from).toLowerCase() !== dirOf(entry.path).toLowerCase()) {
        const into = await ensureFolder(dirOf(entry.path));
        if (into !== info.parentId) {
          try {
            const moved = (await client.editPage(id, { parentId: into })) as Page;
            entry.parentId = moved.parentId;
            if (info.updatedAt === entry.updatedAt) entry.updatedAt = moved.updatedAt;
            info.updatedAt = moved.updatedAt;
            info.parentId = moved.parentId;
          } catch (error) {
            if (!(error instanceof ApiError) || error.status !== 403) throw error;
            report.notes.push(`${entry.path}: moving it in Sandbox needs edit access.`);
          }
        }
      }
      report.moved.push(`${from} → ${entry.path}`);
    } else if (info.parentId !== entry.parentId) {
      const to = freePath(dirs.get(info.parentId) ?? '', stem(entry.path), taken);
      await moveFile(root, entry.path, to);
      files.set(to, text);
      files.delete(entry.path);
      report.moved.push(`${entry.path} → ${to}`);
      entry.path = to;
      entry.parentId = info.parentId;
    }

    if (info.updatedAt === entry.updatedAt) {
      if (localChanged) await push(id, entry, local.body, local.title, info.updatedAt);
      continue;
    }
    const page = await fetchPage(id);
    const remoteChanged = normal(page.body) !== entry.base || page.title !== entry.title;
    if (!remoteChanged) {
      entry.updatedAt = page.updatedAt;
      if (localChanged) await push(id, entry, local.body, local.title, page.updatedAt);
      continue;
    }
    if (!localChanged) {
      await writeFrom(entry, page);
      report.pulled.push(entry.path);
      continue;
    }
    await reconcile(id, entry, local, page, true);
  }
  await save();

  // New files: new docs in the folder for their directory.
  {
    const known = tracked();
    for (const [path, text] of files) {
      if (known.has(path) || state.pending[path]) continue;
      if (hasConflict(text)) {
        report.conflicts.push(`${path} (still to settle)`);
        continue;
      }
      const parsed = parseFile(text);
      const title = parsed.title ?? titleFromPath(path);
      const parentId = await ensureFolder(dirOf(path));
      const fields = config.fields ? frontFields(parsed.front) : null;
      let result;
      try {
        result = await client.createDoc(config.spaceId, {
          title,
          body: parsed.body,
          visibility: config.visibility,
          parentId,
          ...(config.fields ? { name: stem(path) } : {}),
          ...(fields ? { fields } : {}),
        });
      } catch (error) {
        if (!(error instanceof ApiError) || error.status >= 500) throw error;
        report.notes.push(`${path}: ${error.message}`);
        continue;
      }
      if (isSuggested(result)) {
        state.pending[path] = { suggestionId: result.suggestionId, body: parsed.body };
        report.suggested.push(path);
      } else {
        state.pages[result.id] = {
          path,
          title: result.title,
          base: normal(result.body),
          updatedAt: result.updatedAt,
          parentId: result.parentId,
          front: parsed.front,
          h1: parsed.title !== null,
          ...(config.fields
            ? { name: result.name ?? stem(path), fields: result.fields ?? [] }
            : {}),
        };
        report.created.push(path);
      }
      await save();
    }
  }

  // New pages in Sandbox: new files, titled by their first heading.
  for (const [id, info] of remote) {
    if (state.pages[id]) continue;
    const page = await fetchPage(id);
    const dir = dirs.get(info.parentId) ?? '';
    const path =
      config.names === 'slug'
        ? freeSlugPath(dir, slugFor(page.title), taken)
        : freePath(dir, nameFor(page.title), taken);
    const firstLine = normal(page.body).split('\n')[0]?.trim();
    const entry: Entry = {
      path,
      title: page.title,
      base: normal(page.body),
      updatedAt: page.updatedAt,
      parentId: page.parentId,
      front: headerFor(config.header ?? '', page.title),
      // A doc that already opens with its own title as a heading isn't given a second one.
      h1: firstLine !== `# ${page.title}`,
    };
    state.pages[id] = entry;
    await writeFrom(entry, page);
    report.pulled.push(path);
  }
  await save();

  // Fields and link names: front matter and Sandbox's fields merged name by name, and each page
  // known by its file's name.
  if (config.fields)
    for (const [id, entry] of Object.entries(state.pages)) {
      const info = remote.get(id);
      const text = files.get(entry.path);
      if (!info || text === undefined || entry.suggestion || hasConflict(text)) continue;
      if (existsSync(join(root, conflictCopy(entry.path)))) continue;
      const front = parseFile(text).front;
      const mine = frontFields(front);
      const theirs = info.fields ?? [];
      const { merged, clash } = mine
        ? mergeFields(entry.fields ?? [], mine, theirs)
        : { merged: theirs, clash: [] };
      if (clash.length)
        report.notes.push(
          `${entry.path}: ${clash.join(', ')} changed on both sides; Sandbox's kept.`,
        );
      if (mine && !sameFields(merged, mine)) {
        const next = withFields(front, merged);
        const updated = replaceFront(text, next);
        await writeText(root, entry.path, updated);
        files.set(entry.path, updated);
        entry.front = next;
        if (!report.pulled.includes(entry.path)) report.pulled.push(entry.path);
      }
      const name = stem(entry.path);
      const send = !sameFields(merged, theirs) || name !== (info.name ?? '');
      const held = JSON.stringify([name, merged]);
      if (send && entry.fieldsHeld !== held) {
        try {
          const page = (await client.editPage(id, {
            name,
            fields: merged,
            baseUpdatedAt: entry.updatedAt,
          })) as Page;
          entry.updatedAt = page.updatedAt;
          delete entry.fieldsHeld;
          if (!report.pushed.includes(entry.path)) report.pushed.push(entry.path);
        } catch (error) {
          if (!(error instanceof ApiError) || ![400, 403, 409, 429].includes(error.status))
            throw error;
          // Changed in Sandbox since: settled next run, from the page as it is then.
          if (error.status === 409) continue;
          // Over the seat's changes a minute even after waiting: the rest go next run.
          if (error.status === 429) {
            report.notes.push('Sandbox asked to slow down; the remaining fields go next run.');
            break;
          }
          report.notes.push(`${entry.path}: ${error.message}`);
          entry.fieldsHeld = held;
          continue;
        }
      } else if (send) continue;
      entry.fields = merged;
      entry.name = name;
    }
  await save();
  return report;
}

/** One line per thing that happened, for a person reading the output. */
export function describe(report: Report) {
  const lines: string[] = [];
  const list = (label: string, items: string[]) => {
    for (const item of items) lines.push(`${label} ${item}`);
  };
  list('From Sandbox:', report.pulled);
  list('To Sandbox:', report.pushed);
  list('New in Sandbox:', report.created);
  list('Suggested:', report.suggested);
  list('Moved:', report.moved);
  list('Removed here (gone from Sandbox):', report.removed);
  list('Archived in Sandbox (deleted here):', report.archived);
  list('Conflict:', report.conflicts);
  list('Note:', report.notes);
  return lines.length ? lines.join('\n') : 'Already in step.';
}
