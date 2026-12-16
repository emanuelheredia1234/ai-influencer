/**
 * Model adapter (ARCHITECTURE §7 llm/). One entry point, `generateJson`: the model can only
 * fill a schema. No tools, ever. Source text reaches a model only inside the
 * untrusted-document envelope (`prompt.ts`), and the answer is validated with zod on our side.
 *
 * Selection per call: demo workspace or no credential → simulator. Otherwise LLM_PROVIDER if
 * set, else the first of Anthropic, Gemini with a credential (`resolveCredential`). LLM_MODEL
 * overrides the provider's default model.
 *
 * Every call (success or failure, simulator included) writes one `ai_requests` row; real
 * providers also add their estimated cost to the month's AI spend (`recordAiSpend`), in the
 * same transaction. Prompts and document text are never stored.
 */
import { z } from 'zod';
import { currentScope, schema as dbSchema } from '@/db/client';
import type { WorkflowName } from '@/db/types';
import { maskSecret } from '@/lib/crypto';
import { env } from '@/lib/env';
import { ValidationError } from '@/lib/errors';
import { contentHash } from '@/lib/hash';
import { newId } from '@/lib/ids';
import { recordAiSpend, type Ctx } from '@/server/core';
import { resolveCredential, type ResolvedCredential } from '../credentials';
import type { ConnectionStatus } from '../types';
import type { FetchLike, LlmAdapter, ProviderCallResult, SleepLike } from './adapter';
import { ANTHROPIC_DEFAULT_MODEL, createAnthropicAdapter } from './anthropic';
import { LlmError, type LlmErrorCode, type LlmProviderId } from './errors';
import { createGeminiAdapter, GEMINI_DEFAULT_MODEL } from './gemini';
import { estimateCostMicros, loadPriceTable, priceFor } from './pricing';
import { buildSystem, buildUserText, estimateTokens, parseModelJson, retryInstruction, schemaConversionProblem, type LlmDocument } from './prompt';
import { getSimulatorHandler, SIMULATOR_MODEL } from './simulator';

export { LlmError, isLlmError, type LlmErrorCode, type LlmProviderId } from './errors';
export { scanForInstructions, type InstructionMatch, type InstructionScan } from './scan';
export { registerSimulator, listSimulatedPurposes, SIMULATOR_MODEL, type SimulatorHandler, type SimulatorInput } from './simulator';
export { ANTHROPIC_DEFAULT_MODEL } from './anthropic';
export { GEMINI_DEFAULT_MODEL } from './gemini';
export { DEFAULT_PRICES, loadPriceTable, priceFor, type PriceLookup, type PriceRow } from './pricing';
export type { LlmDocument } from './prompt';

const { aiRequests } = dbSchema;

export const DEFAULT_MAX_OUTPUT_TOKENS = 8192;
const MAX_OUTPUT_TOKENS_CAP = 16_000; // non-streaming requests above ~16K risk HTTP timeouts
const MAX_DOCUMENT_CHARS = 2_000_000;

export interface GenerateJsonInput<T> {
  /** Machine label, e.g. `offer_extraction`. Selects the simulator handler. */
  purpose: string;
  workflow: WorkflowName;
  /** Trusted operator text. Never put document text here. */
  system: string;
  /** Untrusted sources, sent as data. */
  documents: readonly LlmDocument[];
  /** Trusted task text, placed after the documents. */
  instruction: string;
  /** zod schema. Prefer `.nullable()` over `.optional()` so every key is required. */
  schema: z.ZodType<T>;
  /** Hard cap on output tokens, thinking included. Default 8192, max 16000. */
  maxOutputTokens?: number;
  jobId?: string | null;
  signal?: AbortSignal;
}

export interface LlmCallMeta {
  provider: LlmProviderId;
  /** The model asked for. */
  model: string;
  /** The model the provider reports as having answered (differs after a refusal fallback). */
  modelVersion: string;
  /** Summed over attempts (a schema retry is a second provider call). */
  inputTokens: number;
  outputTokens: number;
  /** Estimated cost in integer micro-USD from the local price table. 0 for the simulator. */
  costMicros: number;
  /**
   * Where the price came from: `table` (the model's own row), `fallback` (the model has no row,
   * so the provider's most expensive row was used: an over-estimate, never free), `none` (simulator).
   */
  priceSource: 'table' | 'fallback' | 'none';
  durationMs: number;
  simulated: boolean;
  requestId: string | null;
  /** Provider calls made: 1, or 2 after a rejected answer. */
  attempts: number;
}

