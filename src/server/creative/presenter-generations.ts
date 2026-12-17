/**
 * Presenter generations (presenter-video design §5.1, §6.4, §12): one row per request to an
 * outside presenter video service, and the `presenter_gen.run` job that drives it.
 *
 * Every paid call follows the same path:
 *   1. quote → `reserveCost` (task key `pgen:<id>`) → insert the row `reserved` (one transaction);
 *   2. the job prepares the exact request, then writes it ahead: the row becomes `submitting`,
 *      with the stored request and its hash, and that commits before anything is sent;
 *   3. submit → `submitted` (accepted), back to `reserved` (refused, nothing exists, retry),
 *      `failed` (refused for good), or an unknown outcome. After an unknown outcome the request
 *      is sent again only when the provider documents idempotency for it (Higgsfield generations,
 *      the simulator: the identical stored body with the same Idempotency-Key). Otherwise the row
 *      is `unknown`, its money stays reserved and the owner resolves it. Never resent;
 *   4. poll (every poll is a job retry; a Higgsfield webhook only moves the next poll forward)
 *      → download each output into private storage, stills of a clip at 10/50/90 %, settle the
 *      cost (billed, quoted or modeled), delete the provider's copy, and start any render that
 *      was waiting for this clip.
 *
 * Network calls, FFmpeg and file work never happen inside a transaction. Provider text is
 * untrusted data: it is stored shortened and never acted on.
 */
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { presenterGenerations, presenters, presenterVersions, renders } from '@/db/schema';
import type { PresenterGenerationOperation, PresenterGenerationStatus } from '@/db/schema';
import { configuredAppUrl } from '@/lib/env';
import { BlockedError, ConflictError, NotFoundError, ValidationError, errorMessage, isAppError } from '@/lib/errors';
import { contentHash } from '@/lib/hash';
import { newId } from '@/lib/ids';
import { formatMoney } from '@/lib/money';
import { MINUTE } from '@/lib/time';
import {
  actorLabel,
  assertNotHeld,
  assertNotPaused,
  createAsset,
  enqueueJob,
  getJob,
  getValidApproval,
  logActivity,
  readAsset,
  releaseReservation,
  requireRole,
  reserveCost,
  resolveAttention,
  resolvePresenterVideoSettings,
  settleCost,
  upsertAttention,
  type BudgetHold,
  type Ctx,
  type Job,
  type JobOutcome,
  type JobRun,
} from '@/server/core';
import { extractClipStills, probeVideo, readImageSize } from '@/server/media';
import { resolveLlmSelection } from '@/server/providers/llm';
import {
  assetRefSchema,
  buildIdempotencyKey,
  costConversion,
  generationDeadlineMs,
  getPresenterVideoProvider,
  getPresenterVoiceProvider,
  isHostRefusal,
  pollDelayMs,
  preparedFromStored,
  presetVoiceSchema,
  pseudonymousUser,
  settleGeneration,
  settingsHash,
  soulReferenceSchema,
  storedRequest,
  storedRequestSchema,
  testHooksAllowed,
  FRAMINGS,
  CAMERAS,
  ACTIONS,
  SPEECH_MODES,
  HIGGSFIELD_DEFAULT_STYLE_ID,
  PRESENTER_SHOT_LIMITS,
  PRESENTER_VIDEO_LABELS,
  PresenterVideoError,
  type CostBasis,
  type DownloadedMedia,
  type GenerationOp,
  type GenerationOpType,
  type MediaInput,
  type PollOutcome,
  type PreparedRequest,
  type PresenterProviderOverrides,
  type PresenterVideoProvider,
  type PresenterVideoProviderId,
  type PresetVoice,
  type Quote,
  type SubmitOutcome,
} from '@/server/providers/presenter-video';
import { lookDraftOf, lookOf, LOOK_DRAFT_KEY } from './presenter-look';
import { presenterVersionHash } from './presenters';
import { SUBJECT } from './types';

export type PresenterGeneration = typeof presenterGenerations.$inferSelect;
export type GenerationProvider = PresenterGeneration['provider'];

/** Live provider requests in flight at once per workspace and provider (Higgsfield's starting limit). */
export const MAX_IN_FLIGHT = 2;
const IN_FLIGHT: PresenterGenerationStatus[] = ['reserved', 'submitting', 'submitted'];
const TERMINAL: PresenterGenerationStatus[] = ['succeeded', 'failed', 'moderated', 'cancelled', 'expired'];
const GENERATION_SUBJECT = 'presenter_generation';
const MAX_ERROR = 500;
const MAX_OUTPUTS = 8;

/* ───────────── operation specs ───────────── */

const prompt = z.string().trim().min(1).max(4_000);
const allowedNames = z.array(z.string().trim().min(1).max(120)).max(10);
const seed = z.number().int().min(1).max(1_000_000);

export const clipRefSchema = z.object({
  sceneId: z.string().min(1).max(100),
  line: z.string().trim().min(1).max(300),
  speech: z.enum(SPEECH_MODES),
  framing: z.enum(FRAMINGS),
  camera: z.enum(CAMERAS),
  action: z.enum(ACTIONS),
  durationMs: z.number().int().min(PRESENTER_SHOT_LIMITS.minMs).max(PRESENTER_SHOT_LIMITS.maxMs),
  voiceLine: assetRefSchema.optional(),
});
export type ClipRef = z.infer<typeof clipRefSchema>;

/**
 * What a generation asks for, without bytes (media as `{ assetId, sha256 }`). Stored on the row,
 * so every attempt rebuilds the same operation from private storage and checks each file's hash.
 */
export const opSpecSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('portrait_candidates'), prompt, count: z.union([z.literal(1), z.literal(2), z.literal(4)]), allowedNames }),
  z.object({
    type: z.literal('reference_view'),
    prompt,
    view: z.enum(['side', 'close_up', 'medium', 'medium_wide']),
    sources: z.array(assetRefSchema).min(1).max(5),
    seed: seed.optional(),
    soul: soulReferenceSchema.optional(),
    allowedNames,
  }),
  z.object({ type: z.literal('portrait_set'), prompt, source: assetRefSchema, seed, batch: z.union([z.literal(1), z.literal(4)]), allowedNames }),
  z.object({ type: z.literal('identity_training'), name: z.string().regex(/^[A-Za-z0-9 ._:-]{1,100}$/), images: z.array(assetRefSchema).min(1).max(100), allowedNames }),
  z.object({
    type: z.literal('clip'),
    clip: clipRefSchema,
    keyframe: assetRefSchema,
    references: z.array(assetRefSchema).min(1).max(14),
    /** Names the description part of the prompt may contain (the presenter's). */
    allowedNames,
    /** Names the spoken line may say as well (the product's, the brand's). Default: `allowedNames`. */
    lineNames: allowedNames.optional(),
  }),
  z.object({ type: z.literal('voice_line'), text: z.string().trim().min(1).max(600), voice: presetVoiceSchema, allowedNames }),
]);
export type OpSpec = z.infer<typeof opSpecSchema>;

/* ───────────── test seams (never wired to user input) ───────────── */

export interface GenerationTestHooks {
  /** After the write-ahead committed, before the request is sent (a worker crash there). */
  afterWriteAhead?: (generation: PresenterGeneration) => void | Promise<void>;
  /** After the provider answered, before the answer is recorded (the answer is lost). */
  afterSubmit?: (generation: PresenterGeneration, outcome: SubmitOutcome) => void | Promise<void>;
}

/** What the likeness model answers about the presenter texts (creative.likeness_guard). */
export interface LikenessAnswer {
  namesRealPerson: boolean;
  describesMinor: boolean;
  spans: { text: string; reason: string }[];
}

/**
 * Test runs only: a stand-in for a real likeness model (an Anthropic or Gemini call). With it, the
 * check counts as made by a real model, so live presenter steps can be tested without a model key.
 */
export type LikenessModelOverride = (input: { texts: string[]; kinds: ('appearance' | 'style' | 'line')[]; allowedNames: string[] }) => LikenessAnswer | Promise<LikenessAnswer>;

export interface CreativeProviderOverrides extends PresenterProviderOverrides {
  likenessModel?: LikenessModelOverride;
}

const seams = globalThis as unknown as { __presenterGenHooks?: GenerationTestHooks | null; __presenterProviderOverrides?: CreativeProviderOverrides | null };

/** Test runs only: inject failures between the write-ahead, the send and the record. */
export function setPresenterGenerationTestHooks(hooks: GenerationTestHooks | null): void {
  if (!testHooksAllowed()) throw new Error('Presenter generation test hooks can only be set in a test run.');
  seams.__presenterGenHooks = hooks;
}

/** Test runs only: provider overrides (a fetch mapped to a local fake server, simulator stills, a likeness model). */
export function setPresenterProviderOverrides(overrides: CreativeProviderOverrides | null): void {
  if (!testHooksAllowed()) throw new Error('Presenter provider overrides can only be set in a test run.');
  seams.__presenterProviderOverrides = overrides;
}

function hooks(): GenerationTestHooks {
  return testHooksAllowed() ? (seams.__presenterGenHooks ?? {}) : {};
}

function overrides(): CreativeProviderOverrides {
  return testHooksAllowed() ? (seams.__presenterProviderOverrides ?? {}) : {};
}

/** The provider overrides in force: set only in test runs, empty otherwise. */
export function providerOverrides(): CreativeProviderOverrides {
  return overrides();
}

/**
 * Can the likeness check run on a real model here? A live presenter step needs it: the word
 * guard cannot know every real name, so a live service is never paid on the simulated check.
 */
export async function likenessModelAvailable(ctx: Ctx): Promise<boolean> {
  if (overrides().likenessModel) return true;
  return (await resolveLlmSelection(ctx)).provider !== 'simulator';
}

export const LIKENESS_MODEL_NOTE =
  'A language model (an Anthropic or Gemini key on Settings → Connections) checks every description and spoken line for real people and minors before a live service is paid.';

/** Throws BlockedError('likeness_check_unavailable') when the likeness check would run on its simulator. */
export async function requireLikenessModel(ctx: Ctx, provider?: PresenterVideoProviderId): Promise<void> {
  if (await likenessModelAvailable(ctx)) return;
  const service = provider && provider !== 'simulator' ? PRESENTER_VIDEO_LABELS[provider] : 'A live presenter service';
  throw new BlockedError(
    'likeness_check_unavailable',
    `${service} is a paid service, and nothing is sent to it until a real model has checked the texts. ${LIKENESS_MODEL_NOTE} Without one, make a simulated look.`,
    { provider: provider ?? null },
  );
}

/** The adapter for a provider. Throws BlockedError('presenter_provider_unavailable') without its key. */
export function presenterProvider(ctx: Ctx, provider: PresenterVideoProviderId): Promise<PresenterVideoProvider> {
  return getPresenterVideoProvider(ctx, provider, overrides());
}

/** The voice for a preset. Throws BlockedError('presenter_voice_unavailable') without the xAI key. */
export function presenterVoice(ctx: Ctx, voice: Pick<PresetVoice, 'provider'>) {
  return getPresenterVoiceProvider(ctx, voice.provider, overrides());
}

/* ───────────── reads ───────────── */

export async function getPresenterGeneration(ctx: Ctx, generationId: string): Promise<PresenterGeneration | null> {
  requireRole(ctx, 'viewer');
  const [row] = await ctx.db((tx) =>
    tx
      .select()
      .from(presenterGenerations)
      .where(and(eq(presenterGenerations.workspaceId, ctx.workspaceId), eq(presenterGenerations.id, generationId)))
      .limit(1),
  );
  return row ?? null;
}

export interface GenerationFilters {
  presenterVersionId?: string;
  renderId?: string;
  purpose?: string;
  status?: PresenterGenerationStatus[];
  ids?: string[];
  /** Default 100, at most 500. */
  limit?: number;
}

