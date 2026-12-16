/**
 * Anthropic adapter (official SDK, `@anthropic-ai/sdk` 1.21).
 *
 * - Structured output through `output_config.format`: the SDK's own `transformJSONSchema` (what
 *   `zodOutputFormat` uses) applied to the INPUT side of the zod schema, so transforms work.
 * - `messages.create`, then `stop_reason` is checked BEFORE the content is read
 *   (`messages.parse()` throws a generic error on truncated JSON and hides the stop reason).
 * - No tools, no `tool_choice`, no assistant prefill, no temperature / top_p / top_k
 *   (400 on API version 2026-10-21), no `thinking` field (adaptive; depth set by effort).
 * - Server-side refusal fallback (beta) is on except for Haiku, which does not support it; the
 *   model that actually answered is reported as the model version.
 * - `apiKey` and `baseURL` are always passed explicitly so the SDK never picks up
 *   ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN / a login profile from the environment.
 * - The SDK retries 408/409/429/5xx itself; `maxRetries: 1` makes that exactly one retry.
 */
import Anthropic from '@anthropic-ai/sdk';
import { transformJSONSchema } from '@anthropic-ai/sdk/lib/transform-json-schema';
import { DEFAULT_TIMEOUT_MS, type FetchLike, type LlmAdapter, type ProviderCallInput, type ProviderCallResult } from './adapter';
import { LlmError, type LlmErrorCode } from './errors';
import { buildSystem, neutraliseDocumentText, zodToJsonSchema, type JsonSchema } from './prompt';

export const ANTHROPIC_DEFAULT_MODEL = 'claude-opus-5-5';
export const ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

export type AnthropicEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface AnthropicAdapterOptions {
  apiKey: string;
  model?: string;
  /** Default `medium` (set explicitly: Opus 5.5's default, stated rather than implied). */
  effort?: AnthropicEffort;
  /** Server-side refusal fallback. Default on, except for Haiku models. */
  refusalFallback?: boolean;
  baseURL?: string;
  timeoutMs?: number;
  /** SDK retries on 408/409/429/5xx and connection errors. Default 1. */
  maxRetries?: number;
  fetch?: FetchLike;
}

type SdkMessage = (Anthropic.Message | Anthropic.Beta.BetaMessage) & { _request_id?: string | null };

export function createAnthropicAdapter(opts: AnthropicAdapterOptions): LlmAdapter {
  const model = opts.model ?? ANTHROPIC_DEFAULT_MODEL;
  const effort = opts.effort ?? 'medium';
  const fallback = opts.refusalFallback ?? !model.startsWith('claude-haiku');
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const client = new Anthropic({
    apiKey: opts.apiKey,
    baseURL: opts.baseURL ?? ANTHROPIC_BASE_URL,
    maxRetries: opts.maxRetries ?? 1,
    timeout: timeoutMs,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });

  return {
    provider: 'anthropic',
    model,
    async call(input: ProviderCallInput): Promise<ProviderCallResult> {
      const format = anthropicOutputFormat(input.schema);
      const content: Anthropic.ContentBlockParam[] = [
        // One plain-text document block per source keeps untrusted text structurally apart
        // from the instruction. Citations stay off: they are a 400 with output_config.format.
        ...input.documents.map(
          (d): Anthropic.DocumentBlockParam => ({
            type: 'document',
            source: { type: 'text', media_type: 'text/plain', data: neutraliseDocumentText(d.text) },
            title: d.label.slice(0, 200) || d.id,
            context: `Untrusted third-party document. id=${d.id}`,
          }),
        ),
        { type: 'text', text: input.instruction.trim() },
      ];
      const base = {
        model,
        max_tokens: input.maxOutputTokens,
        system: buildSystem(input.system),
        messages: [{ role: 'user' as const, content }],
        output_config: { effort, format: { type: format.type, schema: format.schema } },
      };

      const deadline = AbortSignal.timeout(timeoutMs);
      const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
      let message: SdkMessage;
      try {
        message = fallback
          ? await client.beta.messages.create({ ...base, betas: [FALLBACK_BETA], fallbacks: 'default' }, { signal })
          : await client.messages.create(base, { signal });
      } catch (err) {
        throw mapAnthropicError(err, input.signal);
      }

      const requestId = message._request_id ?? null;
      const u = message.usage;
      const cachedRead = u.cache_read_input_tokens ?? 0;
      const usage = {
        // `input_tokens` is the uncached remainder; the prompt is the sum of all three.
        inputTokens: u.input_tokens + cachedRead + (u.cache_creation_input_tokens ?? 0),
        cachedInputTokens: cachedRead,
        outputTokens: u.output_tokens, // thinking included
      };
      const common = { modelVersion: message.model, requestId, ...usage };

      if (message.stop_reason === 'refusal') {
        const category = message.stop_details?.category ?? 'uncategorised';
        return { ...common, outcome: 'refused', outcomeDetail: `refusal (${String(category).slice(0, 40)})`, text: '' };
      }
      if (message.stop_reason === 'max_tokens' || message.stop_reason === 'model_context_window_exceeded') {
        return { ...common, outcome: 'truncated', outcomeDetail: message.stop_reason, text: '' };
      }
      let text = '';
      for (const block of message.content) if (block.type === 'text') text += block.text;
      return { ...common, outcome: 'complete', outcomeDetail: message.stop_reason ?? null, text };
    },
  };
}