export interface GenerateJsonResult<T> {
  data: T;
  meta: LlmCallMeta;
}

/** Test and diagnostics hooks. Production callers pass nothing. */
export interface LlmCallOptions {
  fetch?: FetchLike;
  sleep?: SleepLike;
  /** Default 60 s. */
  timeoutMs?: number;
  /** Anthropic SDK retries (default 1). */
  anthropicMaxRetries?: number;
}

export type LlmSelection =
  | { provider: 'simulator'; model: string; credential: null; reason: 'demo' | 'env_simulator' | 'no_credential'; requested: LlmProviderId | null }
  | { provider: 'anthropic' | 'gemini'; model: string; credential: ResolvedCredential; reason: 'env_provider' | 'first_credential'; requested: LlmProviderId | null };

function defaultModel(provider: 'anthropic' | 'gemini'): string {
  return env.llmModel ?? (provider === 'anthropic' ? ANTHROPIC_DEFAULT_MODEL : GEMINI_DEFAULT_MODEL);
}

/** Which provider and model a call in this workspace would use right now. */
export async function resolveLlmSelection(ctx: Ctx): Promise<LlmSelection> {
  const requested = env.llmProvider ?? null;
  const sim = (reason: 'demo' | 'env_simulator' | 'no_credential'): LlmSelection => ({
    provider: 'simulator',
    model: SIMULATOR_MODEL,
    credential: null,
    reason,
    requested,
  });
  if (ctx.workspace.isDemo) return sim('demo');
  if (requested === 'simulator') return sim('env_simulator');
  if (requested === 'anthropic' || requested === 'gemini') {
    const credential = await resolveCredential(ctx, requested);
    return credential
      ? { provider: requested, model: defaultModel(requested), credential, reason: 'env_provider', requested }
      : sim('no_credential');
  }
  for (const provider of ['anthropic', 'gemini'] as const) {
    const credential = await resolveCredential(ctx, provider);
    if (credential) return { provider, model: defaultModel(provider), credential, reason: 'first_credential', requested };
  }
  return sim('no_credential');
}

const DocumentSchema = z.object({
  id: z.string().min(1).max(200),
  label: z.string().max(300),
  text: z.string(),
});

const InputSchema = z.object({
  purpose: z.string().regex(/^[a-z][a-z0-9_.:-]{0,79}$/, 'purpose must be a short lowercase label'),
  workflow: z.string().min(1),
  system: z.string().min(1).max(20_000),
  documents: z.array(DocumentSchema).max(50),
  instruction: z.string().min(1).max(20_000),
  maxOutputTokens: z.number().int().min(16).max(MAX_OUTPUT_TOKENS_CAP).optional(),
  jobId: z.string().max(100).nullable().optional(),
});

interface AttemptUsage {
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
  priceSource: 'table' | 'fallback' | 'none';
}

const warnedUnpriced = new Set<string>();

function addUsage(total: AttemptUsage, r: ProviderCallResult, provider: 'anthropic' | 'gemini', model: string, at: Date): void {
  const price = priceFor(loadPriceTable(), provider, [r.modelVersion, model], at);
  if (price.source === 'fallback') {
    total.priceSource = 'fallback';
    const key = `${provider}:${r.modelVersion}`;
    if (!warnedUnpriced.has(key)) {
      warnedUnpriced.add(key);
      console.warn(
        `No price row for ${provider} model "${r.modelVersion.slice(0, 80)}"; its cost is estimated at the provider's highest listed price. Add a row through LLM_PRICE_OVERRIDES.`,
      );
    }
  } else if (total.priceSource === 'none') {
    total.priceSource = 'table';
  }
  total.inputTokens += r.inputTokens;
  total.outputTokens += r.outputTokens;
  total.costMicros += estimateCostMicros(price.row, r).micros;
}