/** This workspace's presenter generations, newest first. */
export async function listPresenterGenerations(ctx: Ctx, filters: GenerationFilters = {}): Promise<PresenterGeneration[]> {
  requireRole(ctx, 'viewer');
  if (filters.ids && filters.ids.length === 0) return [];
  const limit = Math.min(Math.max(1, Math.trunc(filters.limit ?? 100)), 500);
  return ctx.db((tx) =>
    tx
      .select()
      .from(presenterGenerations)
      .where(
        and(
          eq(presenterGenerations.workspaceId, ctx.workspaceId),
          ...(filters.presenterVersionId ? [eq(presenterGenerations.presenterVersionId, filters.presenterVersionId)] : []),
          ...(filters.renderId ? [eq(presenterGenerations.renderId, filters.renderId)] : []),
          ...(filters.purpose ? [eq(presenterGenerations.purpose, filters.purpose)] : []),
          ...(filters.status?.length ? [inArray(presenterGenerations.status, filters.status)] : []),
          ...(filters.ids ? [inArray(presenterGenerations.id, filters.ids)] : []),
        ),
      )
      .orderBy(desc(presenterGenerations.createdAt), desc(presenterGenerations.attemptNo))
      .limit(limit),
  );
}

/**
 * The newest succeeded generation that made `outputKey`, or null. With `lock` (inside the
 * caller's transaction) the row is share-locked: it cannot change state until that commits.
 */
export async function findSucceeded(ctx: Ctx, outputKey: string, opts: { lock?: boolean } = {}): Promise<PresenterGeneration | null> {
  const [row] = await ctx.db((tx) => {
    const query = tx
      .select()
      .from(presenterGenerations)
      .where(and(eq(presenterGenerations.workspaceId, ctx.workspaceId), eq(presenterGenerations.outputKey, outputKey), eq(presenterGenerations.status, 'succeeded')))
      .orderBy(desc(presenterGenerations.attemptNo))
      .limit(1);
    return opts.lock ? query.for('share') : query;
  });
  return row ?? null;
}

/**
 * The newest generation of `outputKey` that is still on its way (reserved, submitting,
 * submitted), or null. With `lock` the row is share-locked, so it cannot end (and block the
 * renders waiting for it) before a render that is about to wait for it has committed.
 */
export async function findInFlight(ctx: Ctx, outputKey: string, opts: { lock?: boolean } = {}): Promise<PresenterGeneration | null> {
  const [row] = await ctx.db((tx) => {
    const query = tx
      .select()
      .from(presenterGenerations)
      .where(and(eq(presenterGenerations.workspaceId, ctx.workspaceId), eq(presenterGenerations.outputKey, outputKey), inArray(presenterGenerations.status, IN_FLIGHT)))
      .orderBy(desc(presenterGenerations.attemptNo))
      .limit(1);
    return opts.lock ? query.for('share') : query;
  });
  return row ?? null;
}

/** Attempts of one output that reached a provider and did not succeed (counted against the per-shot limit). */
export async function failedAttempts(ctx: Ctx, outputKey: string): Promise<PresenterGeneration[]> {
  return ctx.db((tx) =>
    tx
      .select()
      .from(presenterGenerations)
      .where(
        and(
          eq(presenterGenerations.workspaceId, ctx.workspaceId),
          eq(presenterGenerations.outputKey, outputKey),
          inArray(presenterGenerations.status, ['failed', 'moderated', 'expired', 'unknown']),
          sql`${presenterGenerations.submitStartedAt} is not null`,
        ),
      ),
  );
}

/**
 * How the cost of each presenter generation behind these reservations was settled, by
 * reservation id (presenter-video design §12: the budget page shows billed, quoted, modeled and
 * unbilled costs apart). Reservations of other work, and generations not settled yet, are absent.
 */
export async function presenterCostBases(ctx: Ctx, reservationIds: readonly string[]): Promise<Map<string, CostBasis>> {
  requireRole(ctx, 'viewer');
  const ids = [...new Set(reservationIds)].slice(0, 2_000);
  if (ids.length === 0) return new Map();
  const rows = await ctx.db((tx) =>
    tx
      .select({ reservationId: presenterGenerations.costReservationId, costBasis: presenterGenerations.costBasis })
      .from(presenterGenerations)
      .where(and(eq(presenterGenerations.workspaceId, ctx.workspaceId), inArray(presenterGenerations.costReservationId, ids))),
  );
  return new Map(rows.filter((r): r is { reservationId: string; costBasis: CostBasis } => Boolean(r.reservationId && r.costBasis)).map((r) => [r.reservationId, r.costBasis]));
}

/* ───────────── creating a generation ───────────── */

export interface NewGeneration {
  presenterId: string;
  presenterVersionId: string;
  provider: GenerationProvider;
  operation: PresenterGenerationOperation;
  purpose: string;
  outputKey: string;
  settingsHash: string;
  opSpec: OpSpec;
  quote: Quote;
  /** "Presenter clip B01 scene s1" — the attempt number is added. */
  describe: string;
  campaignId?: string | null;
  creativeId?: string | null;
  productId?: string | null;
  scriptRevisionId?: string | null;
  sceneId?: string | null;
  renderId?: string | null;
}

export type ReservedGeneration = { ok: true; generation: PresenterGeneration } | { ok: false; hold: BudgetHold };

function quoteRecord(quote: Quote): Record<string, unknown> {
  return {
    estimateMaxMinor: quote.estimateMaxMinor,
    currency: quote.currency,
    usd: quote.usd,
    microUsd: quote.microUsd,
    reserveMicroUsd: quote.reserveMicroUsd,
    basis: quote.basis,
    source: quote.source,
  };
}

const storedQuoteSchema = z.object({
  estimateMaxMinor: z.number().int().min(0),
  currency: z.string().min(3).max(3),
  usd: z.string().max(40),
  microUsd: z.number().int().min(0),
  reserveMicroUsd: z.number().int().min(0),
  basis: z.string().max(500),
  source: z.enum(['published_rate', 'provider_estimate', 'simulated']),
});

/**
 * The provider's exact estimate kept from an earlier attempt of the same output that was refused
 * for being above its reservation (`providerMeta.exactQuote`), or null. Read in the caller's
 * transaction when there is one.
 */
async function lastExactEstimate(ctx: Ctx, outputKey: string): Promise<{ quote: Quote; attemptNo: number } | null> {
  const [row] = await ctx.db((tx) =>
    tx
      .select({ meta: presenterGenerations.providerMeta, attemptNo: presenterGenerations.attemptNo })
      .from(presenterGenerations)
      .where(and(eq(presenterGenerations.workspaceId, ctx.workspaceId), eq(presenterGenerations.outputKey, outputKey), sql`${presenterGenerations.providerMeta} -> 'exactQuote' is not null`))
      .orderBy(desc(presenterGenerations.attemptNo))
      .limit(1),
  );
  const parsed = storedQuoteSchema.safeParse(row?.meta.exactQuote);
  if (!row || !parsed.success || parsed.data.currency.toUpperCase() !== ctx.workspace.settings.currency.toUpperCase()) return null;
  return { quote: parsed.data, attemptNo: row.attemptNo };
}

/**
 * A quote raised to the provider's last exact estimate for the same output, when that is higher
 * (C2: a stale list price must not block a step for good: the attempt Higgsfield refused to take
 * at the list price is asked again at the price it named).
 */
export async function withCarriedEstimate(ctx: Ctx, outputKey: string, quote: Quote): Promise<Quote> {
  const last = await lastExactEstimate(ctx, outputKey);
  if (!last || last.quote.estimateMaxMinor <= quote.estimateMaxMinor) return quote;
  return { ...last.quote, basis: `${last.quote.basis} Asked for attempt ${last.attemptNo}, which was above the list price it was reserved at.`.slice(0, 500) };
}

/** Keep the exact estimate on a generation refused for being above its reservation. */
async function keepExactEstimate(ctx: Ctx, g: PresenterGeneration, exact: Quote): Promise<void> {
  await ctx.db((tx) =>
    tx
      .update(presenterGenerations)
      .set({ providerMeta: sql`${presenterGenerations.providerMeta} || ${JSON.stringify({ exactQuote: quoteRecord(exact) })}::jsonb`, updatedAt: ctx.now() })
      .where(and(eq(presenterGenerations.workspaceId, ctx.workspaceId), eq(presenterGenerations.id, g.id))),
  );
}

/**
 * Reserve the quoted maximum (task key `pgen:<id>`) and insert the generation `reserved`, in the
 * caller's transaction when there is one. A refused reservation is returned, not thrown, and
 * leaves no row. The attempt number is the next one for the output: a new attempt is a new
 * idempotency key, and a new reservation. The quote is raised to the provider's last exact
 * estimate for the same output when that is higher (`withCarriedEstimate`).
 */
