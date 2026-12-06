import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AccessError, InputError, type Store } from '../store.ts';
import type { Id, User } from '../../shared/types.ts';
import {
  aiProvider,
  type AiKeyInfo,
  type AiPayer,
  type AiProviderId,
} from '../../shared/aiProviders.ts';
import { scrub, type Sealer } from './secrets.ts';

type Row = Record<string, unknown>;
export type SiteAiFor = 'everyone' | 'spaces' | 'nobody';
type Owner = 'person' | 'space';

/** Who a model call is paid by, and with what. The key is only ever held here, on the server. */
export type Paid =
  | { payer: { kind: 'site' } }
  | {
      payer: Extract<AiPayer, { kind: 'person' | 'space' }>;
      /** Whose AI it is, in words: "Sam's", "Design team's". */
      whose: string;
      apiKey: string;
      dailyTokens: number | null;
    }
  /** No AI may pay for this agent: it says why and answers nothing. */
  | { none: string };

export type AiSettings = {
  /** False when the server has no AI_KEYS_SECRET: keys can't be stored. */
  canStore: boolean;
  siteAiFor: SiteAiFor;
  mine: AiKeyInfo[];
  /** Each workspace this person is in: the AI its agents run on, and its keys if they own it. */
  spaces: {
    spaceId: Id;
    inUse: { provider: AiProviderId; model: string } | null;
    keys: AiKeyInfo[];
  }[];
};

export type AiUsageLine = { tokens: number; dollars: number; calls: number };
export type AiUsage = {
  /** What your own AI paid for: today, the last 30 days, and by agent and workspace (30 days). */
  mine: {
    today: AiUsageLine;
    month: AiUsageLine;
    byAgent: ({ agentId: Id; spaceId: Id } & AiUsageLine)[];
  };
  /** Workspaces you own that have their own AI: what it paid for, by who asked (30 days). */
  spaces: {
    spaceId: Id;
    today: AiUsageLine;
    month: AiUsageLine;
    byAsker: ({ askerId: Id | null } & AiUsageLine)[];
  }[];
  /** What the site's key spent on your asks today, against your daily allowance. */
  site: { today: number; allowance: number | null };
};

const SIGN_IN_TTL_MS = 10 * 60_000;
const OPENROUTER_AUTH = 'https://openrouter.ai/auth';
const OPENROUTER_KEYS = 'https://openrouter.ai/api/v1/auth/keys';
const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

/**
 * People's and workspaces' own AI (docs/DECISIONS.md, 2026-12-06). A person adds keys for their
 * personal agents; a workspace's owner adds keys for its agents. Keys are sealed at rest, opened
 * only to make the call they pay for, and never described beyond their provider, model and last
 * four characters. Whoever owns an agent pays for it.
 */
export class OwnAi {
  private store: Store;
  private seal: Sealer | null;
  readonly siteAiFor: SiteAiFor;
  private fetch: typeof fetch;
  private pending = new Map<
    string,
    { userId: Id; owner: Owner; spaceId: Id | null; verifier: string; at: number }
  >();

  constructor(
    store: Store,
    options: { sealer: Sealer | null; siteAiFor?: string; fetch?: typeof fetch },
  ) {
    this.store = store;
    this.seal = options.sealer;
    const s = options.siteAiFor?.trim().toLowerCase();
    this.siteAiFor = s === 'spaces' || s === 'nobody' ? s : 'everyone';
    this.fetch = options.fetch ?? fetch;
  }

  get canStore() {
    return !!this.seal;
  }

  // --- Who may do what ---------------------------------------------------------------------