function schemaError(provider: LlmProviderId, problem: string): LlmError {
  return new LlmError(
    provider,
    'bad_request',
    `The output schema cannot be sent to a model (${problem}). Describe what the model writes with JSON types (for a date, z.iso.datetime(), transformed if needed); z.date(), z.bigint() and custom types are not allowed.`,
  );
}

function createAdapter(selection: Extract<LlmSelection, { provider: 'anthropic' | 'gemini' }>, options: LlmCallOptions): LlmAdapter {
  if (selection.provider === 'anthropic') {
    return createAnthropicAdapter({
      apiKey: selection.credential.secret,
      model: selection.model,
      timeoutMs: options.timeoutMs,
      maxRetries: options.anthropicMaxRetries,
      fetch: options.fetch,
    });
  }
  return createGeminiAdapter({
    apiKey: selection.credential.secret,
    model: selection.model,
    timeoutMs: options.timeoutMs,
    fetch: options.fetch,
    sleep: options.sleep,
  });
}

interface RecordInput {
  provider: LlmProviderId;
  model: string;
  modelVersion: string | null;
  purpose: string;
  workflow: WorkflowName;
  usage: AttemptUsage;
  durationMs: number;
  error: LlmError | null;
  jobId: string | null;
}

function rowStatus(error: LlmError | null): 'ok' | 'error' | 'rejected' {
  if (!error) return 'ok';
  return error.code === 'invalid_output' || error.code === 'refused' ? 'rejected' : 'error';
}

async function recordRequest(ctx: Ctx, r: RecordInput): Promise<void> {
  await ctx.db(async (tx) => {
    await tx.insert(aiRequests).values({
      id: newId('aiRequest'),
      workspaceId: ctx.workspaceId,
      provider: r.provider,
      model: r.model,
      modelVersion: r.modelVersion,
      purpose: r.purpose,
      workflow: r.workflow,
      inputTokens: r.usage.inputTokens,
      outputTokens: r.usage.outputTokens,
      costMicros: r.usage.costMicros,
      durationMs: Math.max(0, Math.round(r.durationMs)),
      status: rowStatus(r.error),
      error: r.error ? `${r.error.code}: ${r.error.message}`.slice(0, 500) : null,
      jobId: r.jobId,
      createdAt: ctx.now(),
    });
    if (r.provider !== 'simulator' && r.usage.costMicros > 0) await recordAiSpend(ctx, r.usage.costMicros);
  });
}

/**
 * Ask a model for JSON that matches `schema`. On invalid JSON or a schema mismatch the call is
 * retried once with the validation error appended to the instruction, then fails with
 * LlmError('invalid_output'). Must not be called inside an open `ctx.db` (it does network I/O).
 */