export async function reserveGeneration(ctx: Ctx, raw: NewGeneration): Promise<ReservedGeneration> {
  opSpecSchema.parse(raw.opSpec);
  return ctx.db(async (tx) => {
    const input: NewGeneration = { ...raw, quote: await withCarriedEstimate(ctx, raw.outputKey, raw.quote) };
    const [{ next }] = (await tx
      .select({ next: sql<number>`coalesce(max(${presenterGenerations.attemptNo}), 0)::int + 1` })
      .from(presenterGenerations)
      .where(and(eq(presenterGenerations.workspaceId, ctx.workspaceId), eq(presenterGenerations.outputKey, input.outputKey)))) as [{ next: number }];
    const attemptNo = Number(next);
    const id = newId('presenterGeneration');
    const op: GenerationOpType | 'voice_line' = input.operation;
    const idempotencyKey = buildIdempotencyKey({ workspaceId: ctx.workspaceId, op, outputKey: input.outputKey, attemptNo });
    const reserved = await reserveCost(ctx, {
      taskKey: `pgen:${id}`,
      purpose: `${input.describe} (attempt ${attemptNo})`,
      estimateMaxMinor: input.quote.estimateMaxMinor,
      quote: { ...quoteRecord(input.quote), provider: input.provider, operation: input.operation, outputKey: input.outputKey },
      provider: input.provider,
      campaignId: input.campaignId ?? null,
      creativeId: input.creativeId ?? null,
      presenterId: input.presenterId,
    });
    if (!reserved.ok) return { ok: false as const, hold: reserved.hold };
    const now = ctx.now();
    const [row] = await tx
      .insert(presenterGenerations)
      .values({
        id,
        workspaceId: ctx.workspaceId,
        presenterId: input.presenterId,
        presenterVersionId: input.presenterVersionId,
        provider: input.provider,
        operation: input.operation,
        purpose: input.purpose,
        scriptRevisionId: input.scriptRevisionId ?? null,
        sceneId: input.sceneId ?? null,
        renderId: input.renderId ?? null,
        outputKey: input.outputKey,
        attemptNo,
        idempotencyKey,
        settingsHash: input.settingsHash,
        opSpec: input.opSpec as Record<string, unknown>,
        status: 'reserved',
        providerMeta: { quote: quoteRecord(input.quote), ...(input.productId ? { productId: input.productId } : {}), ...(input.campaignId ? { campaignId: input.campaignId } : {}) },
        costReservationId: reserved.reservation.id,
        quotedMinor: input.quote.estimateMaxMinor,
        quoteBasis: input.quote.basis.slice(0, 500),
        createdBy: actorLabel(ctx),
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning();
    if (!row) throw new ConflictError('This presenter step is being started by someone else at the same moment. Reload and try again.');
    await logActivity(ctx, {
      workflow: 'creative',
      action: 'presenter.generation_reserved',
      subjectType: GENERATION_SUBJECT,
      subjectId: row.id,
      campaignId: input.campaignId ?? null,
      productId: input.productId ?? null,
      summary: `Reserved up to ${formatMoney(input.quote.estimateMaxMinor, ctx.workspace.settings.currency)} for ${input.describe} (attempt ${attemptNo}, ${labelOf(input.provider)}).`,
      detail: { generationId: row.id, provider: input.provider, operation: input.operation, outputKey: input.outputKey, attemptNo, reservationId: reserved.reservation.id },
    });
    return { ok: true as const, generation: row };
  });
}

/** Queue the job that drives a generation (task key `pgen:<id>`), in the caller's transaction. */
export async function enqueueGeneration(ctx: Ctx, generation: PresenterGeneration, refs: { renderId?: string | null; campaignId?: string | null; productId?: string | null } = {}, taskKey = `pgen:${generation.id}`): Promise<Job> {
  return ctx.db(async (tx) => {
    const { job } = await enqueueJob(ctx, {
      type: 'presenter_gen.run',
      taskKey,
      payload: {
        generationId: generation.id,
        ...(refs.renderId ? { renderId: refs.renderId } : {}),
        ...(refs.campaignId ? { campaignId: refs.campaignId } : {}),
        ...(refs.productId ? { productId: refs.productId } : {}),
      },
      subject: { type: GENERATION_SUBJECT, id: generation.id },
      // Every poll is a retry and counts as an attempt; the generation's own deadline ends it first.
      maxAttempts: 600,
    });
    await tx
      .update(presenterGenerations)
      .set({ jobId: job.id, updatedAt: ctx.now() })
      .where(and(eq(presenterGenerations.workspaceId, ctx.workspaceId), eq(presenterGenerations.id, generation.id)));
    return job;
  });
}

/* ───────────── helpers ───────────── */

function labelOf(provider: GenerationProvider): string {
  return provider === 'xai_tts' ? 'xAI speech' : PRESENTER_VIDEO_LABELS[provider];
}

function clean(message: string): string {
  return message.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, MAX_ERROR);
}

function specOf(g: PresenterGeneration): OpSpec {
  return opSpecSchema.parse(g.opSpec);
}

function quoteOf(g: PresenterGeneration): Pick<Quote, 'microUsd' | 'estimateMaxMinor'> {
  const q = (g.providerMeta.quote ?? {}) as Record<string, unknown>;
  const micro = typeof q.microUsd === 'number' && Number.isSafeInteger(q.microUsd) && q.microUsd >= 0 ? q.microUsd : 0;
  return { microUsd: micro, estimateMaxMinor: g.quotedMinor };
}

function describeGeneration(g: Pick<PresenterGeneration, 'purpose' | 'sceneId' | 'attemptNo'> & { opSpec?: Record<string, unknown> }): string {
  const view = typeof g.opSpec?.view === 'string' ? g.opSpec.view.replace('_', ' ') : null;
  const what =
    g.purpose === 'clip'
      ? `presenter clip${g.sceneId ? ` for scene ${g.sceneId}` : ''}`
      : g.purpose === 'candidates'
        ? 'candidate faces'
        : g.purpose === 'voice_line'
          ? `voice line${g.sceneId ? ` for scene ${g.sceneId}` : ''}`
          : g.purpose === 'voice_sample'
            ? 'voice sample'
            : g.purpose === 'training'
              ? 'trained identity (Soul ID)'
              : g.purpose === 'portrait_set'
                ? 'portrait set'
                : g.purpose === 'keyframe'
                  ? `${view ?? 'presenter'} keyframe`
                  : g.purpose === 'side'
                    ? 'side view'
                    : g.purpose.replace('_', ' ');
  return `${what} (attempt ${g.attemptNo})`;
}

/** The public address Higgsfield posts completion notices to, when the deployment has one. */
export function presenterWebhookUrl(ctx: Ctx): string | undefined {
  const base = configuredAppUrl();
  if (!base || !base.startsWith('https://')) return undefined;
  return `${base}/api/webhooks/presenter-video?workspace=${encodeURIComponent(ctx.workspaceId)}`;
}

async function mediaInputOf(ctx: Ctx, ref: { assetId: string; sha256: string }): Promise<MediaInput> {
  const { asset, bytes } = await readAsset(ctx, ref.assetId, { purpose: 'presenter_generation' });
  if (asset.sha256 !== ref.sha256) throw new ValidationError(`The stored file ${ref.assetId} is not the one this step was made from.`);
  const mime = asset.mime === 'audio/x-wav' ? 'audio/wav' : asset.mime;
  if (!/^(image\/(png|jpeg|webp)|audio\/wav)$/.test(mime)) throw new ValidationError(`The stored file ${ref.assetId} is not an image or a WAV file.`);
  return { assetId: asset.id, sha256: asset.sha256, mime: mime as MediaInput['mime'], bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
}

async function versionOf(ctx: Ctx, g: PresenterGeneration) {
  const [row] = await ctx.db((tx) =>
    tx
      .select({ version: presenterVersions, presenter: presenters })
      .from(presenterVersions)
      .innerJoin(presenters, eq(presenters.id, presenterVersions.presenterId))
      .where(and(eq(presenterVersions.workspaceId, ctx.workspaceId), eq(presenterVersions.id, g.presenterVersionId)))
      .limit(1),
  );
  return row ?? null;
}

/** Rebuild the operation from its spec, reading every input from private storage. */
export async function buildOperation(ctx: Ctx, g: PresenterGeneration): Promise<GenerationOp> {
  const spec = specOf(g);
  switch (spec.type) {
    case 'portrait_candidates':
      return { type: 'portrait_candidates', prompt: spec.prompt, count: spec.count };
    case 'reference_view':
      return {
        type: 'reference_view',
        prompt: spec.prompt,
        sources: await Promise.all(spec.sources.map((s) => mediaInputOf(ctx, s))),
        view: spec.view,
        ...(spec.seed !== undefined ? { seed: spec.seed } : {}),
        ...(spec.soul ? { soul: spec.soul } : {}),
      };
    case 'portrait_set':
      return { type: 'portrait_set', prompt: spec.prompt, source: await mediaInputOf(ctx, spec.source), seed: spec.seed, batch: spec.batch };
    case 'identity_training':
      return { type: 'identity_training', name: spec.name, images: await Promise.all(spec.images.map((s) => mediaInputOf(ctx, s))) };
    case 'clip': {
      const found = await versionOf(ctx, g);
      const identity = found ? lookOf(found.version) : null;
      if (!identity) throw new BlockedError('presenter_look_missing', 'The character revision no longer has its realistic look.');
      if (settingsHash(identity) !== g.settingsHash) throw new BlockedError('presenter_look_changed', 'The presenter look changed after this clip was planned. Request the render again.');
      const { voiceLine, ...clip } = spec.clip;
      return {
        type: 'clip',
        identity,
        clip: { ...clip, ...(voiceLine ? { voiceLine: await mediaInputOf(ctx, voiceLine) } : {}) },
        inputs: { keyframe: await mediaInputOf(ctx, spec.keyframe), references: await Promise.all(spec.references.map((r) => mediaInputOf(ctx, r))) },
      };
    }
    case 'voice_line':
      throw new ValidationError('A voice line is spoken directly, never through the generation job.');
  }
}

/* ───────────── renders that wait for clips ───────────── */

type RenderRow = typeof renders.$inferSelect;

/** Renders still preparing whose clip list names this generation. */
async function preparingRendersOf(ctx: Ctx, generationId: string): Promise<RenderRow[]> {
  return ctx.db((tx) =>
    tx
      .select()
      .from(renders)
      .where(
        and(
          eq(renders.workspaceId, ctx.workspaceId),
          eq(renders.status, 'preparing'),
          sql`${renders.settings} @> ${JSON.stringify({ presenterClips: [{ generationId }] })}::jsonb`,
        ),
      ),
  );
}

export interface PresenterClipEntry {
  sceneId: string;
  clipKey: string;
  generationId: string;
  settingsHash: string;
  /** `reused`: made earlier and used again at no cost; otherwise filled in when the render runs. */
  costBasis: CostBasis | 'reused' | 'pending';
  actualMinor: number | null;
}

export const presenterClipEntrySchema = z.object({
  sceneId: z.string(),
  clipKey: z.string(),
  generationId: z.string(),
  settingsHash: z.string(),
  costBasis: z.enum(['billed', 'quoted', 'modeled', 'unbilled_estimate', 'reused', 'pending']),
  actualMinor: z.number().int().nullable(),
});

/** The clip list of a render (`renders.settings.presenterClips`), validated. Empty for other renders. */
export function presenterClipsOf(render: Pick<RenderRow, 'settings'>): PresenterClipEntry[] {
  const parsed = z.array(presenterClipEntrySchema).safeParse(render.settings.presenterClips ?? []);
  return parsed.success ? parsed.data : [];
}

/**
 * Every clip of a preparing render is in: queue its composition (`render.run`, task key
 * `render:<renderId>`, insert-or-find). Runs in the caller's transaction.
 */
export async function maybeStartRendersFor(ctx: Ctx, generationId: string): Promise<string[]> {
  const started: string[] = [];
  for (const waiting of await preparingRendersOf(ctx, generationId)) {
    await ctx.db(async (tx) => {
      const [render] = await tx.select().from(renders).where(and(eq(renders.workspaceId, ctx.workspaceId), eq(renders.id, waiting.id))).limit(1).for('update');
      if (!render || render.status !== 'preparing') return;
      const clips = presenterClipsOf(render);
      const ids = [...new Set(clips.map((c) => c.generationId))];
      const rows = ids.length
        ? await tx
            .select({ id: presenterGenerations.id, status: presenterGenerations.status })
            .from(presenterGenerations)
            .where(and(eq(presenterGenerations.workspaceId, ctx.workspaceId), inArray(presenterGenerations.id, ids)))
        : [];
      if (rows.length !== ids.length || rows.some((r) => r.status !== 'succeeded')) return;
      const campaignId = typeof render.settings.campaignId === 'string' ? render.settings.campaignId : null;
      const productId = typeof render.settings.productId === 'string' ? render.settings.productId : null;
      const { job } = await enqueueJob(ctx, {
        type: 'render.run',
        taskKey: `render:${render.id}`,
        payload: { renderId: render.id, creativeId: render.creativeId, ...(campaignId ? { campaignId } : {}), ...(productId ? { productId } : {}) },
        subject: { type: SUBJECT.render, id: render.id },
        costReservationId: render.costReservationId,
        maxAttempts: 1,
      });
      await tx.update(renders).set({ status: 'queued', jobId: job.id }).where(eq(renders.id, render.id));
      await logActivity(ctx, {
        workflow: 'creative',
        action: 'render.queued',
        subjectType: SUBJECT.render,
        subjectId: render.id,
        campaignId,
        productId,
        summary: `All ${clips.length} presenter ${clips.length === 1 ? 'clip is' : 'clips are'} in; queued the composition of the video.`,
        detail: { jobId: job.id, clips: clips.map((c) => c.generationId) },
      });
      started.push(render.id);
    });
  }
  return started;
}

/**
 * A clip this render waits for ended without a usable result: the render is blocked with the
 * reason, its composition reservation is released, and the owner is told what to do next.
 */
export async function blockRendersOf(ctx: Ctx, g: PresenterGeneration, code: string, reason: string): Promise<string[]> {
  const blocked: string[] = [];
  for (const waiting of await preparingRendersOf(ctx, g.id)) {
    await ctx.db(async (tx) => {
      const [render] = await tx
        .update(renders)
        .set({ status: 'blocked', error: clean(reason), completedAt: ctx.now(), settings: sql`${renders.settings} || ${JSON.stringify({ holdCode: code })}::jsonb` })
        .where(and(eq(renders.workspaceId, ctx.workspaceId), eq(renders.id, waiting.id), eq(renders.status, 'preparing')))
        .returning();
      if (!render) return;
      if (render.costReservationId) {
        try {
          await releaseReservation(ctx, render.costReservationId, `The video was not composed: ${reason}`);
        } catch (error) {
          if (!(error instanceof ConflictError)) throw error;
        }
      }
      const campaignId = typeof render.settings.campaignId === 'string' ? render.settings.campaignId : null;
      const productId = typeof render.settings.productId === 'string' ? render.settings.productId : null;
      await upsertAttention(ctx, {
        kind: 'held',
        code: 'presenter_shot_failed',
        title: 'Presenter shot not made',
        body: `A presenter clip for this video could not be made: ${clean(reason)} The video was not composed and its composition reservation was released. Try the shot again (a new attempt), or change it to a captions-only presenter card.`,
        actionLabel: 'Open renders',
        actionHref: campaignId ? `/app/campaigns/${campaignId}?tab=renders&creative=${render.creativeId}` : '/app/campaigns',
        dedupeKey: `presenter_render:${render.id}`,
        subjectType: SUBJECT.render,
        subjectId: render.id,
        campaignId,
        productId,
      });
      await logActivity(ctx, {
        workflow: 'creative',
        action: 'render.blocked',
        subjectType: SUBJECT.render,
        subjectId: render.id,
        campaignId,
        productId,
        summary: `The render is on hold (${code}): ${clean(reason)}`,
        detail: { holdCode: code, generationId: g.id },
      });
      blocked.push(render.id);
    });
  }
  return blocked;
}

/** Add a settled clip cost to the render that asked for the clip. */
async function addRenderCost(ctx: Ctx, renderId: string | null, amountMinor: number): Promise<void> {
  if (!renderId || amountMinor <= 0) return;
  await ctx.db((tx) =>
    tx
      .update(renders)
      .set({ actualCostMinor: sql`coalesce(${renders.actualCostMinor}, 0) + ${amountMinor}::int` })
      .where(and(eq(renders.workspaceId, ctx.workspaceId), eq(renders.id, renderId))),
  );
}

/* ───────────── state changes ───────────── */

async function transition(
  ctx: Ctx,
  g: PresenterGeneration,
  from: PresenterGenerationStatus[],
  patch: Partial<typeof presenterGenerations.$inferInsert>,
): Promise<PresenterGeneration | null> {
  const [row] = await ctx.db((tx) =>
    tx
      .update(presenterGenerations)
      .set({ ...patch, updatedAt: ctx.now() })
      .where(and(eq(presenterGenerations.workspaceId, ctx.workspaceId), eq(presenterGenerations.id, g.id), inArray(presenterGenerations.status, from)))
      .returning(),
  );
  return row ?? null;
}

function refsOf(g: PresenterGeneration): { campaignId: string | null; productId: string | null } {
  const pick = (key: string) => (typeof g.providerMeta[key] === 'string' ? (g.providerMeta[key] as string) : null);
  return { campaignId: pick('campaignId'), productId: pick('productId') };
}

/**
 * Close a generation that never reached the provider (or that the provider refused before
 * creating anything): nothing is owed, so the reservation is released.
 */
async function closeUnsent(ctx: Ctx, g: PresenterGeneration, status: 'failed' | 'cancelled', code: string, reason: string): Promise<JobOutcome> {
  await ctx.db(async () => {
    const closed = await transition(ctx, g, ['reserved', 'submitting'], { status, error: clean(reason), finishedAt: ctx.now(), actualMinor: 0 });
    if (!closed) return;
    if (g.costReservationId) {
      try {
        await releaseReservation(ctx, g.costReservationId, `Nothing was sent: ${reason}`);
      } catch (error) {
        if (!(error instanceof ConflictError)) throw error;
      }
    }
    await logActivity(ctx, {
      workflow: 'creative',
      action: status === 'cancelled' ? 'presenter.generation_cancelled' : 'presenter.generation_failed',
      subjectType: GENERATION_SUBJECT,
      subjectId: g.id,
      ...refsOf(g),
      summary: `The ${describeGeneration(g)} was ${status === 'cancelled' ? 'cancelled' : 'not made'} before anything was paid: ${clean(reason)}`,
      detail: { code, status },
    });
    if (g.operation === 'clip') await blockRendersOf(ctx, closed, code, reason);
    else await raiseLookAttention(ctx, closed, reason);
  });
  return { status: 'succeeded', result: { generationId: g.id, status, code } };
}

/**
 * A generation reserved in a request that did not go ahead (another clip of the same video was
 * refused by the budget): released and cancelled in the caller's transaction, never sent.
 */
export async function releaseUnstartedGeneration(ctx: Ctx, g: PresenterGeneration, reason: string): Promise<void> {
  await ctx.db(async () => {
    const closed = await transition(ctx, g, ['reserved'], { status: 'cancelled', error: clean(reason), finishedAt: ctx.now(), actualMinor: 0 });
    if (!closed) return;
    if (g.costReservationId) await releaseReservation(ctx, g.costReservationId, reason);
    await logActivity(ctx, {
      workflow: 'creative',
      action: 'presenter.generation_cancelled',
      subjectType: GENERATION_SUBJECT,
      subjectId: g.id,
      ...refsOf(g),
      summary: `The ${describeGeneration(g)} was not started: ${clean(reason)}`,
    });
  });
}

/** The owner hears about an identity step that failed (clip failures go to the render). */
async function raiseLookAttention(ctx: Ctx, g: PresenterGeneration, reason: string): Promise<void> {
  if (g.operation === 'clip' || g.operation === 'voice_line') return;
  await upsertAttention(ctx, {
    kind: 'review',
    code: 'presenter_look_step_failed',
    title: 'Presenter look step not made',
    body: `The ${describeGeneration(g)} was not made: ${clean(reason)} Try the step again when ready.`,
    actionLabel: 'Open presenter',
    actionHref: `/app/presenters/${g.presenterId}`,
    dedupeKey: `presenter_look_step:${g.id}`,
    subjectType: GENERATION_SUBJECT,
    subjectId: g.id,
  });
}

/**
 * The outcome cannot be known and the request may not be sent again: the money stays reserved,
 * the owner is asked to resolve it, and any render waiting for it is blocked.
 */
async function markUnknown(ctx: Ctx, g: PresenterGeneration, reason: string): Promise<JobOutcome> {
  await ctx.db(async () => {
    const row = await transition(ctx, g, ['submitting', 'submitted'], { status: 'unknown', error: clean(reason) });
    if (!row) return;
    await upsertAttention(ctx, {
      kind: 'held',
      code: 'presenter_generation_unknown',
      title: 'A paid presenter request may exist',
      body:
        `The ${describeGeneration(g)} was sent to ${labelOf(g.provider)}, and the answer was lost: ${clean(reason)} ` +
        `It is never sent again automatically. Check the ${labelOf(g.provider)} console, then say whether it was created. ` +
        `Up to ${formatMoney(g.quotedMinor, ctx.workspace.settings.currency)} stays reserved until then.`,
      actionLabel: 'Resolve',
      actionHref: `/app/presenters/${g.presenterId}?generation=${g.id}`,
      dedupeKey: `presenter_generation_unknown:${g.id}`,
      subjectType: GENERATION_SUBJECT,
      subjectId: g.id,
    });
    await logActivity(ctx, {
      workflow: 'creative',
      action: 'presenter.generation_unknown',
      subjectType: GENERATION_SUBJECT,
      subjectId: g.id,
      ...refsOf(g),
      summary: `The outcome of the ${describeGeneration(g)} is unknown; it is never resent. The owner resolves it.`,
      detail: { reason: clean(reason), provider: g.provider },
    });
    if (g.operation === 'clip') await blockRendersOf(ctx, row, 'presenter_generation_unknown', `the outcome of a clip request is unknown (${clean(reason)})`);
  });
  return { status: 'held', reason: clean(`Outcome unknown: ${reason}`) };
}

/* ───────────── the job ───────────── */

export interface GenerationRunControl {
  signal: AbortSignal;
  isCancelRequested(): boolean;
  /** Number of times this job has been claimed (1 on the first run). */
  attempt: number;
}

function retryIn(ms: number, why: string): JobOutcome {
  return { status: 'retry', error: why, delayMs: Math.max(0, Math.round(ms)) };
}

/** Before anything is sent: is this step still wanted, and is its subject still in order? */
async function generationGate(ctx: Ctx, g: PresenterGeneration): Promise<{ code: string; message: string } | null> {
  const found = await versionOf(ctx, g);
  if (!found) return { code: 'not_found', message: 'The character revision no longer exists.' };
  // A live service is paid only while the likeness check runs on a real model (the key may have gone since the step was asked for).
  if ((g.provider === 'xai' || g.provider === 'higgsfield') && !(await likenessModelAvailable(ctx))) {
    return { code: 'likeness_check_unavailable', message: `No language model is set up for the likeness check. ${LIKENESS_MODEL_NOTE}` };
  }
  const { version, presenter } = found;
  if (g.operation === 'clip') {
    try {
      await assertNotHeld(ctx, SUBJECT.presenterVersion, version.id);
    } catch (error) {
      if (isAppError(error)) return { code: error.code, message: error.message };
      throw error;
    }
    const approved = version.status === 'approved' && (await getValidApproval(ctx, SUBJECT.presenterVersion, version.id, presenterVersionHash(presenter, version)));
    if (!approved) return { code: 'not_approved', message: `${presenter.name} revision ${version.revisionNo} is no longer approved.` };
    return null;
  }
  // Identity work belongs to the look wizard of a draft revision.
  if (version.status !== 'draft') return { code: 'not_draft', message: 'The character revision is no longer a draft, so its look cannot change.' };
  const draft = lookDraftOf(version);
  if (!draft || draft.provider !== g.provider) return { code: 'look_changed', message: 'The look was started again with other settings.' };
  return null;
}

/**
 * Job `presenter_gen.run`: one step of one generation per run. Idempotent: a finished
 * generation answers `succeeded` again; an unknown one stays held for the owner.
 */
export async function runPresenterGenerationJob(ctx: Ctx, payload: Record<string, unknown>, run: Pick<JobRun, 'signal' | 'isCancelRequested'> & { attempt: number }): Promise<JobOutcome> {
  const generationId = typeof payload.generationId === 'string' ? payload.generationId : '';
  const g = generationId ? await getPresenterGeneration(ctx, generationId) : null;
  if (!g) return { status: 'failed', error: 'The presenter generation record is missing.' };
  if (TERMINAL.includes(g.status)) return { status: 'succeeded', result: { generationId: g.id, status: g.status } };
  if (g.status === 'unknown') return { status: 'held', reason: 'The outcome is unknown; the owner resolves it.' };
  if (g.operation === 'voice_line') return { status: 'failed', error: 'Voice lines are spoken directly, not through this job.' };
  // Cancelled (a pause, a person): stop here; the ended-hook puts the generation in order.
  if (run.isCancelRequested()) return { status: 'failed', error: 'Cancelled.' };

  let provider: PresenterVideoProvider;
  try {
    provider = await presenterProvider(ctx, g.provider as PresenterVideoProviderId);
  } catch (error) {
    if (!isAppError(error)) throw error;
    if (g.status === 'reserved') return closeUnsent(ctx, g, 'failed', error.code, error.message);
    // Already sent: keep waiting for the key to come back; the deadline ends it.
    return retryIn(5 * MINUTE, error.message);
  }
  if (g.status === 'reserved') return submitStep(ctx, g, provider, run);
  // Time the work was stopped (a pause, a cancelled job) does not count against the deadline.
  const current = await resumeAfterInterruption(ctx, g);
  if (current.status === 'submitting') return resumeSubmitting(ctx, current, provider);
  if (current.status !== 'submitted') return { status: 'succeeded', result: { generationId: g.id, status: current.status } };
  return pollStep(ctx, current, provider, run);
}

/**
 * A generation whose job was stopped while it was on its way (a pause, a person) carries
 * `providerMeta.interruptedAt`. When work resumes, the deadline moves on by the time it was
 * stopped, so a long pause never turns a request the app knows into an unknown one.
 */
async function resumeAfterInterruption(ctx: Ctx, g: PresenterGeneration): Promise<PresenterGeneration> {
  const raw = g.providerMeta.interruptedAt;
  const at = typeof raw === 'string' ? Date.parse(raw) : Number.NaN;
  if (!Number.isFinite(at)) return g;
  const stoppedMs = Math.max(0, ctx.now().getTime() - at);
  const { interruptedAt: _was, ...meta } = g.providerMeta;
  const before = typeof meta.interruptedMs === 'number' && Number.isFinite(meta.interruptedMs) ? meta.interruptedMs : 0;
  const row = await transition(ctx, g, [g.status], {
    providerMeta: { ...meta, interruptedMs: before + stoppedMs },
    ...(g.deadlineAt ? { deadlineAt: new Date(g.deadlineAt.getTime() + stoppedMs) } : {}),
  });
  return row ?? (await getPresenterGeneration(ctx, g.id)) ?? g;
}

/** Remember when a generation on its way was stopped (see `resumeAfterInterruption`). */
async function markInterrupted(ctx: Ctx, g: PresenterGeneration): Promise<void> {
  if (typeof g.providerMeta.interruptedAt === 'string') return;
  await ctx.db((tx) =>
    tx
      .update(presenterGenerations)
      .set({ providerMeta: sql`${presenterGenerations.providerMeta} || ${JSON.stringify({ interruptedAt: ctx.now().toISOString() })}::jsonb`, updatedAt: ctx.now() })
      .where(and(eq(presenterGenerations.workspaceId, ctx.workspaceId), eq(presenterGenerations.id, g.id), inArray(presenterGenerations.status, ['submitting', 'submitted']))),
  );
}

async function submitStep(ctx: Ctx, g: PresenterGeneration, provider: PresenterVideoProvider, run: GenerationRunControl): Promise<JobOutcome> {
  const gate = await generationGate(ctx, g);
  if (gate) return closeUnsent(ctx, g, 'cancelled', gate.code, gate.message);

  // A request already written once (and refused with "try later") is sent again as stored when
  // the provider takes the same body twice; otherwise it is prepared afresh.
  const stored = storedRequestSchema.safeParse(g.requestBody);
  let prepared: PreparedRequest;
  let op: GenerationOp | null = null;
  try {
    if (stored.success && stored.data.resendable) {
      prepared = preparedFromStored(stored.data);
    } else {
      op = await buildOperation(ctx, g);
      const spec = specOf(g);
      prepared = await provider.prepare(op, {
        user: pseudonymousUser(ctx.workspaceId),
        webhookUrl: provider.capabilities.webhooks ? presenterWebhookUrl(ctx) : undefined,
        allowedNames: 'allowedNames' in spec ? spec.allowedNames : [],
        ...(spec.type === 'clip' && spec.lineNames ? { lineNames: spec.lineNames } : {}),
        signal: run.signal,
      });
    }
  } catch (error) {
    if (error instanceof PresenterVideoError && error.retryable) return retryIn(error.retryAfterMs ?? Math.min(60_000, 5_000 * run.attempt), error.message);
    if (isAppError(error)) return closeUnsent(ctx, g, 'failed', error.code, error.message);
    throw error;
  }

  // Higgsfield: the free estimate for the exact request. Above what was reserved, nothing is sent;
  // the estimate is kept on the row, so asking again reserves at least that (`reserveGeneration`).
  let settleQuote: Record<string, unknown> | null = null;
  if (g.provider === 'higgsfield' && op) {
    try {
      const exact = await provider.quote(op, { prepared, signal: run.signal });
      if (exact.estimateMaxMinor > g.quotedMinor) {
        await keepExactEstimate(ctx, g, exact);
        return closeUnsent(
          ctx,
          g,
          'failed',
          'missing_quote',
          `Higgsfield now estimates ${formatMoney(exact.estimateMaxMinor, ctx.workspace.settings.currency)} for this step, more than the ${formatMoney(g.quotedMinor, ctx.workspace.settings.currency)} reserved. Nothing was sent; request it again to reserve the new price.`,
        );
      }
      settleQuote = quoteRecord(exact);
    } catch (error) {
      if (!isAppError(error)) throw error;
      // Stopped while asking (a pause, a stopping worker): nothing is sent now; the job is asked again later.
      if (run.signal.aborted || run.isCancelRequested()) return retryIn(5_000, 'Stopped before anything was sent.');
      // Otherwise the published rate it was reserved at stays the quote (B6 has a quote either way).
    }
  }

  // The last moment before anything paid is written ahead: a pause or a cancel learned of since
  // the job started stops it here (presenter-video design §6.4). The pause is checked again
  // inside the write-ahead transaction.
  if (run.signal.aborted || run.isCancelRequested()) return retryIn(5_000, 'Stopped before anything was sent.');
  const written = await writeAhead(ctx, g, prepared, settleQuote);
  if (written === 'paused') return retryIn(60_000, 'Paused or cancelled before anything was sent.');
  // Waiting for a slot gets slower the longer it lasts, so a long wait never uses up the job's attempts.
  if (written === 'busy') return retryIn(Math.min(60_000, 4_000 + run.attempt * 1_000), `${labelOf(g.provider)} already has ${MAX_IN_FLIGHT} requests of this workspace in progress.`);
  if (written === 'moved') return retryIn(0, 'The generation changed while it was being sent.');
  await hooks().afterWriteAhead?.(written);
  return send(ctx, written, provider, prepared);
}

/**
 * Write ahead: the request and its hash are stored and the row is `submitting`, committed before
 * the send. Nothing is written while marketing work is paused (`paused`).
 */
async function writeAhead(ctx: Ctx, g: PresenterGeneration, prepared: PreparedRequest, settleQuote: Record<string, unknown> | null): Promise<PresenterGeneration | 'busy' | 'moved' | 'paused'> {
  const live = (g.provider === 'xai' || g.provider === 'higgsfield') && g.operation !== 'identity_training';
  return ctx.db(async (tx) => {
    try {
      await assertNotPaused(ctx, 'marketing');
    } catch (error) {
      if (isAppError(error) && error.code === 'paused') return 'paused' as const;
      throw error;
    }
    // A cancel asked for since the last heartbeat (a person cancelling the render) stops it too.
    if (g.jobId && (await getJob(ctx, g.jobId))?.cancelRequested) return 'paused' as const;
    if (live) {
      // Requests of one workspace and provider take turns here, so the limit holds.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`presenter-submit:${ctx.workspaceId}:${g.provider}`}, 0))`);
      const [{ n }] = (await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(presenterGenerations)
        .where(
          and(
            eq(presenterGenerations.workspaceId, ctx.workspaceId),
            eq(presenterGenerations.provider, g.provider),
            inArray(presenterGenerations.status, ['submitting', 'submitted']),
            // Soul ID training is not a generation slot.
            sql`${presenterGenerations.operation} <> 'identity_training'`,
            sql`${presenterGenerations.id} <> ${g.id}`,
          ),
        )) as [{ n: number }];
      if (Number(n) >= MAX_IN_FLIGHT) return 'busy' as const;
    }
    const now = ctx.now();
    const row = await transition(ctx, g, ['reserved'], {
      status: 'submitting',
      submitStartedAt: now,
      requestBody: storedRequest(prepared) as unknown as Record<string, unknown>,
      requestHash: prepared.requestHash,
      deadlineAt: new Date(now.getTime() + generationDeadlineMs(prepared.op)),
      error: null,
      ...(settleQuote ? { providerMeta: { ...g.providerMeta, quote: settleQuote, quotedBy: 'provider_estimate' } } : {}),
    });
    if (!row) return 'moved' as const;
    await logActivity(ctx, {
      workflow: 'creative',
      action: 'presenter.generation_submitting',
      subjectType: GENERATION_SUBJECT,
      subjectId: g.id,
      ...refsOf(g),
      summary: `Sending the ${describeGeneration(g)} to ${labelOf(g.provider)}.`,
      detail: { requestHash: prepared.requestHash, idempotencyKey: g.idempotencyKey },
    });
    return row;
  });
}

async function send(ctx: Ctx, g: PresenterGeneration, provider: PresenterVideoProvider, prepared: PreparedRequest): Promise<JobOutcome> {
  let outcome: SubmitOutcome;
  try {
    // No cancel signal here: stopping mid-send would only turn a known outcome into an unknown one.
    outcome = await provider.submit(prepared, { idempotencyKey: g.idempotencyKey });
  } catch (error) {
    // The adapters map network failures themselves; a throw is a refusal before sending.
    if (isAppError(error)) {
      outcome = { kind: 'rejected', retryable: false, code: error.code, message: error.message };
    } else {
      outcome = { kind: 'unknown', resendSafe: provider.capabilities.idempotentSubmit && prepared.resendable, message: errorMessage(error) };
    }
  }
  await hooks().afterSubmit?.(g, outcome);
  return recordSubmit(ctx, g, provider, prepared, outcome);
}

async function recordSubmit(ctx: Ctx, g: PresenterGeneration, provider: PresenterVideoProvider, prepared: PreparedRequest, outcome: SubmitOutcome): Promise<JobOutcome> {
  switch (outcome.kind) {
    case 'accepted': {
      const now = ctx.now();
      await ctx.db(async () => {
        const row = await transition(ctx, g, ['submitting'], {
          status: 'submitted',
          providerRequestId: outcome.providerRequestId,
          submittedAt: now,
          providerMeta: { ...g.providerMeta, ...sanitizeMeta(outcome.meta) },
        });
        if (!row) return;
        await logActivity(ctx, {
          workflow: 'creative',
          action: 'presenter.generation_submitted',
          subjectType: GENERATION_SUBJECT,
          subjectId: g.id,
          ...refsOf(g),
          summary: `${labelOf(g.provider)} accepted the ${describeGeneration(g)}.`,
          detail: { providerRequestId: outcome.providerRequestId, replay: outcome.meta.replay === true },
        });
      });
      return retryIn(pollDelayMs(g.provider as PresenterVideoProviderId, prepared.op, 1, g.id), 'Waiting for the result.');
    }
    case 'rejected':
      if (outcome.retryable) {
        // The provider says nothing was created (queue full, slow down, unavailable): back to
        // `reserved`, sent again later. Its reservation stays.
        await ctx.db(async () => {
          const row = await transition(ctx, g, ['submitting'], { status: 'reserved', submitStartedAt: null, deadlineAt: null, error: clean(outcome.message) });
          if (!row) return;
          await logActivity(ctx, {
            workflow: 'creative',
            action: 'presenter.generation_deferred',
            subjectType: GENERATION_SUBJECT,
            subjectId: g.id,
            ...refsOf(g),
            summary: `${labelOf(g.provider)} did not take the ${describeGeneration(g)} now, and nothing was created: ${clean(outcome.message)} It is sent again later.`,
            detail: { code: clean(outcome.code).slice(0, 80), retryAfterMs: outcome.retryAfterMs ?? null },
          });
        });
        return retryIn(outcome.retryAfterMs ?? 15_000, outcome.message);
      }
      return closeUnsent(ctx, { ...g, status: 'submitting' }, 'failed', outcome.code, outcome.message);
    case 'unknown': {
      if (outcome.resendSafe && prepared.resendable && provider.capabilities.idempotentSubmit) {
        // Documented safe: the next run sends the identical stored body with the same key.
        return retryIn(10_000, outcome.message);
      }
      if (provider.reconcile) {
        try {
          const found = await provider.reconcile(prepared);
          if (found?.kind === 'accepted') return recordSubmit(ctx, g, provider, prepared, found);
        } catch {
          // Could not look it up now: it stays unknown for the owner.
        }
      }
      return markUnknown(ctx, g, outcome.message);
    }
  }
}

/** Found `submitting` on a later run: the answer to the send was lost (or a worker died). */
async function resumeSubmitting(ctx: Ctx, g: PresenterGeneration, provider: PresenterVideoProvider): Promise<JobOutcome> {
  const stored = storedRequestSchema.safeParse(g.requestBody);
  // Lost answers are not resent forever: past the deadline the owner decides.
  if (g.deadlineAt && ctx.now().getTime() > g.deadlineAt.getTime()) {
    return markUnknown(ctx, g, `${labelOf(g.provider)} never answered the request before the deadline.`);
  }
  if (provider.capabilities.idempotentSubmit && stored.success && stored.data.resendable) {
    // Higgsfield documents this: the identical body with the same Idempotency-Key returns the
    // original request instead of creating a second one.
    return send(ctx, g, provider, preparedFromStored(stored.data));
  }
  if (provider.reconcile && stored.success) {
    try {
      const found = await provider.reconcile({ ...stored.data, body: stored.data.record });
      if (found?.kind === 'accepted') return recordSubmit(ctx, g, provider, { ...stored.data, body: stored.data.record }, found);
    } catch {
      // Falls through to unknown.
    }
  }
  return markUnknown(ctx, g, `The request was written ahead and may have been sent to ${labelOf(g.provider)}, but no answer was recorded.`);
}

function sanitizeMeta(meta: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta).slice(0, 20)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(key)) continue;
    if (typeof value === 'string') out[key] = clean(value).slice(0, 200);
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    else if (typeof value === 'boolean' || value === null) out[key] = value;
  }
  return out;
}

