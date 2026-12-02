import { createSign } from 'node:crypto';

type Fetch = typeof fetch;

/** An issue or pull request, named the way its link names it. */
export type ItemRef = { owner: string; repo: string; number: number };

/** What Sandbox keeps of an issue or pull request. */
export type GitHubItem = ItemRef & {
  kind: 'issue' | 'pull';
  title: string;
  /** Markdown, as written on GitHub. */
  body: string;
  url: string;
  state: 'open' | 'closed' | 'merged' | 'draft';
  author: string;
  labels: string[];
  assignees: string[];
  comments: number;
  updatedAt: string;
  /** A pull request's checks on its latest commit; none for an issue. */
  checks: { passed: number; failed: number; running: number } | null;
};

/**
 * GitHub, through a GitHub App that a workspace owner installs on the repositories they choose.
 * Everyone in that workspace then sees the same issues and pull requests, read through the
 * installation rather than through any one person's account.
 */
export interface GitHubApi {
  /** Set up on this server: the app's keys are in the environment. */
  ready: boolean;
  /** The settings this server still needs, when it is not set up. */
  missing: string[];
  /** Where an owner goes to install the app; GitHub sends them back with this state. */
  installUrl(state: string): string;
  /**
   * After GitHub sends someone back from installing: checks that the person who came back can
   * see that installation (so nobody can claim someone else's), and names the account it is on.
   */
  confirm(code: string, installationId: string): Promise<{ account: string }>;
  item(installationId: string, ref: ItemRef): Promise<GitHubItem>;
}

/** An issue or pull request link, like github.com/owner/repo/pull/12. Anything else is null. */
export function parseItemUrl(url: string): (ItemRef & { kind: 'issue' | 'pull' }) | null {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || !/^(www\.)?github\.com$/i.test(u.hostname)) return null;
  const m = u.pathname.match(/^\/([\w.-]+)\/([\w.-]+)\/(issues|pull)\/(\d{1,9})(?:\/|$)/);
  if (!m) return null;
  return {
    owner: m[1],
    repo: m[2],
    kind: m[3] === 'pull' ? 'pull' : 'issue',
    number: Number(m[4]),
  };
}

/** Why GitHub answered no, as an error whose `reason` the connector turns into words. */
export class GitHubError extends Error {
  readonly reason: 'not-found' | 'rate-limited' | 'refused' | 'failed';
  constructor(reason: GitHubError['reason'], message: string) {
    super(message);
    this.reason = reason;
  }
}

const KEYS = [
  'GITHUB_APP_ID',
  'GITHUB_APP_SLUG',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_CLIENT_ID',
  'GITHUB_CLIENT_SECRET',
];