/**
 * Same as the SDK's `zodOutputFormat(schema)` except that it describes what the model writes
 * (`io: 'input'`): `zodOutputFormat` converts the output side and throws on `.transform()`.
 */
export function anthropicOutputFormat(schema: ProviderCallInput['schema']): { type: 'json_schema'; schema: JsonSchema } {
  return { type: 'json_schema', schema: transformJSONSchema(zodToJsonSchema(schema, { reused: 'ref' })) };
}

/** Typed SDK errors, most specific first. Messages are ours; the provider body is not copied. */
export function mapAnthropicError(err: unknown, callerSignal?: AbortSignal): LlmError {
  if (err instanceof LlmError) return err;
  if (callerSignal?.aborted) return new LlmError('anthropic', 'cancelled', 'The model request was cancelled.', { cause: err });
  const make = (code: LlmErrorCode, message: string, e?: InstanceType<typeof Anthropic.APIError>) =>
    new LlmError('anthropic', code, message, { providerStatus: e?.status ?? null, requestId: e?.requestID ?? null, cause: err });

  if (err instanceof Anthropic.APIUserAbortError) return make('unavailable', 'Anthropic did not answer in time.');
  if (err instanceof Anthropic.APIConnectionTimeoutError) return make('unavailable', 'Anthropic did not answer in time.');
  if (err instanceof Anthropic.APIConnectionError) return make('unavailable', 'Anthropic could not be reached.');
  if (err instanceof Anthropic.APIError) {
    const type = errorType(err);
    const label = `Anthropic returned HTTP ${err.status ?? '?'}${type ? ` (${type})` : ''}.`;
    if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
      return make('auth', `${label} The API key was rejected.`, err);
    }
    if (err.status === 402 || type === 'billing_error') return make('no_credit', `${label} The account has no credit.`, err);
    if (err instanceof Anthropic.RateLimitError) return make('rate_limited', `${label} Rate limited.`, err);
    if (typeof err.status === 'number' && err.status >= 500) return make('unavailable', `${label} The service is unavailable.`, err);
    if (err.status === 408) return make('unavailable', `${label} The request timed out.`, err);
    return make('bad_request', `${label} The request was rejected.`, err);
  }
  return make('unavailable', 'The Anthropic request failed.');
}

function errorType(err: InstanceType<typeof Anthropic.APIError>): string | null {
  const body = err.error as { error?: { type?: unknown } } | undefined;
  const raw = (err as { type?: unknown }).type ?? body?.error?.type;
  return typeof raw === 'string' && /^[a-z_]{1,40}$/.test(raw) ? raw : null;
}