/**
 * One status check. The request id is known, so the provider is always asked first: a result
 * waiting there is collected however late the job runs (after a pause, a worker outage). The
 * deadline ends only a request the provider still reports as in progress.
 */
async function pollStep(ctx: Ctx, g: PresenterGeneration, provider: PresenterVideoProvider, run: GenerationRunControl): Promise<JobOutcome> {
  const op = g.operation as GenerationOpType;
  if (!g.providerRequestId) return markUnknown(ctx, g, 'The request was accepted without a request id.');
  let outcome: PollOutcome;
  try {
    outcome = await provider.poll({ providerRequestId: g.providerRequestId, op }, { signal: run.signal });
  } catch (error) {
    const after = error instanceof PresenterVideoError && error.retryAfterMs ? error.retryAfterMs : pollDelayMs(g.provider as PresenterVideoProviderId, op, run.attempt, g.id) * 2;
    return retryIn(after, `Checking the result failed: ${errorMessage(error)}`);
  }
  switch (outcome.kind) {
    case 'pending':
      if (g.deadlineAt && ctx.now().getTime() > g.deadlineAt.getTime()) {
        return markUnknown(ctx, g, `${labelOf(g.provider)} still reports it in progress past the deadline (${outcome.providerStatus ?? 'pending'}).`);
      }
      return retryIn(pollDelayMs(g.provider as PresenterVideoProviderId, op, run.attempt, g.id), `In progress at ${labelOf(g.provider)}${outcome.providerStatus ? ` (${outcome.providerStatus})` : ''}.`);
    case 'succeeded':
      return collect(ctx, g, provider, outcome, run);
    case 'failed':
    case 'moderated':
    case 'cancelled':
      return closeFinished(ctx, g, outcome);
  }
}