  private async human(userId: Id) {
    const user = await this.store.user(userId);
    if (!user || user.kind !== 'human') throw new AccessError('Only people can add AI keys.');
    return user;
  }
  /** Only a workspace's owner sets its AI; a private space's AI is its owner's own. */
  private async ownedSpace(userId: Id, spaceId: Id) {
    const space = await this.store.space(spaceId);
    if (!space || !(await this.store.isMember(userId, spaceId)))
      throw new AccessError('Not available.');
    if (space.kind !== 'project')
      throw new InputError('Your private space runs on your own AI. Add a key under Your AI.');
    if (space.ownerId !== userId)
      throw new AccessError(`Only the person who owns ${space.name} can set its AI.`);
    return space;
  }
  private async mayManage(userId: Id, row: Row) {
    if (row.owner === 'person') {
      if (row.owner_id !== userId) throw new AccessError('Not available.');
    } else await this.ownedSpace(userId, String(row.owner_id));
  }
  private async row(id: Id) {
    return (await this.store.sql.get('select * from ai_keys where id = ?', id)) ?? null;
  }

  private describe(r: Row): AiKeyInfo {
    return {
      id: String(r.id),
      owner: String(r.owner) as Owner,
      ownerId: String(r.owner_id),
      provider: String(r.provider) as AiProviderId,
      model: String(r.model),
      hint: String(r.hint),
      via: String(r.via) as AiKeyInfo['via'],
      inUse: Number(r.in_use) === 1,
      dailyTokens: r.daily_tokens == null ? null : Number(r.daily_tokens),
      status: String(r.status) as AiKeyInfo['status'],
      error: r.error ? String(r.error) : null,
      addedBy: String(r.added_by),
      addedAt: String(r.added_at),
      checkedAt: r.checked_at ? String(r.checked_at) : null,
      lastUsedAt: r.last_used_at ? String(r.last_used_at) : null,
    };
  }

  // --- Settings ------------------------------------------------------------------------------

  /** What this person may see: their own keys, and per workspace the AI in use (keys for owners). */
  async info(userId: Id): Promise<AiSettings> {
    const mine = await this.store.sql.all(
      `select * from ai_keys where owner = 'person' and owner_id = ? order by added_at`,
      userId,
    );
    const rows = await this.store.sql.all(
      `select k.*, s.owner_id as space_owner from ai_keys k
       join members m on m.space_id = k.owner_id and m.user_id = ?
       join spaces s on s.id = k.owner_id and s.deleted_at is null
       where k.owner = 'space' order by k.added_at`,
      userId,
    );
    const spaces = new Map<Id, AiSettings['spaces'][number]>();
    for (const r of rows) {
      const spaceId = String(r.owner_id);
      const entry = spaces.get(spaceId) ?? { spaceId, inUse: null, keys: [] };
      if (Number(r.in_use) === 1)
        entry.inUse = { provider: String(r.provider) as AiProviderId, model: String(r.model) };
      if (r.space_owner === userId) entry.keys.push(this.describe(r));
      spaces.set(spaceId, entry);
    }
    return {
      canStore: this.canStore,
      siteAiFor: this.siteAiFor,
      mine: mine.map((r) => this.describe(r)),
      spaces: [...spaces.values()],
    };
  }

