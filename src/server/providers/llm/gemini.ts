/**
 * Gemini adapter: one plain `fetch` to `generateContent` (stateless; the Interactions API
 * stores requests by default).
 *
 * - `responseMimeType: application/json` + `responseJsonSchema` (documented subset).
 * - Key in the `x-goog-api-key` header, never in the URL.
 * - No temperature / topP / topK (deprecated on these models), no trailing model turn.
 * - Errors branch on the HTTP status: RESOURCE_EXHAUSTED is used by both 429 (rate limit,
 *   retry) and 402 (prepaid credit depleted, do not retry). An invalid key is a 400 with
 *   reason API_KEY_INVALID, not a 401.
 * - Every response is validated with zod before it is read.
 */
import { z } from 'zod';
import {
  DEFAULT_TIMEOUT_MS,
  defaultSleep,
  retryDelayMs,
  type FetchLike,
  type LlmAdapter,
  type ProviderCallInput,
  type ProviderCallResult,
  type SleepLike,
} from './adapter';
import { LlmError, type LlmErrorCode } from './errors';
import { buildSystem, buildUserText, toGeminiJsonSchema } from './prompt';

export const GEMINI_DEFAULT_MODEL = 'gemini-3.5-flash-lite';
export const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com';

export interface GeminiAdapterOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetch?: FetchLike;
  sleep?: SleepLike;
}

const count = z.number().int().nonnegative().optional();

/** The part of the v1beta GenerateContentResponse we read. Unknown fields are allowed. */
export const GeminiResponseSchema = z.object({
  candidates: z
    .array(
      z.object({
        content: z
          .object({ parts: z.array(z.object({ text: z.string().optional(), thought: z.boolean().optional() })).optional() })
          .optional(),
        finishReason: z.string().optional(),
      }),
    )
    .optional(),
  promptFeedback: z.object({ blockReason: z.string().optional() }).optional(),
  usageMetadata: z
    .object({
      promptTokenCount: count,
      cachedContentTokenCount: count,
      candidatesTokenCount: count,
      thoughtsTokenCount: count,
      toolUsePromptTokenCount: count,
    })
    .optional(),
  modelVersion: z.string().optional(),
  responseId: z.string().optional(),
});

const GeminiErrorSchema = z.object({
  error: z.looseObject({
    code: z.number().optional(),
    status: z.string().optional(),
    details: z.array(z.looseObject({ reason: z.string().optional() })).optional(),
  }),
});

