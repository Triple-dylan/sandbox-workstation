import { aiProvider, type AiProviderId } from '../../shared/aiProviders.ts';
import { scrub } from '../ai/secrets.ts';
import { answerSchema, provider, Unavailable, type Answer } from './openai.ts';
import { readResult, taskPrompt } from './prompt.ts';
import type { AgentResult, AgentRuntime, AgentTask, ToolBox } from './runtime.ts';

/** Rounds of tool calls in one answer before the model must answer with what it has. */
const MAX_TOOL_ROUNDS = 4;
/** Anthropic models that take the server-side refusal fallback (`fallbacks: "default"`). */
const FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2']);

/**
 * A runtime on someone's own key (a person's or a workspace's), for one call. It has no fallback:
 * when the owner's key can't answer, the agent says whose AI couldn't and why, and nobody else's
 * money is used. Provider error text is scrubbed of anything key-shaped.
 */
export function createOwnRuntime(options: {
  id: string;
  provider: AiProviderId;
  model: string;
  apiKey: string;
  /** "Sam's", "Design team's": whose AI this is, for messages. */
  whose: string;
  fetch?: typeof fetch;
}): AgentRuntime & {
  run(task: AgentTask, tools?: ToolBox | null): Promise<AgentResult & { dollars?: number }>;
} {
  const p = aiProvider(options.provider);
  if (!p) throw new Error(`Unknown provider ${options.provider}.`);
  const ask =
    p.shape === 'anthropic'
      ? anthropicAnswer({ model: options.model, apiKey: options.apiKey, fetch: options.fetch })
      : provider({
          name: p.label,
          model: options.model,
          apiKey: options.apiKey,
          baseUrl: p.baseUrl,
          fetch: options.fetch ?? fetch,
          // The owner's own rate limits: waited out like the site's, then said plainly.
          retry: true,
          toolsWithoutReasoning: options.provider === 'openai',
        });
  return {
    id: options.id,
    label: `${options.whose} ${p.label}`,
    model: options.model,
    async run(task, tools) {
      try {
        const answer = await ask(task, tools);
        return { ...answer.result, dollars: answer.dollars };
      } catch (error) {
        const why = error instanceof Error ? error.message : 'unknown error';
        throw new Error(
          `${options.whose} ${p.label} couldn't answer: ${scrub(why, options.apiKey)}`,
        );
      }
    },
  };
}

/**
 * One answer from Anthropic's Messages API in the strict answer shape: structured output for the
 * answer, the workspace's read-only tools offered for up to four rounds, then a round with tools
 * turned off so it always ends.
 */
function anthropicAnswer(o: { model: string; apiKey: string; fetch?: typeof fetch }) {
  return async (task: AgentTask, toolbox?: ToolBox | null): Promise<Answer> => {
    // Loaded only when someone's Anthropic key is used, so it stays out of the in-page build.
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    const client = new Anthropic({
      apiKey: o.apiKey,
      maxRetries: 3,
      timeout: 120_000,
      ...(o.fetch ? { fetch: o.fetch } : {}),
    });
    const offered = toolbox?.tools.length ? toolbox : null;
    const tools = offered?.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters as any,
    }));
    const messages: any[] = [{ role: 'user', content: taskPrompt(task) }];
    const fallback = FALLBACK_MODELS.has(o.model);
    let tokens = 0;
    const used = new Set<string>();
    let response: any;
    for (let round = 0; ; round++) {
      const offering = !!offered && round < MAX_TOOL_ROUNDS;
      try {
        response = await client.beta.messages.create({
          model: o.model,
          max_tokens: 16000,
          ...(fallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {}),
          output_config: {
            effort: 'medium',
            format: { type: 'json_schema', schema: answerSchema as any },
          },
          messages,
          ...(tools ? { tools, tool_choice: { type: offering ? 'auto' : 'none' } } : {}),
        } as any);
      } catch (error: any) {
        const status = Number(error?.status ?? 0);
        const detail = String(error?.error?.error?.message ?? error?.message ?? '').slice(0, 240);
        const message = `Anthropic request failed${status ? ` (${status})` : ''}${detail ? `: ${detail}` : ''}`;
        throw status === 429 || status >= 500 || !status
          ? new Unavailable(message)
          : new Error(message);
      }
      const u = response?.usage ?? {};
      // Cache reads are billed at a tenth; count them as such, as the site's runtime does.
      tokens +=
        Number(u.input_tokens ?? 0) +
        Number(u.output_tokens ?? 0) +
        Number(u.cache_creation_input_tokens ?? 0) +
        Math.round(Number(u.cache_read_input_tokens ?? 0) * 0.1);
      if (!offering || response.stop_reason !== 'tool_use') break;
      messages.push({ role: 'assistant', content: response.content });
      const results: any[] = [];
      for (const block of response.content as any[]) {
        if (block.type !== 'tool_use') continue;
        const spec = offered!.tools.find((t) => t.name === block.name);
        if (spec) used.add(spec.server);
        const content = spec
          ? await offered!.call(spec.name, (block.input ?? {}) as Record<string, unknown>)
          : 'There is no tool by that name.';
        results.push({ type: 'tool_result', tool_use_id: block.id, content });
      }
      messages.push({ role: 'user', content: results });
    }
    if (response?.stop_reason === 'refusal')
      return {
        result: { reply: "I can't help with that one.", tokens },
        dollars: 0,
      };
    const text = (response?.content as any[] | undefined)
      ?.filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('');
    let parsed: any = {};
    let malformed = false;
    try {
      parsed = JSON.parse(text || '{}');
      malformed = !parsed || typeof parsed !== 'object' || Array.isArray(parsed);
    } catch {
      parsed = { reply: String(text ?? '') };
      malformed = true;
    }
    if (malformed && response?.stop_reason === 'max_tokens') {
      parsed = {
        reply:
          "My answer ran past its length limit before it was finished, so I haven't suggested anything. Ask for one part of the page at a time.",
      };
      malformed = false;
    }
    return {
      result: {
        ...readResult(parsed),
        tokens,
        ...(used.size ? { used: [...used] } : {}),
        ...(malformed ? { malformed } : {}),
      },
      dollars: 0,
    };
  };
}