/** A terminal answer without a usable result: settle what the provider charges (§12), block renders. */
async function closeFinished(ctx: Ctx, g: PresenterGeneration, outcome: Extract<PollOutcome, { kind: 'failed' | 'moderated' | 'cancelled' }>): Promise<JobOutcome> {
  const conv = costConversion(ctx, resolvePresenterVideoSettings(ctx.workspace.settings).usdRate);
  const settlement = settleGeneration({
    provider: g.provider,
    outcome: outcome.kind === 'cancelled' ? 'cancelled' : outcome.kind,
    billedMicroUsd: outcome.kind === 'cancelled' ? undefined : outcome.billedMicroUsd,
    charged: outcome.kind === 'cancelled' ? 'no' : outcome.charged,
    quote: quoteOf(g),
    conv,
  });
  const status: PresenterGenerationStatus =
    outcome.kind === 'cancelled' ? 'cancelled' : outcome.kind === 'moderated' ? 'moderated' : outcome.code === 'expired' ? 'expired' : 'failed';
  const reason =
    outcome.kind === 'cancelled'
      ? `${labelOf(g.provider)} cancelled the request.`
      : outcome.kind === 'moderated'
        ? `${outcome.message} Prompts are never rewritten to get past a filter: change the line or the look.`
        : outcome.message;
  await ctx.db(async () => {
    const row = await transition(ctx, g, ['submitted'], {
      status,
      error: clean(reason),
      finishedAt: ctx.now(),
      actualMinor: settlement.actualMinor,
      costBasis: settlement.costBasis,
      billedMicroUsd: settlement.billedMicroUsd ?? null,
    });
    if (!row) return;
    await settleOrRelease(ctx, g, settlement.actualMinor, settlement.memo);
    await addRenderCost(ctx, g.renderId, settlement.actualMinor);
    if (settlement.needsReconciliation) await reconciliationAttention(ctx, row);
    await logActivity(ctx, {
      workflow: 'creative',
      action: `presenter.generation_${status}`,
      subjectType: GENERATION_SUBJECT,
      subjectId: g.id,
      ...refsOf(g),
      summary: `The ${describeGeneration(g)} ended ${status}: ${clean(reason)} Cost ${formatMoney(settlement.actualMinor, ctx.workspace.settings.currency)} (${settlement.costBasis}).`,
      detail: { status, costBasis: settlement.costBasis, actualMinor: settlement.actualMinor },
    });
    if (g.operation === 'clip') await blockRendersOf(ctx, row, status === 'moderated' ? 'presenter_moderated' : 'presenter_failed', reason);
    else await raiseLookAttention(ctx, row, reason);
  });
  return { status: 'succeeded', result: { generationId: g.id, status } };
}