const BLOCKED_FINISH = new Set(['SAFETY', 'RECITATION', 'LANGUAGE', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY']);

export function buildGeminiRequestBody(input: ProviderCallInput) {
  return {
    systemInstruction: { parts: [{ text: buildSystem(input.system) }] },
    contents: [{ role: 'user', parts: [{ text: buildUserText(input.documents, input.instruction) }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseJsonSchema: toGeminiJsonSchema(input.schema),
      maxOutputTokens: input.maxOutputTokens,
    },
  };
}

export function createGeminiAdapter(opts: GeminiAdapterOptions): LlmAdapter {
  const model = opts.model ?? GEMINI_DEFAULT_MODEL;
  const baseUrl = opts.baseUrl ?? GEMINI_BASE_URL;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const doFetch: FetchLike = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? defaultSleep;

  return {
    provider: 'gemini',
    model,
    async call(input: ProviderCallInput): Promise<ProviderCallResult> {
      const url = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      const body = JSON.stringify(buildGeminiRequestBody(input));
      const deadline = AbortSignal.timeout(timeoutMs);
      const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;

      let lastError: LlmError | null = null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        if (attempt > 1) {
          await sleep(retryDelayMs(), signal);
          if (input.signal?.aborted) throw cancelled();
          if (deadline.aborted) throw lastError ?? timedOut();
        }
        let res: Response;
        let raw: string;
        try {
          res = await doFetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-goog-api-key': opts.apiKey },
            body,
            signal,
          });
          raw = await res.text();
        } catch (err) {
          if (input.signal?.aborted) throw cancelled(err);
          if (deadline.aborted) throw timedOut(err);
          lastError = new LlmError('gemini', 'unavailable', 'Gemini could not be reached.', { cause: err });
          continue;
        }
        if (!res.ok) {
          lastError = mapGeminiHttpError(res.status, raw);
          if (lastError.retryable) continue;
          throw lastError;
        }
        return toResult(raw, model);
      }
      throw lastError ?? new LlmError('gemini', 'unavailable', 'The Gemini request failed.');
    },
  };
}

function cancelled(cause?: unknown): LlmError {
  return new LlmError('gemini', 'cancelled', 'The model request was cancelled.', { cause });
}

function timedOut(cause?: unknown): LlmError {
  return new LlmError('gemini', 'unavailable', 'Gemini did not answer in time.', { cause });
}

function toResult(raw: string, model: string): ProviderCallResult {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    throw new LlmError('gemini', 'unavailable', 'Gemini returned a response that is not JSON.', { providerStatus: 200, cause: err });
  }
  const parsed = GeminiResponseSchema.safeParse(json);
  if (!parsed.success) {
    throw new LlmError('gemini', 'unavailable', 'Gemini returned a response in an unexpected shape.', { providerStatus: 200 });
  }
  const r = parsed.data;
  const u = r.usageMetadata ?? {};
  const thoughts = u.thoughtsTokenCount ?? 0;
  const common = {
    modelVersion: r.modelVersion ?? model,
    requestId: r.responseId ?? null,
    // promptTokenCount already includes cached tokens; thoughts are billed as output.
    inputTokens: (u.promptTokenCount ?? 0) + (u.toolUsePromptTokenCount ?? 0),
    cachedInputTokens: u.cachedContentTokenCount ?? 0,
    outputTokens: (u.candidatesTokenCount ?? 0) + thoughts,
  };
  // A blocked PROMPT is HTTP 200 with no candidates and promptFeedback.blockReason.
  if (r.promptFeedback?.blockReason) {
    return { ...common, outcome: 'refused', outcomeDetail: `prompt blocked (${safeToken(r.promptFeedback.blockReason)})`, text: '' };
  }
  const candidate = r.candidates?.[0];
  const finish = candidate?.finishReason ?? null;
  if (finish && BLOCKED_FINISH.has(finish)) {
    return { ...common, outcome: 'refused', outcomeDetail: `output blocked (${finish})`, text: '' };
  }
  if (finish === 'MAX_TOKENS') return { ...common, outcome: 'truncated', outcomeDetail: 'MAX_TOKENS', text: '' };
  const text = (candidate?.content?.parts ?? [])
    .filter((p) => !p.thought && typeof p.text === 'string')
    .map((p) => p.text)
    .join('');
  return { ...common, outcome: 'complete', outcomeDetail: finish ? safeToken(finish) : null, text };
}

function safeToken(value: string): string {
  return /^[A-Z_]{1,40}$/.test(value) ? value : 'OTHER';
}

/** HTTP error → LlmError. Branches on the status, never on the (untrusted) message text. */
export function mapGeminiHttpError(status: number, rawBody: string): LlmError {
  let errorStatus: string | null = null;
  let reason: string | null = null;
  try {
    const parsed = GeminiErrorSchema.safeParse(JSON.parse(rawBody));
    if (parsed.success) {
      errorStatus = parsed.data.error.status && /^[A-Z_]{1,40}$/.test(parsed.data.error.status) ? parsed.data.error.status : null;
      const r = parsed.data.error.details?.find((d) => d.reason)?.reason;
      reason = r && /^[A-Z_]{1,60}$/.test(r) ? r : null;
    }
  } catch {
    // non-JSON error page
  }
  const label = `Gemini returned HTTP ${status}${errorStatus ? ` ${errorStatus}` : ''}${reason ? ` (${reason})` : ''}.`;
  let code: LlmErrorCode;
  let tail: string;
  if (status === 402) {
    code = 'no_credit';
    tail = 'The prepaid credit is used up.';
  } else if (status === 401 || status === 403 || reason === 'API_KEY_INVALID') {
    code = 'auth';
    tail = 'The API key was rejected.';
  } else if (status === 429) {
    code = 'rate_limited';
    tail = 'Rate limited.';
  } else if (status === 408 || status >= 500) {
    code = 'unavailable';
    tail = 'The service is unavailable.';
  } else {
    code = 'bad_request';
    tail = 'The request was rejected.';
  }
  return new LlmError('gemini', code, `${label} ${tail}`, { providerStatus: status });
}