export async function generateJson<T>(ctx: Ctx, input: GenerateJsonInput<T>, options: LlmCallOptions = {}): Promise<GenerateJsonResult<T>> {
  const checked = InputSchema.safeParse(input);
  if (!checked.success) {
    throw new ValidationError(`generateJson: ${checked.error.issues[0]?.path.join('.') ?? 'input'} ${checked.error.issues[0]?.message ?? 'is invalid'}`);
  }
  const totalChars = input.documents.reduce((n, d) => n + d.text.length, 0);
  if (totalChars > MAX_DOCUMENT_CHARS) throw new ValidationError('generateJson: the documents are too long for one model call.');
  if (currentScope()) {
    throw new Error('generateJson must not run inside a database transaction: it waits on the network. Read first, call the model, then write.');
  }

  const selection = await resolveLlmSelection(ctx);
  const started = ctx.now().getTime();
  const elapsed = () => ctx.now().getTime() - started;
  const maxOutputTokens = input.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  const usage: AttemptUsage = { inputTokens: 0, outputTokens: 0, costMicros: 0, priceSource: 'none' };
  const base = { purpose: input.purpose, workflow: input.workflow, jobId: input.jobId ?? null };

  if (selection.provider === 'simulator') {
    let error: LlmError | null = null;
    let data: T | undefined;
    let outputChars = 0;
    try {
      if (input.signal?.aborted) throw new LlmError('simulator', 'cancelled', 'The model request was cancelled.');
      // Same check as for a real provider, so a schema that would fail in production fails in demo too.
      const problem = schemaConversionProblem(input.schema);
      if (problem) throw schemaError('simulator', problem);
      const handler = getSimulatorHandler(input.purpose);
      if (!handler) {
        throw new LlmError(
          'simulator',
          'no_simulator',
          `No simulator is registered for purpose "${input.purpose}". The owning domain must call registerSimulator("${input.purpose}", …).`,
        );
      }
      const candidate = await handler({
        purpose: input.purpose,
        workflow: input.workflow,
        system: input.system,
        documents: input.documents,
        instruction: input.instruction,
        now: ctx.now(),
        workspaceId: ctx.workspaceId,
      });
      let text: string;
      try {
        text = JSON.stringify(candidate) ?? 'undefined';
      } catch {
        text = 'not serialisable';
      }
      outputChars = text.length;
      const parsed = parseModelJson(input.schema, text);
      if (!parsed.ok) throw new LlmError('simulator', 'invalid_output', `The simulator handler for "${input.purpose}" returned an invalid value: ${parsed.reason}`);
      data = parsed.data;
    } catch (err) {
      error = err instanceof LlmError ? err : new LlmError('simulator', 'invalid_output', `The simulator handler for "${input.purpose}" threw.`, { cause: err });
    }
    usage.inputTokens = estimateTokens(buildSystem(input.system).length + buildUserText(input.documents, input.instruction).length);
    usage.outputTokens = estimateTokens(outputChars);
    const durationMs = elapsed();
    await recordRequest(ctx, { ...base, provider: 'simulator', model: SIMULATOR_MODEL, modelVersion: SIMULATOR_MODEL, usage, durationMs, error });
    if (error) throw error;
    const requestId = `sim_${contentHash({ p: input.purpose, t: ctx.now().toISOString(), w: ctx.workspaceId, i: input.instruction, d: input.documents }).slice(0, 16)}`;
    return {
      data: data as T,
      meta: {
        provider: 'simulator',
        model: SIMULATOR_MODEL,
        modelVersion: SIMULATOR_MODEL,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        costMicros: 0,
        priceSource: 'none',
        durationMs,
        simulated: true,
        requestId,
        attempts: 1,
      },
    };
  }

  const adapter = createAdapter(selection, options);
  let modelVersion: string | null = null;
  let requestId: string | null = null;
  let attempts = 0;
  let reason: string | null = null;
  try {
    if (input.signal?.aborted) throw new LlmError(selection.provider, 'cancelled', 'The model request was cancelled.');
    const problem = schemaConversionProblem(input.schema);
    if (problem) throw schemaError(selection.provider, problem);
    while (attempts < 2) {
      attempts++;
      const result = await adapter.call({
        system: input.system,
        documents: input.documents,
        instruction: reason ? retryInstruction(input.instruction, reason) : input.instruction,
        schema: input.schema,
        maxOutputTokens,
        signal: input.signal,
      });
      addUsage(usage, result, selection.provider, selection.model, ctx.now());
      modelVersion = result.modelVersion;
      requestId = result.requestId ?? requestId;
      if (result.outcome === 'refused') {
        throw new LlmError(selection.provider, 'refused', `The model declined the request (${result.outcomeDetail ?? 'no reason given'}).`, {
          providerStatus: 200,
          requestId,
        });
      }
      if (result.outcome === 'truncated') {
        throw new LlmError(selection.provider, 'truncated', `The answer hit the output limit of ${maxOutputTokens} tokens (${result.outcomeDetail ?? 'truncated'}).`, {
          providerStatus: 200,
          requestId,
        });
      }
      const parsed = parseModelJson(input.schema, result.text);
      if (parsed.ok) {
        const durationMs = elapsed();
        await recordRequest(ctx, { ...base, provider: selection.provider, model: selection.model, modelVersion, usage, durationMs, error: null });
        return {
          data: parsed.data,
          meta: {
            provider: selection.provider,
            model: selection.model,
            modelVersion: modelVersion ?? selection.model,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            costMicros: usage.costMicros,
            priceSource: usage.priceSource,
            durationMs,
            simulated: false,
            requestId,
            attempts,
          },
        };
      }
      reason = parsed.reason;
    }
    throw new LlmError(selection.provider, 'invalid_output', `The model answered twice without matching the schema: ${reason ?? 'unknown reason'}`, {
      providerStatus: 200,
      requestId,
    });
  } catch (err) {
    const error =
      err instanceof LlmError ? err : new LlmError(selection.provider, 'unavailable', 'The model request failed unexpectedly.', { cause: err });
    await recordRequest(ctx, { ...base, provider: selection.provider, model: selection.model, modelVersion, usage, durationMs: elapsed(), error });
    throw error;
  }
}

