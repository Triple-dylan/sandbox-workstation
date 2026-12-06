/** Every application agent uses this model. No environment, client or per-agent override. */
export const AGENT_MODEL = 'gpt-6-luna';

/**
 * Only when OpenAI cannot answer (busy after waiting, out of credit, down or unreachable), agents
 * answer with this model through Dylan's Nous Research key instead, and the reply says so. Nous has
 * retired its own Hermes models; this is Claude Sonnet 5.5 on Nous's router (Dylan's choice).
 */
export const FALLBACK_MODEL = 'anthropic/claude-sonnet-5.5';
export const FALLBACK_LABEL = 'Claude Sonnet 5.5';
export const FALLBACK_RUNTIME = 'nous';
const NOUS_BASE_URL = 'https://inference-api.nousresearch.com/v1';

import { readResult, taskPrompt } from './prompt.ts';
import {
  BudgetExceeded,
  type AgentResult,
  type AgentRuntime,
  type AgentTask,
  type ToolBox,
} from './runtime.ts';
import { plainDetail, ProviderBusy, sendWithRetry, type Sleep } from './retry.ts';

type Options = {
  apiKey: string;
  dailyTokenLimit: number;
  usageToday: () => number | Promise<number>;
  addUsage: (tokens: number) => void | Promise<void>;
  fetch?: typeof fetch;
  baseUrl?: string;
  /** How to wait between tries when OpenAI is busy; tests pass one that does not really wait. */
  sleep?: Sleep;
  /** Nous Research, used only when OpenAI cannot answer. */
  fallback?: {
    apiKey: string;
    fetch?: typeof fetch;
    baseUrl?: string;
    /** Records what the fallback used, so its prepaid credit can be watched. */
    addUsage: (tokens: number, dollars: number) => void | Promise<void>;
  };
};

/** OpenAI could not answer at all, as opposed to answering badly: the fallback may step in. */
export class Unavailable extends Error {}

/**
 * The exact shape every answer must take. Strict mode makes the model fill every field (null or
 * empty when unused), so answers can't drift into prose or invent fields.
 */
const nullable = (schema: Record<string, unknown>) => ({ anyOf: [schema, { type: 'null' }] });
export const answerSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['reply', 'replies', 'sources', 'proposal', 'handoff', 'orientation', 'skip'],
  properties: {
    reply: { type: 'string' },
    replies: { type: 'array', items: { type: 'string' } },
    sources: { type: 'array', items: { type: 'string' } },
    proposal: nullable({
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'title', 'body'],
      properties: {
        kind: {
          type: 'string',
          enum: [
            'create-doc',
            'edit-doc',
            'edit-cells',
            'sheet-ops',
            'edit-canvas',
            'create-agent',
            'add-step',
            'add-goal',
            'set-goal',
            'create-skill',
          ],
        },
        title: { type: 'string' },
        body: { type: 'string' },
      },
    }),
    handoff: nullable({
      type: 'object',
      additionalProperties: false,
      required: ['to', 'request'],
      properties: { to: { type: 'string' }, request: { type: 'string' } },
    }),
    orientation: nullable({ type: 'string' }),
    skip: { type: 'boolean' },
  },
} as const;

export function createOpenAIRuntime(options: Options): AgentRuntime {
  const openai = provider({
    name: 'OpenAI',
    model: AGENT_MODEL,
    apiKey: options.apiKey,
    baseUrl: options.baseUrl ?? 'https://api.openai.com/v1',
    fetch: options.fetch ?? fetch,
    sleep: options.sleep,
    retry: true,
    toolsWithoutReasoning: true,
  });
  const fallback = options.fallback
    ? provider({
        name: FALLBACK_LABEL,
        model: FALLBACK_MODEL,
        apiKey: options.fallback.apiKey,
        baseUrl: options.fallback.baseUrl ?? NOUS_BASE_URL,
        fetch: options.fallback.fetch ?? fetch,
        // OpenAI has already been waited on; the fallback is asked once.
        retry: false,
      })
    : null;
  return {
    id: 'openai',
    label: 'OpenAI',
    model: AGENT_MODEL,
    ...(fallback ? { fallback: FALLBACK_LABEL } : {}),
    async run(task: AgentTask, tools?: ToolBox | null): Promise<AgentResult> {
      if ((await options.usageToday()) >= options.dailyTokenLimit)
        throw new BudgetExceeded(`Daily token budget of ${options.dailyTokenLimit} reached.`);
      let answer: Answer;
      try {
        answer = await openai(task, tools);
      } catch (error) {
        if (!fallback || !(error instanceof Unavailable)) throw error;
        try {
          answer = await fallback(task, tools);
        } catch (second) {
          throw new Error(
            `${error.message} The ${FALLBACK_LABEL} fallback could not answer either: ${second instanceof Error ? second.message : 'unknown error'}`,
          );
        }
        await options.addUsage(answer.result.tokens ?? 0);
        await options.fallback!.addUsage(answer.result.tokens ?? 0, answer.dollars);
        return { ...answer.result, runtime: FALLBACK_RUNTIME };
      }
      await options.addUsage(answer.result.tokens ?? 0);
      return answer.result;
    },
  };
}

export type Answer = { result: AgentResult; dollars: number };
/** Rounds of tool calls in one answer before the model must answer with what it has. */
const MAX_TOOL_ROUNDS = 4;