  /**
   * Adds a key for this person or for a workspace they own. It is checked with the provider first:
   * one the provider rejects is refused; one that can't be checked (no answer) is kept as unchecked.
   * Adding a second key for the same provider replaces the first. The first key an owner adds is
   * the one in use.
   */
  async add(
    userId: Id,
    input: {
      owner?: string;
      spaceId?: string;
      provider?: string;
      key?: string;
      model?: string;
      dailyTokens?: number | null;
    },
    via: 'key' | 'sign-in' = 'key',
  ): Promise<AiKeyInfo> {
    await this.human(userId);
    if (!this.seal)
      throw new InputError(
        "This server can't store AI keys yet: it needs AI_KEYS_SECRET set in its settings.",
      );
    const owner: Owner = input.owner === 'space' ? 'space' : 'person';
    const ownerId =
      owner === 'space' ? (await this.ownedSpace(userId, String(input.spaceId ?? ''))).id : userId;
    const provider = aiProvider(String(input.provider ?? ''));
    if (!provider) throw new InputError('Choose a provider.');
    const key = String(input.key ?? '').trim();
    if (key.length < 12 || /\s/.test(key)) throw new InputError('Paste the whole key.');
    if (provider.keyPrefix && !key.startsWith(provider.keyPrefix))
      throw new InputError(
        `That doesn't look like a ${provider.label} key: they start with ${provider.keyPrefix}.`,
      );
    const checked = await this.checkKey(provider.id, key);
    if (checked.rejected)
      throw new InputError(`${provider.label} didn't accept that key: ${checked.error}`);
    const model = String(input.model ?? '').trim() || provider.models[0] || checked.models[0] || '';
    if (!model) throw new InputError(`Choose which ${provider.label} model your agents use.`);
    const id = randomUUID();
    const at = new Date().toISOString();
    await this.store.sql.transaction(async (tx) => {
      const before = await tx.all(
        'select id, provider, in_use from ai_keys where owner = ? and owner_id = ?',
        owner,
        ownerId,
      );
      const replaced = before.find((r) => r.provider === provider.id);
      const inUse = !before.length || Number(replaced?.in_use) === 1 ? 1 : 0;
      if (replaced) await tx.run('delete from ai_keys where id = ?', replaced.id as string);
      await tx.run(
        `insert into ai_keys (id, owner, owner_id, provider, model, secret, hint, via, in_use,
           daily_tokens, status, error, added_by, added_at, checked_at, last_used_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null)`,
        id,
        owner,
        ownerId,
        provider.id,
        model.slice(0, 120),
        this.seal!.seal(id, key),
        `…${key.slice(-4)}`,
        via,
        inUse,
        cap(input.dailyTokens),
        checked.ok ? 'ok' : 'unchecked',
        checked.ok ? null : checked.error,
        userId,
        at,
        at,
      );
    });
    this.touched(owner, ownerId);
    return this.describe((await this.row(id))!);
  }

  /** Changes the model, the daily cap, or makes this the key in use. Never the key itself. */
  async update(
    userId: Id,
    id: Id,
    input: { model?: string; dailyTokens?: number | null; inUse?: boolean },
  ) {
    const row = await this.row(id);
    if (!row) throw new InputError('That key was removed.');
    await this.mayManage(userId, row);
    if (typeof input.model === 'string') {
      const model = input.model.trim().slice(0, 120);
      if (!model) throw new InputError('Choose a model.');
      await this.store.sql.run('update ai_keys set model = ? where id = ?', model, id);
    }
    if ('dailyTokens' in input)
      await this.store.sql.run(
        'update ai_keys set daily_tokens = ? where id = ?',
        cap(input.dailyTokens),
        id,
      );
    if (input.inUse)
      await this.store.sql.transaction(async (tx) => {
        await tx.run(
          'update ai_keys set in_use = 0 where owner = ? and owner_id = ?',
          String(row.owner),
          String(row.owner_id),
        );
        await tx.run('update ai_keys set in_use = 1 where id = ?', id);
      });
    this.touched(String(row.owner) as Owner, String(row.owner_id));
    return this.describe((await this.row(id))!);
  }

  /** Removes a key at once: the sealed key is deleted; what it paid for stays in the usage. */
  async remove(userId: Id, id: Id) {
    const row = await this.row(id);
    if (!row) return;
    await this.mayManage(userId, row);
    await this.store.sql.transaction(async (tx) => {
      await tx.run('delete from ai_keys where id = ?', id);
      // Another key of the same owner takes over, so removing one never leaves a gap by surprise.
      if (Number(row.in_use) === 1) {
        const next = await tx.get(
          'select id from ai_keys where owner = ? and owner_id = ? order by added_at limit 1',
          String(row.owner),
          String(row.owner_id),
        );
        if (next) await tx.run('update ai_keys set in_use = 1 where id = ?', next.id as string);
      }
    });
    this.touched(String(row.owner) as Owner, String(row.owner_id));
  }