/* ───────────── connection status ───────────── */

const PROVIDER_LABEL: Record<'anthropic' | 'gemini', string> = { anthropic: 'Anthropic', gemini: 'Google Gemini' };
const ADD_KEY = 'Add an Anthropic or Gemini API key on Settings → Connections.';

function simulatedStatus(selection: Extract<LlmSelection, { provider: 'simulator' }>): ConnectionStatus {
  const common = { key: 'llm' as const, label: 'Simulator', mode: 'simulated' as const, source: 'none' as const };
  if (selection.reason === 'demo') {
    return { ...common, detail: 'The sample workspace always uses the built-in model simulator. Its answers are fixed stand-ins, not model output.' };
  }
  if (selection.reason === 'env_simulator') {
    return { ...common, detail: 'LLM_PROVIDER is set to simulator, so answers come from built-in stand-ins, not a model.' };
  }
  if (selection.requested === 'anthropic' || selection.requested === 'gemini') {
    return {
      ...common,
      detail: `LLM_PROVIDER asks for ${PROVIDER_LABEL[selection.requested]}, but no key for it is set, so answers come from built-in stand-ins.`,
      action: `Add a ${PROVIDER_LABEL[selection.requested]} API key on Settings → Connections.`,
    };
  }
  return { ...common, detail: 'No model key is set, so answers come from built-in stand-ins, not a model.', action: ADD_KEY };
}

function liveStatus(selection: Extract<LlmSelection, { provider: 'anthropic' | 'gemini' }>, detail?: string): ConnectionStatus {
  return {
    key: 'llm',
    label: PROVIDER_LABEL[selection.provider],
    mode: 'live',
    detail: detail ?? `Model ${selection.model}. Each call is logged with its token count and an estimated cost from list prices.`,
    source: selection.credential.source,
    masked: maskSecret(selection.credential.secret),
  };
}

/** Live when a real key resolves, simulated otherwise. Makes no network call. */
export async function describeLlmConnection(ctx: Ctx): Promise<ConnectionStatus> {
  const selection = await resolveLlmSelection(ctx);
  return selection.provider === 'simulator' ? simulatedStatus(selection) : liveStatus(selection);
}

const ACTION_FOR: Partial<Record<LlmErrorCode, string>> = {
  auth: 'Check the API key on Settings → Connections; the provider rejected it.',
  no_credit: "Add credit to the provider account; until then model work stops.",
  rate_limited: 'Wait a minute and check again.',
  unavailable: 'Check again later; the provider did not answer.',
};

/**
 * One tiny real call (logged like any other) to prove the key works. Mode `error` only comes
 * from here. The simulator needs no check.
 */
export async function checkLlmConnection(ctx: Ctx, options: LlmCallOptions = {}): Promise<ConnectionStatus> {
  const selection = await resolveLlmSelection(ctx);
  if (selection.provider === 'simulator') return simulatedStatus(selection);
  try {
    const { meta } = await generateJson(
      ctx,
      {
        purpose: 'connection_check',
        workflow: 'system',
        system: 'You confirm that an API connection works.',
        documents: [],
        instruction: 'Return {"ok": true}.',
        schema: z.object({ ok: z.boolean() }),
        maxOutputTokens: 2048,
      },
      options,
    );
    return liveStatus(selection, `Checked: ${meta.modelVersion} answered in ${meta.durationMs} ms.`);
  } catch (err) {
    if (!(err instanceof LlmError)) throw err;
    return {
      ...liveStatus(selection),
      mode: 'error',
      detail: `${PROVIDER_LABEL[selection.provider]} check failed: ${err.message}`,
      action: ACTION_FOR[err.code] ?? 'Check the provider settings and try again.',
    };
  }
}
