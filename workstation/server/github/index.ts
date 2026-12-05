import { randomBytes } from 'node:crypto';
import { AccessError, InputError, type Store } from '../store.ts';
import { list, oneOf } from '../sql/index.ts';
import type { GitHubInfo, GitHubLive, GitHubPeek, Id, Resource } from '../../shared/types.ts';
import { GitHubError, githubApp, parseItemUrl, type GitHubApi, type GitHubItem } from './api.ts';

const kindName = (kind: string) => (kind === 'pull' ? 'pull request' : 'issue');
const STATE_SAYS: Record<GitHubItem['state'], string> = {
  open: 'Open',
  closed: 'Closed',
  merged: 'Merged',
  draft: 'Draft',
};
const listed = (words: string[]) =>
  words.length <= 1 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;

/** The page an issue or pull request becomes: a line saying where it stands, then its text. */
export function render(item: GitHubItem) {
  const where = `${item.owner}/${item.repo}`;
  const facts = [
    `**${STATE_SAYS[item.state]}** ${kindName(item.kind)} in ${where}, opened by @${item.author}.`,
    item.labels.length ? `Labels: ${listed(item.labels)}.` : '',
    item.assignees.length ? `Assigned to ${listed(item.assignees.map((a) => `@${a}`))}.` : '',
    item.checks ? `Checks: ${checksSay(item.checks)}.` : '',
  ].filter(Boolean);
  return {
    title: `${item.title} #${item.number}`.slice(0, 120),
    body: `${facts.join(' ')}\n\n${item.body.trim() || '_No description._'}\n\n[Open on GitHub](${item.url})\n`,
  };
}
export function checksSay(c: { passed: number; failed: number; running: number }) {
  const parts = [
    c.failed ? `${c.failed} failed` : '',
    c.running ? `${c.running} running` : '',
    c.passed ? `${c.passed} passed` : '',
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'none yet';
}

/**
 * GitHub issues and pull requests as live pages. A workspace owner adds GitHub to their workspace
 * by installing a GitHub App on the repositories they choose; then anyone there can bring in an
 * issue or pull request by its link. The page follows GitHub: it is read through the
 * installation, refreshed when opened and every few minutes, and changed on GitHub, not here.
 */
export class GitHub {
  readonly api: GitHubApi;
  private store: Store;
  private states = new Map<string, { userId: Id; spaceId: Id; at: number }>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private pulling = new Set<Id>();
  /** Items read for chat cards in the last minute, so a busy chat doesn't ask GitHub again. */
  private peeked = new Map<string, { item: GitHubItem; at: number }>();

  constructor(store: Store, env: NodeJS.ProcessEnv, api?: GitHubApi) {
    this.store = store;
    this.api = api ?? githubApp(env);
    if (this.api.ready) this.timer = setInterval(() => void this.pullAll(), 180_000);
  }
  close() {
    if (this.timer) clearInterval(this.timer);
  }

  async info(userId: Id): Promise<GitHubInfo> {
    const rows = await this.store.sql.all(
      `select g.space_id, g.account,
         (select count(*) from github_items i where i.space_id = g.space_id) as items,
         (select count(*) from github_items i where i.space_id = g.space_id and i.error is not null) as failing
       from github_installs g join members m on m.space_id = g.space_id where m.user_id = ?`,
      userId,
    );
    return {
      ready: this.api.ready,
      ...(this.api.ready ? {} : { missing: this.api.missing }),
      spaces: Object.fromEntries(
        rows.map((r) => [
          String(r.space_id),
          { account: String(r.account), items: Number(r.items), failing: Number(r.failing) },
        ]),
      ),
    };
  }

  /** Where each page that follows GitHub stands, for the pages someone can open. */
  async live(resourceIds: Id[]): Promise<Record<Id, GitHubLive>> {
    if (!resourceIds.length) return {};
    const sql = this.store.sql;
    const rows = await sql.all(
      `select * from github_items where resource_id in ${oneOf(sql.dialect)}`,
      list(sql.dialect, resourceIds),
    );
    const out: Record<Id, GitHubLive> = {};
    for (const r of rows) {
      const id = String(r.resource_id);
      const item = r.data ? (JSON.parse(String(r.data)) as GitHubItem) : null;
      out[id] = {
        url: String(r.url),
        kind: r.kind === 'pull' ? 'pull' : 'issue',
        repo: `${r.owner}/${r.repo}`,
        number: Number(r.number),
        state: item?.state ?? null,
        checks: item?.checks ?? null,
        comments: item?.comments ?? 0,
        syncedAt: r.synced_at ? String(r.synced_at) : null,
        error: r.error ? String(r.error) : null,
      };
    }
    return out;
  }

  private async ownedSpace(userId: Id, spaceId: Id) {
    const space = await this.store.space(spaceId);
    if (!space || !(await this.store.isMember(userId, spaceId)))
      throw new AccessError('Not available.');
    if (space.ownerId !== userId)
      throw new AccessError('Only the workspace owner can add or remove GitHub.');
    return space;
  }
  private ready() {
    if (!this.api.ready) throw new InputError('GitHub is not set up on this server yet.');
  }

  /** Where to send a workspace owner to install the app, and the state that brings them back. */
  async start(userId: Id, spaceId: Id) {
    this.ready();
    await this.ownedSpace(userId, spaceId);
    const state = randomBytes(16).toString('hex');
    for (const [k, v] of this.states) if (Date.now() - v.at > 600_000) this.states.delete(k);
    this.states.set(state, { userId, spaceId, at: Date.now() });
    return this.api.installUrl(state);
  }
  /** Back from GitHub: the installation becomes this workspace's, once GitHub confirms it is theirs. */
  async finish(
    userId: Id,
    input: { code: string; installationId: string; state: string; setupAction: string },
  ) {
    const started = this.states.get(input.state);
    this.states.delete(input.state);
    if (!started || started.userId !== userId || Date.now() - started.at > 600_000)
      throw new AccessError('That GitHub link has expired. Add GitHub again from Settings.');
    this.ready();
    if (input.setupAction === 'request' || !input.installationId)
      throw new InputError(
        "Your GitHub organization's owner has to approve the app first. Once they have, add GitHub again.",
      );
    await this.ownedSpace(userId, started.spaceId);
    const { account } = await this.api.confirm(input.code, input.installationId);
    await this.store.sql.run(
      `insert into github_installs (space_id, installation_id, account, installed_by, installed_at) values (?, ?, ?, ?, ?)
       on conflict (space_id) do update set installation_id = excluded.installation_id, account = excluded.account,
       installed_by = excluded.installed_by, installed_at = excluded.installed_at`,
      started.spaceId,
      input.installationId,
      account,
      userId,
      new Date().toISOString(),
    );
    this.store.changed({ type: 'other', touched: { parts: true } });
    void this.pullSpace(started.spaceId).catch(() => undefined);
    return { spaceId: started.spaceId, account };
  }
  /** Takes GitHub out of a workspace. Its pages keep their last copy and say why they stopped. */
  async remove(userId: Id, spaceId: Id) {
    await this.ownedSpace(userId, spaceId);
    await this.store.sql.run('delete from github_installs where space_id = ?', spaceId);
    const who = (await this.store.user(userId))?.name ?? 'The owner';
    await this.store.sql.run(
      'update github_items set error = ? where space_id = ?',
      `Not syncing: ${who} removed GitHub from this workspace. It keeps its last copy.`,
      spaceId,
    );
    this.store.changed({ type: 'other', touched: { parts: true } });
  }

  private async install(spaceId: Id) {
    const row = await this.store.sql.get(
      'select installation_id, account from github_installs where space_id = ?',
      spaceId,
    );
    return row ? { id: String(row.installation_id), account: String(row.account) } : null;
  }

  /** Brings an issue or pull request into a workspace as a page that follows it. */
  async link(
    userId: Id,
    input: { spaceId: Id; url: string; parentId?: Id | null; visibility?: Resource['visibility'] },
  ) {
    const ref = parseItemUrl(input.url);
    if (!ref) throw new InputError('Paste a link to a GitHub issue or pull request.');
    this.ready();
    await this.store.requireMember(userId, input.spaceId);
    const install = await this.install(input.spaceId);
    if (!install) throw new InputError('GitHub is not added to this workspace yet.');
    // Already here: the page that follows it, if this person can open it.
    const existing = await this.store.sql.all(
      'select resource_id from github_items where space_id = ? and lower(owner) = lower(?) and lower(repo) = lower(?) and number = ?',
      input.spaceId,
      ref.owner,
      ref.repo,
      ref.number,
    );
    for (const row of existing) {
      const page = await this.store.resource(String(row.resource_id));
      if (page && (await this.store.canReadResource(userId, page)))
        return { id: page.id, title: page.title, existing: true };
    }
    let item: GitHubItem;
    try {
      item = await this.api.item(install.id, ref);
    } catch (error) {
      throw new InputError(this.says(error, ref.kind, install.account));
    }
    const { title, body } = render(item);
    const page = await this.store.createResource(userId, {
      spaceId: input.spaceId,
      parentId: input.parentId ?? null,
      visibility: input.visibility ?? 'space',
      kind: 'doc',
      title,
      body,
      source: { name: 'GitHub', type: kindName(item.kind) },
    });
    await this.store.sql.run(
      `insert into github_items (resource_id, space_id, url, owner, repo, number, kind, data, synced_at, error)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, null)`,
      page.id,
      input.spaceId,
      item.url,
      item.owner,
      item.repo,
      item.number,
      item.kind,
      JSON.stringify(item),
      new Date().toISOString(),
    );
    this.store.changed({ type: 'other', touched: { parts: true } });
    return { id: page.id, title: page.title, existing: false };
  }

  /**
   * What a pasted issue or pull request link is, for a card in a chat: read through the
   * workspace's installation, with the page that already follows it if this person can open one.
   */
  async peek(userId: Id, spaceId: Id, url: string): Promise<GitHubPeek> {
    const ref = parseItemUrl(url);
    if (!ref) throw new InputError('Not a GitHub issue or pull request link.');
    this.ready();
    await this.store.requireMember(userId, spaceId);
    const install = await this.install(spaceId);
    if (!install) throw new InputError('GitHub is not added to this workspace yet.');
    const key = `${install.id}:${ref.owner}/${ref.repo}#${ref.number}`.toLowerCase();
    const kept = this.peeked.get(key);
    let item: GitHubItem;
    if (kept && Date.now() - kept.at < 60_000) item = kept.item;
    else {
      try {
        item = await this.api.item(install.id, ref);
      } catch (error) {
        throw new InputError(this.says(error, ref.kind, install.account));
      }
      if (this.peeked.size > 500) this.peeked.clear();
      this.peeked.set(key, { item, at: Date.now() });
    }
    let pageId: Id | null = null;
    const rows = await this.store.sql.all(
      'select resource_id from github_items where space_id = ? and lower(owner) = lower(?) and lower(repo) = lower(?) and number = ?',
      spaceId,
      ref.owner,
      ref.repo,
      ref.number,
    );
    for (const row of rows) {
      const page = await this.store.resource(String(row.resource_id));
      if (page && (await this.store.canReadResource(userId, page))) {
        pageId = page.id;
        break;
      }
    }
    return {
      url: item.url,
      kind: item.kind,
      repo: `${item.owner}/${item.repo}`,
      number: item.number,
      title: item.title,
      state: item.state,
      checks: item.checks,
      author: item.author,
      pageId,
    };
  }

  /** Whether a page follows GitHub. */
  async follows(resourceId: Id) {
    return !!(await this.store.sql.get(
      'select 1 as one from github_items where resource_id = ?',
      resourceId,
    ));
  }

  /** Brings a page up to date from GitHub, or says on it why it can't. */
  async pull(resourceId: Id) {
    if (this.pulling.has(resourceId) || !this.api.ready) return;
    this.pulling.add(resourceId);
    try {
      const row = await this.store.sql.get(
        'select * from github_items where resource_id = ?',
        resourceId,
      );
      const page = row && (await this.store.resource(resourceId));
      if (!row || !page) return;
      const kind = row.kind === 'pull' ? 'pull' : 'issue';
      const install = await this.install(String(row.space_id));
      const fail = async (error: string) => {
        if (row.error !== error) {
          await this.store.sql.run(
            'update github_items set error = ? where resource_id = ?',
            error,
            resourceId,
          );
          this.store.changed({ type: 'other', touched: { parts: true } });
        }
      };
      if (!install)
        return await fail(
          row.error && String(row.error).startsWith('Not syncing')
            ? String(row.error)
            : 'Not syncing: GitHub is no longer added to this workspace. It keeps its last copy.',
        );
      let item: GitHubItem;
      try {
        item = await this.api.item(install.id, {
          owner: String(row.owner),
          repo: String(row.repo),
          number: Number(row.number),
        });
      } catch (error) {
        return await fail(this.says(error, kind, install.account));
      }
      const { title, body } = render(item);
      if (title !== page.title || body !== page.body)
        await this.store.replaceFromGitHub(page.ownerId, resourceId, title, body);
      const data = JSON.stringify(item);
      await this.store.sql.run(
        'update github_items set data = ?, url = ?, synced_at = ?, error = null where resource_id = ?',
        data,
        item.url,
        new Date().toISOString(),
        resourceId,
      );
      // Screens refresh only when something they show changed, not on every quiet check.
      if (data !== row.data || row.error)
        this.store.changed({ type: 'other', touched: { parts: true } });
    } catch (error) {
      console.error('github', error);
    } finally {
      this.pulling.delete(resourceId);
    }
  }
  private async pullSpace(spaceId: Id) {
    const rows = await this.store.sql.all(
      'select resource_id from github_items where space_id = ?',
      spaceId,
    );
    for (const r of rows) await this.pull(String(r.resource_id));
  }
  /** Every page that follows GitHub, oldest first, a few hundred at a time. */
  async pullAll() {
    const rows = await this.store.sql.all(
      'select resource_id from github_items order by synced_at asc limit 300',
    );
    for (const r of rows) await this.pull(String(r.resource_id));
  }

  /** Why GitHub could not be read, in words someone can act on. */
  private says(error: unknown, kind: string, account: string) {
    const what = kindName(kind);
    if (error instanceof GitHubError) {
      if (error.reason === 'not-found')
        return `The ${account} GitHub app can't see this ${what}. It may have been deleted, or its repository isn't one the app was given.`;
      if (error.reason === 'rate-limited')
        return 'GitHub asked Sandbox to slow down. It tries again in a few minutes.';
      if (error.reason === 'refused')
        return `GitHub refused the ${account} app. The workspace owner can add GitHub again in Settings.`;
    }
    return (error as Error).message || 'GitHub could not be reached.';
  }
}