  /** Asks the provider again whether the key works, and which models it offers. */
  async check(userId: Id, id: Id) {
    const row = await this.row(id);
    if (!row) throw new InputError('That key was removed.');
    await this.mayManage(userId, row);
    const key = this.open(row);
    const checked = await this.checkKey(String(row.provider) as AiProviderId, key);
    await this.store.sql.run(
      'update ai_keys set status = ?, error = ?, checked_at = ? where id = ?',
      checked.ok ? 'ok' : 'failed',
      checked.ok ? null : checked.error,
      new Date().toISOString(),
      id,
    );
    this.touched(String(row.owner) as Owner, String(row.owner_id));
    return { key: this.describe((await this.row(id))!), models: checked.models };
  }

  private open(row: Row) {
    if (!this.seal) throw new Error("This server can't open AI keys: AI_KEYS_SECRET is not set.");
    return this.seal.open(String(row.id), String(row.secret));
  }

  private touched(owner: Owner, ownerId: Id) {
    this.store.changed({
      type: 'other',
      touched: owner === 'space' ? { spaces: [ownerId] } : {},
    });
  }

  /**
   * Whether a provider takes this key, without spending anything: its model list (or, for
   * OpenRouter, whose model list is public, the key's own record).
   */
  async checkKey(
    provider: AiProviderId,
    key: string,
  ): Promise<{ ok: boolean; rejected: boolean; error: string | null; models: string[] }> {
    const p = aiProvider(provider)!;
    const url =
      provider === 'openrouter'
        ? `${p.baseUrl}/key`
        : provider === 'anthropic'
          ? `${p.baseUrl}/v1/models?limit=100`
          : `${p.baseUrl}/models`;
    const headers: Record<string, string> =
      provider === 'anthropic'
        ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
        : { authorization: `Bearer ${key}` };
    let response: Response;
    try {
      response = await this.fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
    } catch {
      return { ok: false, rejected: false, error: `${p.label} could not be reached.`, models: [] };
    }
    let body: any = null;
    try {
      body = await response.json();
    } catch {}
    if (!response.ok) {
      const detail = scrub(String(body?.error?.message ?? body?.message ?? ''), key);
      return {
        ok: false,
        rejected: response.status === 401 || response.status === 403,
        error: `${response.status}${detail ? `: ${detail}` : ''}`,
        models: [],
      };
    }
    const models = Array.isArray(body?.data)
      ? body.data
          .map((m: any) => String(m?.id ?? '').replace(/^models\//, ''))
          .filter(Boolean)
          .slice(0, 200)
      : [];
    return { ok: true, rejected: false, error: null, models };
  }

  // --- Signing in at OpenRouter (OAuth PKCE; no app registration) ---------------------------

  /** Where to send the person: OpenRouter makes a key for this site and sends them back. */
  async startOpenRouter(userId: Id, input: { owner?: string; spaceId?: string }, callback: string) {
    await this.human(userId);
    if (!this.seal)
      throw new InputError(
        "This server can't store AI keys yet: it needs AI_KEYS_SECRET set in its settings.",
      );
    const owner: Owner = input.owner === 'space' ? 'space' : 'person';
    const spaceId =
      owner === 'space' ? (await this.ownedSpace(userId, String(input.spaceId ?? ''))).id : null;
    for (const [s, p] of this.pending)
      if (Date.now() - p.at > SIGN_IN_TTL_MS) this.pending.delete(s);
    const state = randomBytes(16).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    this.pending.set(state, { userId, owner, spaceId, verifier, at: Date.now() });
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const url = new URL(OPENROUTER_AUTH);
    url.searchParams.set('callback_url', `${callback}?state=${state}`);
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('key_label', 'Sandbox');
    return { url: url.toString() };
  }

  /** Back from OpenRouter with a code: exchanges it for the key and stores it sealed. */
  async finishOpenRouter(userId: Id, state: string, code: string) {
    const pending = this.pending.get(state);
    this.pending.delete(state);
    if (!pending || pending.userId !== userId || Date.now() - pending.at > SIGN_IN_TTL_MS)
      throw new InputError('That sign-in has expired. Start it again from Settings.');
    let response: Response;
    try {
      response = await this.fetch(OPENROUTER_KEYS, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          code,
          code_verifier: pending.verifier,
          code_challenge_method: 'S256',
        }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new InputError('OpenRouter could not be reached. Try again.');
    }
    const body: any = await response.json().catch(() => null);
    if (!response.ok || typeof body?.key !== 'string')
      throw new InputError(`OpenRouter didn't give a key (${response.status}).`);
    const key = await this.add(
      userId,
      {
        owner: pending.owner,
        spaceId: pending.spaceId ?? undefined,
        provider: 'openrouter',
        key: body.key,
      },
      'sign-in',
    );
    return { key, spaceId: pending.spaceId };
  }

  // --- Paying for agents -------------------------------------------------------------------

  /** The key in use for a person or a workspace, opened, or null. */
  private async inUse(owner: Owner, ownerId: Id) {
    const row = await this.store.sql.get(
      'select * from ai_keys where owner = ? and owner_id = ? and in_use = 1',
      owner,
      ownerId,
    );
    if (!row || !this.seal) return null;
    return { row, key: this.open(row) };
  }

  /**
   * Who pays for this agent's model calls here. A personal agent: its owner's AI, wherever it works.
   * A workspace's agent: the workspace's AI, set by its owner; in a private space, its owner's own.
   * Without one, the site's key where SITE_AI_FOR allows it; otherwise nobody, and it says so.
   */
  async payerFor(agent: User, spaceId: Id): Promise<Paid> {
    const space = await this.store.space(agent.spaceId ?? spaceId);
    let own: Awaited<ReturnType<OwnAi['inUse']>> = null;
    let whose = '';
    let personal = false;
    if (agent.role === 'personal' && agent.ownerId) {
      personal = true;
      own = await this.inUse('person', agent.ownerId);
      whose = `${(await this.store.user(agent.ownerId))?.name ?? 'Its owner'}'s`;
    } else if (space?.kind === 'project') {
      own = await this.inUse('space', space.id);
      whose = `${space.name}'s`;
    } else if (space) {
      // A private space's agents belong to its owner.
      personal = true;
      own = await this.inUse('person', space.ownerId);
      whose = `${(await this.store.user(space.ownerId))?.name ?? 'Its owner'}'s`;
    }
    if (own) {
      const r = own.row;
      return {
        payer: {
          kind: r.owner === 'space' ? 'space' : 'person',
          id: String(r.owner_id),
          keyId: String(r.id),
          provider: String(r.provider) as AiProviderId,
          model: String(r.model),
        },
        whose,
        apiKey: own.key,
        dailyTokens: r.daily_tokens == null ? null : Number(r.daily_tokens),
      };
    }
    if (this.siteAiFor === 'everyone' || (this.siteAiFor === 'spaces' && !personal))
      return { payer: { kind: 'site' } };
    return {
      none: personal
        ? `there's no AI connected for ${whose.replace(/'s$/, '')}'s agents. Add a key in Settings, under Your AI.`
        : `${space?.name ?? 'This workspace'} has no AI connected. Its owner can add a key in Settings.`,
    };
  }

  /** Tokens a key has spent today, for its own daily cap. */
  async keyUsedToday(keyId: Id) {
    const row = await this.store.sql.get(
      'select coalesce(sum(tokens), 0) as n from ai_usage where day = ? and key_id = ?',
      today(),
      keyId,
    );
    return Number(row?.n ?? 0);
  }

  /** Records one answer's model use against whoever paid for it. */
  async record(
    payer: AiPayer,
    use: {
      agentId: Id;
      spaceId: Id;
      askerId: Id | null;
      provider: string;
      model: string;
      tokens: number;
      dollars?: number;
    },
  ) {
    const own = payer.kind === 'site' ? null : payer;
    await this.store.sql.run(
      `insert into ai_usage (day, payer, payer_id, key_id, agent_id, space_id, asker_id, provider,
         model, tokens, dollars, calls) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
       on conflict (day, payer, payer_id, key_id, agent_id, space_id, asker_id, provider, model)
       do update set tokens = ai_usage.tokens + excluded.tokens,
         dollars = ai_usage.dollars + excluded.dollars, calls = ai_usage.calls + 1`,
      today(),
      payer.kind,
      own?.id ?? '',
      own?.keyId ?? '',
      use.agentId,
      use.spaceId,
      use.askerId ?? '',
      use.provider,
      use.model,
      Math.max(0, Math.round(use.tokens)),
      Math.max(0, use.dollars ?? 0) || 0,
    );
    if (own)
      await this.store.sql.run(
        'update ai_keys set last_used_at = ? where id = ?',
        new Date().toISOString(),
        own.keyId,
      );
  }

  /** What each person can see of model use: their own AI's, and their own workspaces' AI's. */
  async usage(userId: Id, siteAllowance: number | null): Promise<AiUsage> {
    const since = daysAgo(29);
    const line = (r: Row | undefined): AiUsageLine => ({
      tokens: Number(r?.tokens ?? 0),
      dollars: Number(r?.dollars ?? 0),
      calls: Number(r?.calls ?? 0),
    });
    const sums =
      'coalesce(sum(tokens), 0) as tokens, coalesce(sum(dollars), 0) as dollars, coalesce(sum(calls), 0) as calls';
    const mineToday = await this.store.sql.get(
      `select ${sums} from ai_usage where payer = 'person' and payer_id = ? and day = ?`,
      userId,
      today(),
    );
    const mineMonth = await this.store.sql.get(
      `select ${sums} from ai_usage where payer = 'person' and payer_id = ? and day >= ?`,
      userId,
      since,
    );
    const byAgent = await this.store.sql.all(
      `select agent_id, space_id, ${sums} from ai_usage where payer = 'person' and payer_id = ?
       and day >= ? group by agent_id, space_id order by 4 desc`,
      userId,
      since,
    );
    const owned = await this.store.sql.all(
      `select distinct u.payer_id as space_id from ai_usage u join spaces s on s.id = u.payer_id
       where u.payer = 'space' and s.owner_id = ? and s.deleted_at is null and u.day >= ?`,
      userId,
      since,
    );
    const spaces: AiUsage['spaces'] = [];
    for (const { space_id } of owned) {
      const id = String(space_id);
      const t = await this.store.sql.get(
        `select ${sums} from ai_usage where payer = 'space' and payer_id = ? and day = ?`,
        id,
        today(),
      );
      const m = await this.store.sql.get(
        `select ${sums} from ai_usage where payer = 'space' and payer_id = ? and day >= ?`,
        id,
        since,
      );
      const askers = await this.store.sql.all(
        `select asker_id, ${sums} from ai_usage where payer = 'space' and payer_id = ? and day >= ?
         group by asker_id order by 2 desc`,
        id,
        since,
      );
      spaces.push({
        spaceId: id,
        today: line(t),
        month: line(m),
        byAsker: askers.map((r) => ({
          askerId: r.asker_id ? String(r.asker_id) : null,
          ...line(r),
        })),
      });
    }
    return {
      mine: {
        today: line(mineToday),
        month: line(mineMonth),
        byAgent: byAgent.map((r) => ({
          agentId: String(r.agent_id),
          spaceId: String(r.space_id),
          ...line(r),
        })),
      },
      spaces,
      site: {
        today: await this.store.agentUsageToday('person', userId),
        allowance: siteAllowance,
      },
    };
  }
}

/** A daily cap: a whole number of tokens above zero, or none. */
function cap(value: unknown) {
  const n = Number(value);
  return value == null || value === '' || !Number.isFinite(n) || n <= 0 ? null : Math.round(n);
}