async function settleOrRelease(ctx: Ctx, g: PresenterGeneration, actualMinor: number, memo: string): Promise<void> {
  if (!g.costReservationId) return;
  try {
    if (actualMinor > 0) await settleCost(ctx, g.costReservationId, { actualMinor, memo: `${describeGeneration(g)}: ${memo}`.slice(0, 300) });
    else await releaseReservation(ctx, g.costReservationId, `Not charged: ${memo}`);
  } catch (error) {
    if (!(error instanceof ConflictError)) throw error;
  }
}

async function reconciliationAttention(ctx: Ctx, g: PresenterGeneration): Promise<void> {
  await upsertAttention(ctx, {
    kind: 'review',
    code: 'presenter_cost_unbilled',
    title: 'Check a presenter cost in the provider console',
    body: `The ${describeGeneration(g)} came back without a bill, so its quoted maximum (${formatMoney(g.actualMinor ?? g.quotedMinor, ctx.workspace.settings.currency)}) is recorded. Compare it with the ${labelOf(g.provider)} console.`,
    actionLabel: 'Review budget',
    actionHref: '/app/budget',
    dedupeKey: `presenter_cost_unbilled:${g.id}`,
    subjectType: GENERATION_SUBJECT,
    subjectId: g.id,
  });
}

/** Store a downloaded output as a private asset (or find the one stored by an earlier run). */
async function storeOutput(ctx: Ctx, g: PresenterGeneration, index: number, media: DownloadedMedia, model: string | null): Promise<{ id: string; kind: string }> {
  const kind = media.kind === 'mp4' ? 'presenter_clip' : 'presenter_still';
  let width: number | null = null;
  let height: number | null = null;
  let durationMs: number | null = null;
  if (media.kind === 'mp4') {
    try {
      const probe = probeVideo(media.bytes);
      width = probe.video?.width ?? null;
      height = probe.video?.height ?? null;
      durationMs = probe.durationMs;
    } catch {
      // Sniffed as MP4 but not probed: kept, and the quality check will say so.
    }
  } else {
    const size = readImageSize(media.bytes);
    width = size?.width ?? null;
    height = size?.height ?? null;
  }
  const asset = await createAsset(ctx, {
    kind,
    label: `${describeGeneration(g)} ${index + 1}.${media.kind === 'jpeg' ? 'jpg' : media.kind}`,
    bytes: media.bytes,
    mime: media.mime,
    width,
    height,
    durationMs,
    meta: {
      generationId: g.id,
      outputIndex: index,
      provider: g.provider,
      providerRequestId: g.providerRequestId,
      model,
      settingsHash: g.settingsHash,
      ...(g.operation === 'clip' ? { clipKey: g.outputKey } : {}),
      simulated: g.provider === 'simulator',
    },
  });
  return { id: asset.id, kind };
}

async function collect(ctx: Ctx, g: PresenterGeneration, provider: PresenterVideoProvider, outcome: Extract<PollOutcome, { kind: 'succeeded' }>, run: GenerationRunControl): Promise<JobOutcome> {
  const op = g.operation as GenerationOpType;
  const model = outcome.model ?? null;
  const outputs = outcome.outputs.slice(0, MAX_OUTPUTS);
  const outputIds: string[] = [];
  const stillIds: string[] = [];
  const conv = costConversion(ctx, resolvePresenterVideoSettings(ctx.workspace.settings).usdRate);
  // Every output is fetched before any is stored, so a download tried again later leaves no
  // half-stored set behind.
  const fetched: DownloadedMedia[] = [];
  for (const output of outputs) {
    try {
      fetched.push(await provider.download(output, { op, signal: run.signal }));
    } catch (error) {
      // Interrupted (a pause, a stopping worker) or a passing failure: the result is still at the
      // provider, so it is collected later. Nothing is settled, and the attempt still counts as made.
      if (run.signal.aborted || run.isCancelRequested() || (error instanceof PresenterVideoError && error.code === 'download_failed' && error.retryable)) {
        return retryIn(pollDelayMs(g.provider as PresenterVideoProviderId, op, run.attempt, g.id), `Download not finished, trying again: ${errorMessage(error)}`);
      }
      // On a host the app does not know yet (Higgsfield's output host is not documented): the
      // owner can allow it, and the result is collected while it is still kept.
      if (isHostRefusal(error)) return holdForHost(ctx, g, conv, outcome, error);
      // A definitive refusal (too large, the wrong kind of file, gone): made and charged, unusable.
      return closeUnusable(ctx, g, conv, outcome, `The result could not be stored: ${errorMessage(error)}`);
    }
  }
  // Stopped after the downloads: nothing is stored now, so a later run stores the set whole.
  if (run.signal.aborted || run.isCancelRequested()) return retryIn(5_000, 'Stopped before the result was stored; it is collected later.');
  for (const [index, media] of fetched.entries()) {
    const stored = await storeOutput(ctx, g, index, media, model);
    outputIds.push(stored.id);
    if (media.kind === 'mp4') {
      try {
        // Local FFmpeg work on a paid result already downloaded: finished even when a pause arrives.
        const stills = await extractClipStills(media.bytes);
        for (const still of stills) {
          const asset = await createAsset(ctx, {
            kind: 'presenter_still',
            label: `${describeGeneration(g)} still at ${(still.atMs / 1000).toFixed(1)} s.png`,
            bytes: still.png,
            mime: 'image/png',
            width: readImageSize(still.png)?.width ?? null,
            height: readImageSize(still.png)?.height ?? null,
            meta: { generationId: g.id, stillOf: stored.id, atMs: still.atMs, provider: g.provider, simulated: g.provider === 'simulator' },
          });
          stillIds.push(asset.id);
        }
      } catch (error) {
        // Stills serve the continuity review; without FFmpeg there are none, and the review says so.
        console.warn(`[presenter] stills of ${g.id} could not be made:`, errorMessage(error));
      }
    }
  }
  const settlement = settleGeneration({ provider: g.provider, outcome: 'succeeded', billedMicroUsd: outcome.billedMicroUsd, quote: quoteOf(g), conv });
  const meta = sanitizeMeta(outcome.meta);
  const customReferenceId = typeof outcome.meta.customReferenceId === 'string' ? outcome.meta.customReferenceId : null;
  let finished: PresenterGeneration | null = null;
  await ctx.db(async () => {
    finished = await transition(ctx, g, ['submitted'], {
      status: 'succeeded',
      outputAssetIds: outputIds,
      stillAssetIds: stillIds,
      finishedAt: ctx.now(),
      actualMinor: settlement.actualMinor,
      costBasis: settlement.costBasis,
      billedMicroUsd: settlement.billedMicroUsd ?? null,
      error: null,
      providerMeta: { ...g.providerMeta, ...meta, ...(model ? { model } : {}), ...(outcome.expiresAt ? { expiresAt: outcome.expiresAt.toISOString() } : {}) },
    });
    if (!finished) return;
    await settleOrRelease(ctx, g, settlement.actualMinor, settlement.memo);
    await addRenderCost(ctx, g.renderId, settlement.actualMinor);
    if (settlement.needsReconciliation) await reconciliationAttention(ctx, finished);
    await resolveAttention(ctx, `presenter_output_host:${g.id}`);
    if (g.operation === 'identity_training' && customReferenceId) await adoptTrainedIdentity(ctx, finished, customReferenceId);
    await logActivity(ctx, {
      workflow: 'creative',
      action: 'presenter.generation_succeeded',
      subjectType: GENERATION_SUBJECT,
      subjectId: g.id,
      ...refsOf(g),
      summary:
        `${labelOf(g.provider)} made the ${describeGeneration(g)}: ${outputIds.length} ${outputIds.length === 1 ? 'file' : 'files'} stored privately; ` +
        `cost ${formatMoney(settlement.actualMinor, ctx.workspace.settings.currency)} (${settlement.costBasis}).`,
      detail: { outputAssetIds: outputIds, stillAssetIds: stillIds, costBasis: settlement.costBasis, actualMinor: settlement.actualMinor },
    });
    if (g.operation === 'clip') await maybeStartRendersFor(ctx, g.id);
  });
  if (finished && resolvePresenterVideoSettings(ctx.workspace.settings).deleteProviderCopies && provider.forget && g.providerRequestId) {
    try {
      await provider.forget({ providerRequestId: g.providerRequestId, op });
    } catch (error) {
      // The provider deletes its copy on its own schedule anyway (7 days at Higgsfield).
      console.warn(`[presenter] could not delete the provider copy of ${g.id}:`, errorMessage(error));
    }
  }
  return { status: 'succeeded', result: { generationId: g.id, status: 'succeeded', outputs: outputIds.length } };
}

