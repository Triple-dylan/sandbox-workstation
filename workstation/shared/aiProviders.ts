/**
 * The AI providers a person or a space can connect, so their agents run on their own account
 * (docs/DECISIONS.md, 2026-12-06). Shared by the server (where keys are used) and Settings (where
 * they are added). Keys themselves never leave the server.
 */
export type AiProviderId = 'openai' | 'anthropic' | 'gemini' | 'xai' | 'openrouter';

export type AiProvider = {
  id: AiProviderId;
  label: string;
  /** Where a person makes a key. */
  keyUrl: string;
  /** How a key from this provider starts, to catch a key pasted under the wrong provider. */
  keyPrefix?: string;
  /** The API agents call: OpenAI's chat shape, or Anthropic's Messages API. */
  shape: 'openai' | 'anthropic';
  baseUrl: string;
  /** Models offered first, best default first. Others the provider lists can be chosen too. */
  models: string[];
  /** OpenRouter can also be connected by signing in there, which makes a key for this site. */
  signIn?: boolean;
};

export const AI_PROVIDERS: AiProvider[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    keyUrl: 'https://platform.openai.com/api-keys',
    keyPrefix: 'sk-',
    shape: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    models: ['gpt-6-luna', 'gpt-6.2-sol', 'gpt-6.1-sol'],
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    keyUrl: 'https://platform.claude.com/settings/keys',
    keyPrefix: 'sk-ant-',
    shape: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'],
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    keyUrl: 'https://aistudio.google.com/apikey',
    shape: 'openai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    models: [],
  },
  {
    id: 'xai',
    label: 'xAI',
    keyUrl: 'https://console.x.ai',
    keyPrefix: 'xai-',
    shape: 'openai',
    baseUrl: 'https://api.x.ai/v1',
    models: [],
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    keyUrl: 'https://openrouter.ai/settings/keys',
    keyPrefix: 'sk-or-',
    shape: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    models: ['anthropic/claude-sonnet-5.5', 'openai/gpt-6-luna'],
    signIn: true,
  },
];

export const aiProvider = (id: string) => AI_PROVIDERS.find((p) => p.id === id) ?? null;

/**
 * Subscriptions people ask about, and why each can or can't be connected here (checked against the
 * providers' own docs on 2026-12-06). Shown in Settings so nobody hunts for a button that can't exist.
 */
export const SUBSCRIPTIONS: { name: string; status: string }[] = [
  {
    name: 'ChatGPT Plus or Pro (Codex)',
    status:
      'Not yet. OpenAI lets plans be used in other apps only for partners it approves. Until then, run Codex signed in with ChatGPT and add it as your outside agent.',
  },
  {
    name: 'Claude Pro or Max',
    status:
      "Not allowed: Anthropic doesn't permit other apps to sign in with Claude.ai. Use an Anthropic API key, or run Claude Code with your plan and add it as your outside agent.",
  },
  {
    name: 'Gemini or SuperGrok plans',
    status: 'No way for other apps to use these plans. Use an API key from Google or xAI.',
  },
];

/** Who pays for one model call, as a reply and Settings name it. */
export type AiPayer =
  | { kind: 'site' }
  | { kind: 'person' | 'space'; id: string; keyId: string; provider: AiProviderId; model: string };

/** A connected key as its owner sees it. Never the key itself: its last four characters at most. */
export type AiKeyInfo = {
  id: string;
  owner: 'person' | 'space';
  ownerId: string;
  provider: AiProviderId;
  model: string;
  /** "…a1b2" */
  hint: string;
  via: 'key' | 'sign-in';
  inUse: boolean;
  /** Most tokens a day this key may spend; null for no cap. */
  dailyTokens: number | null;
  status: 'unchecked' | 'ok' | 'failed';
  error: string | null;
  addedBy: string;
  addedAt: string;
  checkedAt: string | null;
  lastUsedAt: string | null;
};

/** A message's `runtime` when it was written on someone's own AI: `ai:<owner>:<ownerId>:<provider>:<model>`. */
export function ownRuntime(payer: Extract<AiPayer, { kind: 'person' | 'space' }>) {
  return `ai:${payer.kind}:${payer.id}:${payer.provider}:${payer.model}`;
}
export function readOwnRuntime(runtime: string | null | undefined) {
  const m = /^ai:(person|space):([^:]+):([^:]+):(.+)$/.exec(runtime ?? '');
  return m
    ? { owner: m[1] as 'person' | 'space', ownerId: m[2], provider: m[3], model: m[4] }
    : null;
}