/** The real GitHub App. Not tried against GitHub from here: it needs an app registered for it. */
export function githubApp(env: NodeJS.ProcessEnv, f: Fetch = fetch): GitHubApi {
  const missing = KEYS.filter((k) => !env[k]?.trim());
  const key = (env.GITHUB_APP_PRIVATE_KEY ?? '').replace(/\\n/g, '\n');
  const tokens = new Map<string, { token: string; until: number }>();
  const base = 'https://api.github.com';
  const headers = (token: string) => ({
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'sandbox-workstation',
  });

  async function call(url: string, token: string, init: RequestInit = {}) {
    const res = await f(url, { ...init, headers: { ...headers(token), ...init.headers } });
    if (res.ok) return res.json();
    if (res.status === 404) throw new GitHubError('not-found', 'Not found on GitHub.');
    if (
      (res.status === 403 || res.status === 429) &&
      res.headers.get('x-ratelimit-remaining') === '0'
    )
      throw new GitHubError('rate-limited', 'GitHub asked us to slow down.');
    if (res.status === 401 || res.status === 403)
      throw new GitHubError('refused', 'GitHub refused the app.');
    throw new GitHubError('failed', `GitHub answered ${res.status}.`);
  }

  /** A short-lived token that signs in as the app itself, to ask for an installation's token. */
  function appJwt() {
    const at = Math.floor(Date.now() / 1000);
    const part = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const unsigned = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iat: at - 60, exp: at + 540, iss: env.GITHUB_APP_ID })}`;
    const signature = createSign('RSA-SHA256').update(unsigned).sign(key, 'base64url');
    return `${unsigned}.${signature}`;
  }
  async function installationToken(id: string) {
    const kept = tokens.get(id);
    if (kept && kept.until - 60_000 > Date.now()) return kept.token;
    const made = (await call(
      `${base}/app/installations/${encodeURIComponent(id)}/access_tokens`,
      appJwt(),
      {
        method: 'POST',
      },
    )) as { token: string; expires_at: string };
    tokens.set(id, { token: made.token, until: Date.parse(made.expires_at) });
    return made.token;
  }

  return {
    ready: missing.length === 0,
    missing,
    installUrl: (state) =>
      `https://github.com/apps/${encodeURIComponent(env.GITHUB_APP_SLUG ?? '')}/installations/new?state=${encodeURIComponent(state)}`,
    async confirm(code, installationId) {
      const res = await f('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({
          client_id: env.GITHUB_CLIENT_ID,
          client_secret: env.GITHUB_CLIENT_SECRET,
          code,
        }),
      });
      const signedIn = (await res.json().catch(() => ({}))) as { access_token?: string };
      if (!signedIn.access_token)
        throw new GitHubError('refused', 'GitHub did not confirm who you are.');
      for (let page = 1; page <= 10; page++) {
        const found = (await call(
          `${base}/user/installations?per_page=100&page=${page}`,
          signedIn.access_token,
        )) as { installations: { id: number; account: { login: string } | null }[] };
        const mine = found.installations.find((i) => String(i.id) === installationId);
        if (mine) return { account: mine.account?.login ?? 'GitHub' };
        if (found.installations.length < 100) break;
      }
      throw new GitHubError('refused', 'That GitHub installation is not one you can manage.');
    },
    async item(installationId, ref) {
      const token = await installationToken(installationId);
      const repo = `${base}/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}`;
      const issue = (await call(`${repo}/issues/${ref.number}`, token)) as {
        title: string;
        body: string | null;
        html_url: string;
        state: 'open' | 'closed';
        user: { login: string } | null;
        labels: ({ name?: string } | string)[];
        assignees: { login: string }[] | null;
        comments: number;
        updated_at: string;
        pull_request?: unknown;
      };
      const common = {
        ...ref,
        title: issue.title,
        body: issue.body ?? '',
        url: issue.html_url,
        author: issue.user?.login ?? 'ghost',
        labels: issue.labels
          .map((l) => (typeof l === 'string' ? l : (l.name ?? '')))
          .filter(Boolean),
        assignees: (issue.assignees ?? []).map((a) => a.login),
        comments: issue.comments,
        updatedAt: issue.updated_at,
      };
      if (!issue.pull_request)
        return { ...common, kind: 'issue', state: issue.state, checks: null };
      const pull = (await call(`${repo}/pulls/${ref.number}`, token)) as {
        merged: boolean;
        draft: boolean;
        head: { sha: string };
        updated_at: string;
      };
      const runs = (await call(
        `${repo}/commits/${pull.head.sha}/check-runs?per_page=100`,
        token,
      )) as {
        check_runs: { status: string; conclusion: string | null }[];
      };
      const checks = { passed: 0, failed: 0, running: 0 };
      for (const run of runs.check_runs) {
        if (run.status !== 'completed') checks.running++;
        else if (['success', 'neutral', 'skipped'].includes(run.conclusion ?? '')) checks.passed++;
        else checks.failed++;
      }
      return {
        ...common,
        kind: 'pull',
        state: pull.merged
          ? 'merged'
          : issue.state === 'closed'
            ? 'closed'
            : pull.draft
              ? 'draft'
              : 'open',
        checks,
      };
    },
  };
}