/** How long a finished result stays at the provider when it does not say (Higgsfield: `Hf-Expires-After` 24 h). */
const RESULT_KEPT_MS = 24 * 60 * MINUTE;
const HOST_RETRY_MS = 10 * MINUTE;

/**
 * A paid result on an output host the app does not expect (N1). It is never fetched from there
 * unasked; the generation stays `submitted`, the owner hears which host it was, and the result
 * is collected on a later check once the host is allowed (`HIGGSFIELD_OUTPUT_HOSTS` /
 * `XAI_OUTPUT_HOSTS`). Once the provider no longer keeps it, it ends as made but unusable.
 */
async function holdForHost(ctx: Ctx, g: PresenterGeneration, conv: ReturnType<typeof costConversion>, outcome: Extract<PollOutcome, { kind: 'succeeded' }>, error: PresenterVideoError): Promise<JobOutcome> {
  const host = typeof error.detail?.host === 'string' ? error.detail.host.slice(0, 253) : 'an unknown host';
  const keptUntil = outcome.expiresAt ?? new Date((g.submittedAt ?? g.submitStartedAt ?? ctx.now()).getTime() + RESULT_KEPT_MS);
  if (ctx.now().getTime() >= keptUntil.getTime()) {
    await resolveAttention(ctx, `presenter_output_host:${g.id}`);
    return closeUnusable(ctx, g, conv, outcome, `The result was on ${host}, which was never allowed as an output host before the provider stopped keeping it.`);
  }
  const variable = g.provider === 'xai' ? 'XAI_OUTPUT_HOSTS' : 'HIGGSFIELD_OUTPUT_HOSTS';
  await ctx.db(async () => {
    await upsertAttention(ctx, {
      kind: 'held',
      code: 'presenter_output_host',
      title: 'A paid presenter result waits on an unknown host',
      body:
        `${labelOf(g.provider)} finished the ${describeGeneration(g)}, but the file is on ${host}, which is not one of its known output hosts, so it was not downloaded. ` +
        `If ${host} is ${labelOf(g.provider)}'s own, add it to ${variable} and restart the app: the result is collected on the next check (every ${HOST_RETRY_MS / MINUTE} minutes) while ${labelOf(g.provider)} keeps it, until ${keptUntil.toISOString().slice(0, 16).replace('T', ' ')} UTC. Its money stays reserved until then.`,
      actionLabel: 'Open presenter',
      actionHref: `/app/presenters/${g.presenterId}`,
      dedupeKey: `presenter_output_host:${g.id}`,
      subjectType: GENERATION_SUBJECT,
      subjectId: g.id,
    });
    await logActivity(ctx, {
      workflow: 'creative',
      action: 'presenter.generation_output_held',
      subjectType: GENERATION_SUBJECT,
      subjectId: g.id,
      ...refsOf(g),
      summary: `The result of the ${describeGeneration(g)} is on ${host}, which is not an expected output host; it was not downloaded, and waits for the owner.`,
      detail: { host, keptUntil: keptUntil.toISOString() },
    });
  });
  return retryIn(HOST_RETRY_MS, `The result is on ${host}, which is not an allowed output host.`);
}

/** The provider finished (and charges for it), but its output cannot be stored or used. */
async function closeUnusable(ctx: Ctx, g: PresenterGeneration, conv: ReturnType<typeof costConversion>, outcome: Extract<PollOutcome, { kind: 'succeeded' }>, reason: string): Promise<JobOutcome> {
  const settlement = settleGeneration({ provider: g.provider, outcome: 'succeeded', billedMicroUsd: outcome.billedMicroUsd, quote: quoteOf(g), conv });
  await ctx.db(async () => {
    const row = await transition(ctx, g, ['submitted'], {
      status: 'failed',
      error: clean(reason),
      finishedAt: ctx.now(),
      actualMinor: settlement.actualMinor,
      costBasis: settlement.costBasis,
      billedMicroUsd: settlement.billedMicroUsd ?? null,
    });
    if (!row) return;
    await settleOrRelease(ctx, g, settlement.actualMinor, settlement.memo);
    await addRenderCost(ctx, g.renderId, settlement.actualMinor);
    await logActivity(ctx, {
      workflow: 'creative',
      action: 'presenter.generation_failed',
      subjectType: GENERATION_SUBJECT,
      subjectId: g.id,
      ...refsOf(g),
      summary: `The ${describeGeneration(g)} was made but could not be used: ${clean(reason)} Its cost is kept.`,
      detail: { costBasis: settlement.costBasis, actualMinor: settlement.actualMinor },
    });
    if (g.operation === 'clip') await blockRendersOf(ctx, row, 'presenter_failed', reason);
    else await raiseLookAttention(ctx, row, reason);
  });
  return { status: 'succeeded', result: { generationId: g.id, status: 'failed' } };
}

/** A trained Soul ID becomes the draft look's identity for keyframes (Higgsfield; the simulator mirrors it). */
async function adoptTrainedIdentity(ctx: Ctx, g: PresenterGeneration, customReferenceId: string): Promise<void> {
  if (!/^[A-Za-z0-9-]{8,64}$/.test(customReferenceId)) return;
  await ctx.db(async (tx) => {
    const [version] = await tx
      .select()
      .from(presenterVersions)
      .where(and(eq(presenterVersions.workspaceId, ctx.workspaceId), eq(presenterVersions.id, g.presenterVersionId)))
      .limit(1)
      .for('update');
    if (!version || version.status !== 'draft') return;
    const draft = lookDraftOf(version);
    if (!draft || draft.provider !== g.provider) return;
    const next = { ...draft, soul: { customReferenceId, styleId: HIGGSFIELD_DEFAULT_STYLE_ID, strength: 1 } };
    await tx
      .update(presenterVersions)
      .set({ renderingSettings: { ...version.renderingSettings, [LOOK_DRAFT_KEY]: next } })
      .where(and(eq(presenterVersions.workspaceId, ctx.workspaceId), eq(presenterVersions.id, version.id)));
    await logActivity(ctx, {
      workflow: 'creative',
      action: 'presenter.look_trained',
      subjectType: SUBJECT.presenterVersion,
      subjectId: version.id,
      summary: 'The trained identity is ready; new keyframes of this look use it.',
      detail: { generationId: g.id },
    });
  });
}

/* ───────────── when the job ends without finishing ───────────── */

/**
 * `presenter_gen.run` ended failed or cancelled without its handler finishing (a pause, a
 * person, a dead worker, attempts used up). Idempotent. Never resends:
 * - still `reserved` (never sent): released and cancelled;
 * - `submitting`: resumed later when the provider takes the identical request again (the new
 *   job sends it with the same key once marketing work runs), otherwise `unknown`;
 * - `submitted`: Higgsfield is asked to cancel (a queued request is refunded); anything still
 *   running is collected later by a new job (it is paid), after a pause once work resumes.
 */
export async function onPresenterGenerationJobEnded(ctx: Ctx, job: Pick<Job, 'id' | 'status' | 'payload' | 'error' | 'attempts' | 'maxAttempts'>): Promise<void> {
  const generationId = typeof job.payload.generationId === 'string' ? job.payload.generationId : '';
  const g = generationId ? await getPresenterGeneration(ctx, generationId) : null;
  if (!g || (g.jobId && g.jobId !== job.id)) return;
  const reason = job.error ?? (job.status === 'cancelled' ? 'Cancelled.' : 'The job stopped.');
  const cancelled = job.status === 'cancelled';
  const refs = { renderId: g.renderId, ...refsOf(g) };

  if (g.status === 'reserved') {
    await closeUnsent(ctx, g, 'cancelled', cancelled ? 'cancelled' : 'job_failed', `It was stopped before it was sent (${reason.replace(/\.$/, '')}).`);
    return;
  }
  let provider: PresenterVideoProvider | null = null;
  try {
    provider = await presenterProvider(ctx, g.provider as PresenterVideoProviderId);
  } catch {
    provider = null;
  }
  if (g.status === 'submitting') {
    const stored = storedRequestSchema.safeParse(g.requestBody);
    if (cancelled && provider?.capabilities.idempotentSubmit && stored.success && stored.data.resendable) {
      await markInterrupted(ctx, g);
      await enqueueGeneration(ctx, g, refs, `pgen:${g.id}:${job.id}`);
      return;
    }
    await markUnknown(ctx, g, `The job stopped while the request was being sent (${reason.replace(/\.$/, '')}).`);
    return;
  }
  if (g.status === 'submitted') {
    if (!cancelled) {
      await markUnknown(ctx, g, `The job stopped while waiting for the result (${reason.replace(/\.$/, '')}).`);
      return;
    }
    if (provider && g.providerRequestId) {
      try {
        const answer = await provider.cancel({ providerRequestId: g.providerRequestId, op: g.operation as GenerationOpType }, { signal: AbortSignal.timeout(10_000) });
        if (answer === 'cancelled') {
          // Cancelled while queued: refunded, nothing to collect.
          await closeFinished(ctx, g, { kind: 'cancelled' });
          return;
        }
      } catch {
        // It keeps running and is collected later.
      }
    }
    // Paid and on its way: collected when work resumes; the stopped time does not count against its deadline.
    await markInterrupted(ctx, g);
    await enqueueGeneration(ctx, g, refs, `pgen:${g.id}:${job.id}`);
  }
}

/* ───────────── the owner resolves an unknown outcome ───────────── */

export type UnknownResolution =
  /** The provider has no such request: release the money; a new attempt gets a new key. */
  | { kind: 'not_created' }
  /** It exists under this request id: poll it again. */
  | { kind: 'created'; providerRequestId: string }
  /** Keep the quoted maximum as its cost and close it. */
  | { kind: 'keep_cost' };

const resolutionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('not_created') }),
  z.object({ kind: z.literal('created'), providerRequestId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/) }),
  z.object({ kind: z.literal('keep_cost') }),
]);