/** One OpenAI-compatible chat endpoint that answers a task in the strict answer shape. */
export function provider(p: {
  name: string;
  model: string;
  apiKey: string;
  baseUrl: string;
  fetch: typeof fetch;
  sleep?: Sleep;
  retry: boolean;
  /**
   * gpt-6-luna takes function tools on this endpoint only with reasoning off, so rounds that offer
   * tools turn it off, and the answer itself is always written in a round without them.
   */
  toolsWithoutReasoning?: boolean;
}) {
  // If the model ever refuses the strict schema, fall back to plain JSON mode for this server's life.
  let strict = true;
  const format = () =>
    strict
      ? { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema: answerSchema } }
      : { type: 'json_object' };
  return async (task: AgentTask, toolbox?: ToolBox | null): Promise<Answer> => {
    const offered = toolbox?.tools.length ? toolbox : null;
    // The whole prompt in one message, steady parts first, so the provider's prefix cache applies.
    const messages: any[] = [{ role: 'user', content: taskPrompt(task) }];
    const once = (withTools: boolean) => () =>
      p.fetch(`${p.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${p.apiKey}` },
        body: JSON.stringify({
          model: p.model,
          response_format: format(),
          // Room for a whole page rewritten as a suggestion, plus the model's reasoning. At 900 a
          // whole-page draft ran out and came back empty (2026-12-03). Only tokens used are billed.
          max_completion_tokens: 8000,
          // The whole prompt in one message, steady parts first, so the provider's prefix cache
          // applies; tool rounds add their calls and results after it.
          messages,
          ...(offered && withTools
            ? {
                ...(p.toolsWithoutReasoning ? { reasoning_effort: 'none' } : {}),
                tools: offered.tools.map((t) => ({
                  type: 'function',
                  function: { name: t.name, description: t.description, parameters: t.parameters },
                })),
              }
            : {}),
        }),
        signal: AbortSignal.timeout(45_000),
      });
    const send = async (withTools: boolean) => {
      try {
        return await (p.retry ? sendWithRetry(once(withTools), p.sleep) : once(withTools)());
      } catch (error) {
        if (error instanceof ProviderBusy) throw new Unavailable(error.message);
        // Never reached it: no connection, or no answer in time.
        throw new Unavailable(`${p.name} could not be reached.`);
      }
    };
    const ask = async (withTools: boolean) => {
      let response = await send(withTools);
      if (response.status === 400 && strict) {
        const text = await response.clone().text();
        if (/response_format|json_schema/i.test(text)) {
          strict = false;
          response = await send(withTools);
        }
      }
      if (!response.ok) {
        // Never include request headers or the key; status and a short API message only.
        let detail = '';
        try {
          const body = (await response.json()) as any;
          detail = plainDetail(String(body?.error?.message ?? body?.message ?? ''));
        } catch {}
        const message = `${p.name} request failed (${response.status})${detail ? `: ${detail}` : ''}`;
        throw response.status === 429 || response.status >= 500
          ? new Unavailable(message)
          : new Error(message);
      }
      return (await response.json()) as any;
    };
    let tokens = 0;
    let dollars = 0;
    const used = new Set<string>();
    let data: any;
    // Up to four rounds of tool calls, then an answer in a round without tools, so it always ends.
    for (let round = 0; ; round++) {
      const offering = !!offered && round < MAX_TOOL_ROUNDS;
      data = await ask(offering);
      // Tokens served from the provider's cache are billed at a fraction; count them as such.
      const cached = Number(data?.usage?.prompt_tokens_details?.cached_tokens ?? 0);
      tokens += Math.max(0, Number(data?.usage?.total_tokens ?? 0) - Math.round(cached * 0.5));
      // Nous reports what each call cost; OpenAI does not.
      dollars += Math.max(0, Number(data?.usage?.cost ?? 0)) || 0;
      if (!offering || !offered) break;
      const message = data?.choices?.[0]?.message;
      const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
      if (!calls.length) {
        // No tools wanted. An answer written with reasoning off is written again without them.
        if (p.toolsWithoutReasoning) round = MAX_TOOL_ROUNDS - 1;
        else break;
        continue;
      }
      messages.push({ role: 'assistant', content: message.content ?? null, tool_calls: calls });
      for (const call of calls) {
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(call.function?.arguments || '{}');
        } catch {}
        const spec = offered.tools.find((t) => t.name === call.function?.name);
        if (spec) used.add(spec.server);
        const content = spec
          ? await offered.call(spec.name, args)
          : 'There is no tool by that name.';
        messages.push({ role: 'tool', tool_call_id: call.id, content });
      }
    }
    let parsed: any = {};
    let malformed = false;
    try {
      parsed = JSON.parse(data?.choices?.[0]?.message?.content ?? '{}');
      malformed = !parsed || typeof parsed !== 'object' || Array.isArray(parsed);
    } catch {
      // Plain prose instead of JSON: keep it as the reply in case the retry does no better.
      parsed = { reply: String(data?.choices?.[0]?.message?.content ?? '') };
      malformed = true;
    }
    const finish = data?.choices?.[0]?.finish_reason;
    // An answer cut off at the length limit would be cut off again on a retry: say so plainly.
    if (malformed && finish === 'length') {
      parsed = {
        reply:
          "My answer ran past its length limit before it was finished, so I haven't suggested anything. Ask for one part of the page at a time.",
      };
      malformed = false;
    }
    // Say why an answer was unusable, so the server log has the real reason. Never the content.
    if (malformed || finish === 'length')
      console.warn(
        `${p.name} answer was not usable: finish ${finish ?? 'unknown'}, ${String(data?.choices?.[0]?.message?.content ?? '').length} characters.`,
      );
    return {
      result: {
        ...readResult(parsed),
        tokens,
        ...(used.size ? { used: [...used] } : {}),
        ...(malformed ? { malformed } : {}),
      },
      dollars,
    };
  };
}