/** Owner only: resolve a generation whose outcome is unknown (presenter-video design §6.4). */
export async function resolveUnknownGeneration(ctx: Ctx, generationId: string, raw: UnknownResolution): Promise<PresenterGeneration> {
  requireRole(ctx, 'owner');
  const resolution = resolutionSchema.parse(raw);
  const g = await getPresenterGeneration(ctx, generationId);
  if (!g) throw new NotFoundError('Presenter generation');
  if (g.status !== 'unknown') throw new ConflictError(`This step is ${g.status}, not unknown.`);
  const now = ctx.now();
  await ctx.db(async () => {
    if (resolution.kind === 'created') {
      const row = await transition(ctx, g, ['unknown'], {
        status: 'submitted',
        providerRequestId: resolution.providerRequestId,
        submittedAt: g.submittedAt ?? now,
        deadlineAt: new Date(now.getTime() + generationDeadlineMs(g.operation as GenerationOpType)),
        error: null,
      });
      if (!row) throw new ConflictError('This step changed while it was being resolved.');
      await enqueueGeneration(ctx, row, { renderId: g.renderId, ...refsOf(g) }, `pgen:${g.id}:resolved:${now.getTime()}`);
    } else {
      const keep = resolution.kind === 'keep_cost';
      const row = await transition(ctx, g, ['unknown'], {
        status: keep ? 'failed' : 'cancelled',
        finishedAt: now,
        actualMinor: keep ? g.quotedMinor : 0,
        costBasis: keep ? 'unbilled_estimate' : null,
        error: keep ? 'Outcome unknown; the owner kept the quoted maximum as its cost.' : 'The owner confirmed it was not created.',
      });
      if (!row) throw new ConflictError('This step changed while it was being resolved.');
      await settleOrRelease(ctx, g, keep ? g.quotedMinor : 0, keep ? 'outcome unknown, quoted maximum kept by the owner' : 'not created (confirmed by the owner)');
      if (keep) await addRenderCost(ctx, g.renderId, g.quotedMinor);
    }
    await resolveAttention(ctx, `presenter_generation_unknown:${g.id}`);
    await logActivity(ctx, {
      workflow: 'creative',
      action: 'presenter.generation_resolved',
      subjectType: GENERATION_SUBJECT,
      subjectId: g.id,
      ...refsOf(g),
      summary:
        resolution.kind === 'created'
          ? `The owner confirmed the ${describeGeneration(g)} exists; polling it again.`
          : resolution.kind === 'keep_cost'
            ? `The owner kept the quoted maximum (${formatMoney(g.quotedMinor, ctx.workspace.settings.currency)}) as the cost of the ${describeGeneration(g)}.`
            : `The owner confirmed the ${describeGeneration(g)} was not created; its reservation was released.`,
      detail: { resolution: resolution.kind },
    });
  });
  return (await getPresenterGeneration(ctx, generationId))!;
}

/* ───────────── spoken lines (synchronous) ───────────── */

export interface SpokenLineResult {
  assetId: string;
  sha256: string;
  durationMs: number;
  generationId: string;
  reused: boolean;
}

export type SpeakResult = { ok: true; line: SpokenLineResult } | { ok: false; code: string; message: string; hold?: BudgetHold };

/** How long a voice line may stay `submitting` before it is treated as lost. */
const VOICE_STALE_MS = 10 * MINUTE;

/**
 * Speak one approved line in the presenter's preset voice (TTS) and store it as a private
 * `voice_line` asset. Reused at no cost when the same voice already spoke the same words. The
 * paid call follows the same rules as every generation: quote, reserve, write ahead, settle; and
 * nothing new is spoken while the workspace is paused (`paused`).
 * xAI speech has no idempotency: a lost answer is never resent; its quoted maximum (a cent or
 * so) is kept as its cost and a new attempt is made.
 */
export async function speakLine(
  ctx: Ctx,
  input: {
    presenterId: string;
    presenterVersionId: string;
    voice: PresetVoice;
    text: string;
    purpose: 'voice_line' | 'voice_sample';
    outputKey: string;
    describe: string;
    allowedNames: string[];
    campaignId?: string | null;
    creativeId?: string | null;
    productId?: string | null;
    scriptRevisionId?: string | null;
    sceneId?: string | null;
    signal?: AbortSignal;
  },
): Promise<SpeakResult> {
  const reused = await findSucceeded(ctx, input.outputKey);
  if (reused?.outputAssetIds[0]) {
    const assetId = reused.outputAssetIds[0];
    const meta = reused.providerMeta;
    return {
      ok: true,
      line: { assetId, sha256: String(meta.sha256 ?? ''), durationMs: Number(meta.durationMs ?? 0), generationId: reused.id, reused: true },
    };
  }
  // A line lost on its way (worker died mid-call): that attempt is never resent. Its quoted
  // maximum is kept as its cost (a lost answer may have been billed), and a new attempt is made.
  const pending = await findInFlight(ctx, input.outputKey);
  if (pending) {
    const stale = !pending.submitStartedAt || ctx.now().getTime() - pending.submitStartedAt.getTime() > VOICE_STALE_MS;
    if (!stale && pending.status === 'submitting') return { ok: false, code: 'busy', message: 'This line is being spoken right now. Try again in a minute.' };
    await ctx.db(async () => {
      const kept = pending.status === 'submitting';
      const row = await transition(ctx, pending, ['reserved', 'submitting'], {
        // Closed here and settled: not `unknown`, which waits for the owner (a cent at most).
        status: kept ? 'failed' : 'cancelled',
        finishedAt: ctx.now(),
        actualMinor: kept ? pending.quotedMinor : 0,
        costBasis: kept ? 'unbilled_estimate' : null,
        error: kept ? 'The answer was lost; never resent. The quoted maximum is kept as its cost.' : 'Never sent.',
      });
      if (!row) return;
      await settleOrRelease(ctx, pending, kept ? pending.quotedMinor : 0, kept ? 'speech outcome unknown, quoted maximum kept' : 'never sent');
      await logActivity(ctx, {
        workflow: 'creative',
        action: kept ? 'presenter.generation_failed' : 'presenter.generation_cancelled',
        subjectType: GENERATION_SUBJECT,
        subjectId: pending.id,
        ...refsOf(pending),
        summary: kept
          ? `The answer to the ${describeGeneration(pending)} was lost; it is never resent. Its quoted maximum (${formatMoney(pending.quotedMinor, ctx.workspace.settings.currency)}) is kept as its cost, and the line is spoken again as a new attempt.`
          : `The ${describeGeneration(pending)} was never sent; its reservation was released.`,
        detail: { status: row.status, costBasis: row.costBasis },
      });
    });
  }

  // Speech is paid work: nothing is spoken while marketing work is paused (REQUIREMENTS W3). The
  // line stays unspoken (the captions carry it) and is spoken when the script is saved again.
  try {
    await assertNotPaused(ctx, 'marketing');
  } catch (error) {
    if (isAppError(error) && error.code === 'paused') {
      return { ok: false, code: 'paused', message: 'Marketing work is paused, so nothing was spoken. Resume it, then save the script (or ask for the sample) again.' };
    }
    throw error;
  }
  const voiceProvider = await presenterVoice(ctx, input.voice);
  const quote = voiceProvider.quote(input.text);
  const reserved = await reserveGeneration(ctx, {
    presenterId: input.presenterId,
    presenterVersionId: input.presenterVersionId,
    provider: voiceProvider.id === 'simulator' ? 'simulator' : 'xai_tts',
    operation: 'voice_line',
    purpose: input.purpose,
    outputKey: input.outputKey,
    settingsHash: contentHash({ voice: input.voice }),
    opSpec: { type: 'voice_line', text: input.text, voice: input.voice, allowedNames: input.allowedNames },
    quote,
    describe: input.describe,
    campaignId: input.campaignId,
    creativeId: input.creativeId,
    productId: input.productId,
    scriptRevisionId: input.scriptRevisionId,
    sceneId: input.sceneId,
  });
  if (!reserved.ok) return { ok: false, code: reserved.hold.code, message: reserved.hold.message, hold: reserved.hold };
  const g = reserved.generation;
  const now = ctx.now();
  // Written ahead: `submitting` commits before the paid call.
  const sending = await ctx.db(async () => {
    const row = await transition(ctx, g, ['reserved'], {
      status: 'submitting',
      submitStartedAt: now,
      requestBody: { v: 1, provider: g.provider, op: 'voice_line', text: input.text, voice: input.voice },
      requestHash: contentHash({ text: input.text, voice: input.voice }),
    });
    if (!row) return null;
    await logActivity(ctx, {
      workflow: 'creative',
      action: 'presenter.generation_submitting',
      subjectType: GENERATION_SUBJECT,
      subjectId: g.id,
      campaignId: input.campaignId ?? null,
      productId: input.productId ?? null,
      summary: `Speaking the ${describeGeneration(g)} with ${labelOf(g.provider)}.`,
      detail: { requestHash: row.requestHash, voice: input.voice.voiceId },
    });
    return row;
  });
  if (!sending) return { ok: false, code: 'conflict', message: 'The line changed while it was being spoken.' };

  const conv = costConversion(ctx, resolvePresenterVideoSettings(ctx.workspace.settings).usdRate);
  let spoken;
  try {
    spoken = await voiceProvider.speak(input.text, input.voice, { signal: input.signal });
  } catch (error) {
    // Speech has no idempotency key: a lost answer is never resent. The attempt is closed with
    // its quoted maximum kept as its cost (it may have been billed); a refusal costs nothing.
    const unknown = error instanceof PresenterVideoError && error.outcomeUnknown;
    await ctx.db(async () => {
      const row = await transition(ctx, sending, ['submitting'], {
        status: 'failed',
        finishedAt: ctx.now(),
        actualMinor: unknown ? g.quotedMinor : 0,
        costBasis: unknown ? 'unbilled_estimate' : null,
        error: clean(unknown ? `Outcome unknown, never resent: ${errorMessage(error)}` : errorMessage(error)),
      });
      if (!row) return;
      await settleOrRelease(ctx, g, unknown ? g.quotedMinor : 0, unknown ? 'speech outcome unknown, quoted maximum kept' : 'speech refused, nothing made');
      await logActivity(ctx, {
        workflow: 'creative',
        action: 'presenter.generation_failed',
        subjectType: GENERATION_SUBJECT,
        subjectId: g.id,
        campaignId: input.campaignId ?? null,
        productId: input.productId ?? null,
        summary: unknown
          ? `The answer to the ${describeGeneration(g)} was lost: ${clean(errorMessage(error))} It is never resent; its quoted maximum (${formatMoney(g.quotedMinor, ctx.workspace.settings.currency)}) is kept as its cost.`
          : `The ${describeGeneration(g)} was not made: ${clean(errorMessage(error))}`,
        detail: { outcomeUnknown: unknown, costBasis: unknown ? 'unbilled_estimate' : null },
      });
    });
    const code = isAppError(error) ? error.code : 'speech_failed';
    return { ok: false, code, message: errorMessage(error) };
  }

  const asset = await createAsset(ctx, {
    kind: 'voice_line',
    label: `${input.describe}.wav`,
    bytes: spoken.wav48k,
    mime: 'audio/wav',
    durationMs: spoken.durationMs,
    productId: input.productId ?? null,
    meta: { generationId: g.id, provider: g.provider, voice: input.voice.voiceId, simulated: voiceProvider.simulated, text: spoken.text.slice(0, 600) },
  });
  const settlement = settleGeneration({ provider: g.provider, outcome: 'succeeded', billedMicroUsd: spoken.billedMicroUsd, quote: quoteOf(g), conv });
  await ctx.db(async () => {
    const row = await transition(ctx, sending, ['submitting'], {
      status: 'succeeded',
      outputAssetIds: [asset.id],
      finishedAt: ctx.now(),
      actualMinor: settlement.actualMinor,
      costBasis: settlement.costBasis,
      billedMicroUsd: settlement.billedMicroUsd ?? null,
      providerMeta: { ...g.providerMeta, sha256: spoken.sha256, durationMs: spoken.durationMs },
    });
    if (!row) return;
    await settleOrRelease(ctx, g, settlement.actualMinor, settlement.memo);
    await logActivity(ctx, {
      workflow: 'creative',
      action: 'presenter.generation_succeeded',
      subjectType: GENERATION_SUBJECT,
      subjectId: g.id,
      campaignId: input.campaignId ?? null,
      productId: input.productId ?? null,
      summary: `Spoke the ${describeGeneration(g)} (${(spoken.durationMs / 1000).toFixed(1)} s); cost ${formatMoney(settlement.actualMinor, ctx.workspace.settings.currency)} (${settlement.costBasis}).`,
      detail: { assetId: asset.id, costBasis: settlement.costBasis },
    });
  });
  return { ok: true, line: { assetId: asset.id, sha256: asset.sha256, durationMs: spoken.durationMs, generationId: g.id, reused: false } };
}

export { describeGeneration, labelOf as providerLabel };
