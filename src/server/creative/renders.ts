/**
 * Renders (REQUIREMENTS B3, B6, R2, release 02).
 *
 * A render starts only from an approved script revision whose approval still applies, an
 * approved presenter revision, an active rights grant for every asset that is not the
 * workspace's own, a workspace that is not paused, and a successful cost reservation of the
 * renderer's quote under the task key `render:<revisionId>:<attempt>`. A refused reservation
 * leaves a `blocked` render with the hold code for the owner; nothing is spent. The job renders
 * outside any transaction, stores the MP4, thumbnail and captions as private assets, records
 * the render hash and settles the actual cost, also when the render failed.
 */
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { campaigns, creatives, renders, scriptRevisions } from '@/db/schema';
import { BlockedError, ConflictError, NotFoundError, ValidationError, errorMessage, isAppError } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { formatMoney } from '@/lib/money';
import {
  activeHolds,
  actorLabel,
  assertNotHeld,
  assertNotPaused,
  cancelJob,
  createAsset,
  decideApproval,
  enqueueJob,
  expireApprovals,
  getAsset,
  getJob,
  getValidApproval,
  hasRole,
  logActivity,
  releaseReservation,
  requestApproval,
  requireRole,
  reserveCost,
  resolveAttention,
  resolvePresenterVideoSettings,
  setAssetPublic,
  settleCost,
  upsertAttention,
  type Ctx,
  type Job,
  type JobOutcome,
  type JobRun,
} from '@/server/core';
import { getProduct, listRights } from '@/server/evidence';
import { getVideoRenderer, type VideoRenderer } from '@/server/providers/video';
import { PRESENTER_VIDEO_LABELS, type Quote } from '@/server/providers/presenter-video';
import {
  enqueueGeneration,
  findInFlight,
  findSucceeded,
  listPresenterGenerations,
  presenterClipsOf,
  releaseUnstartedGeneration,
  type PresenterClipEntry,
  type PresenterGeneration,
} from './presenter-generations';
import { planPresenterRender, reservePresenterClips, type PresenterRenderPlan } from './presenter-video';
import { getPresenterVersion, presenterRights, presenterVersionHash } from './presenters';
import { getQualityReview } from './quality';
import { getScriptRevision, scriptGateProblems } from './scripts';
import { specForRevision } from './spec';
import { assertCampaignOpen, SUBJECT, type Render, type ScriptRevision } from './types';

/* ───────────── renderer selection ───────────── */

const rendererRef = globalThis as unknown as { __creativeRenderer?: VideoRenderer | null };

/** Tests (and diagnostics) replace the renderer. Pass null to go back to the default. */
export function setVideoRendererOverride(renderer: VideoRenderer | null): void {
  rendererRef.__creativeRenderer = renderer;
}

/** Demo workspaces always use the simulator, so demo data never depends on the machine. */
async function rendererFor(ctx: Ctx): Promise<VideoRenderer> {
  return rendererRef.__creativeRenderer ?? (await getVideoRenderer({ forceSimulator: ctx.workspace.isDemo }));
}

/**
 * Asset kinds the workspace makes itself; any other kind needs a rights grant to be rendered.
 * Generated presenter stills are covered by the presenter approval and its likeness grant.
 */
const OWNED_KINDS = new Set(['screenshot', 'photo', 'reference_image', 'thumbnail', 'presenter_still']);

/** Renders that are still on their way: a second request answers with the same one. */
const LIVE_RENDER: Render['status'][] = ['preparing', 'queued', 'rendering'];

export interface RenderRequestResult {
  render: Render;
  /** True when the budget refused the reservation; the render is `blocked` and nothing was spent. */
  blocked: boolean;
  hold: { code: string; message: string; availableMinor: number } | null;
}

/* ───────────── gates ───────────── */

async function loadRevision(ctx: Ctx, revisionId: string) {
  const revision = await getScriptRevision(ctx, revisionId);
  if (!revision) throw new NotFoundError('Script revision');
  const [row] = await ctx.db((tx) =>
    tx
      .select({ creative: creatives, campaign: campaigns })
      .from(creatives)
      .innerJoin(campaigns, eq(campaigns.id, creatives.campaignId))
      .where(and(eq(creatives.workspaceId, ctx.workspaceId), eq(creatives.id, revision.creativeId)))
      .limit(1),
  );
  if (!row) throw new NotFoundError('Creative');
  return { revision, ...row };
}

/** Everything that must hold before paid work starts. Throws BlockedError naming the first gate that fails. */
export async function assertRenderable(ctx: Ctx, revision: ScriptRevision): Promise<{ presenterId: string; presenterVersionId: string }> {
  const { creative, campaign } = await loadRevision(ctx, revision.id);
  await assertNotPaused(ctx, 'marketing');
  assertCampaignOpen(campaign, 'render a video');
  if (revision.status !== 'approved' || !(await getValidApproval(ctx, SUBJECT.scriptRevision, revision.id, revision.contentHash))) {
    throw new BlockedError('not_approved', `Revision ${revision.revisionNo} is not approved. The owner approves the exact script before a render.`, {
      scriptRevisionId: revision.id,
    });
  }
  await assertNotHeld(ctx, SUBJECT.scriptRevision, revision.id);
  await assertNotHeld(ctx, SUBJECT.creative, creative.id);
  await assertNotHeld(ctx, SUBJECT.campaign, campaign.id);

  const pvId = creative.presenterVersionId ?? campaign.presenterVersionId;
  const pv = pvId ? await getPresenterVersion(ctx, pvId) : null;
  if (!pv) throw new BlockedError('not_approved', 'This campaign has no presenter. Choose an approved character revision first.');
  await assertNotHeld(ctx, SUBJECT.presenterVersion, pv.version.id);
  if (pv.version.status !== 'approved' || !(await getValidApproval(ctx, SUBJECT.presenterVersion, pv.version.id, presenterVersionHash(pv.presenter, pv.version)))) {
    throw new BlockedError('not_approved', `${pv.presenter.name} revision ${pv.version.revisionNo} is not approved. Approve the character first.`, {
      presenterVersionId: pv.version.id,
    });
  }
  const rights = await presenterRights(ctx, pv.presenter, pv.version);
  if (rights.problems.length > 0) throw new BlockedError('missing_rights', rights.problems.join(' '), { presenterVersionId: pv.version.id });

  const activeGrants = new Set((await listRights(ctx, { activeOnly: true })).map((g) => g.id));
  for (const scene of revision.storyboard) {
    const id = scene.visual.assetId;
    if (!id) continue;
    const asset = await getAsset(ctx, id);
    if (!asset || !asset.publicOk) {
      throw new BlockedError('asset_not_public', `Scene ${scene.id} shows a file that is not approved for public renders.`, { assetId: id });
    }
    if (asset.rightsGrantId ? !activeGrants.has(asset.rightsGrantId) : !OWNED_KINDS.has(asset.kind)) {
      throw new BlockedError('missing_rights', `Scene ${scene.id} uses "${asset.label || asset.kind}" without an active rights grant.`, { assetId: id });
    }
  }
  // Claims, disclosure and price may have changed since the approval.
  const problems = await scriptGateProblems(ctx, revision);
  if (problems.length > 0) throw new BlockedError(problems[0]!.code, problems.map((p) => p.message).join(' '), { problems });
  return { presenterId: pv.presenter.id, presenterVersionId: pv.version.id };
}

/* ───────────── request ───────────── */

/**
 * Reserve the cost and queue a render of an approved revision (REQUIREMENTS B6). A render of
 * the same revision that is already queued or running is returned instead of a second one.
 */
export async function requestRender(ctx: Ctx, scriptRevisionId: string): Promise<RenderRequestResult> {
  requireRole(ctx, 'editor');
  const { revision, creative, campaign } = await loadRevision(ctx, scriptRevisionId);
  const inFlight = await ctx.db((tx) =>
    tx
      .select()
      .from(renders)
      .where(and(eq(renders.workspaceId, ctx.workspaceId), eq(renders.scriptRevisionId, revision.id), inArray(renders.status, LIVE_RENDER)))
      .limit(1),
  );
  // A render whose job already ended (renders from before job-ended clean-up existed) is closed first.
  if (inFlight[0] && (inFlight[0].status === 'preparing' || !(await closeIfJobEnded(ctx, inFlight[0])))) return { render: inFlight[0], blocked: false, hold: null };

  const { presenterId, presenterVersionId } = await assertRenderable(ctx, revision);
  const renderer = await rendererFor(ctx);
  // Presenter shots (presenter-video design §6.3): gates and a clip plan, made outside the transaction.
  let plan: PresenterRenderPlan | null = null;
  let planHold: { code: string; message: string; availableMinor: number } | null = null;
  if (revision.storyboard.some((s) => s.visual.kind === 'presenter_shot')) {
    const pv = await getPresenterVersion(ctx, presenterVersionId);
    if (!pv) throw new NotFoundError('Character revision');
    const product = await getProduct(ctx, campaign.productId);
    try {
      plan = await planPresenterRender(ctx, revision, pv, { productName: product?.name ?? null, canCompose: renderer.id !== 'simulator', checkLines: true });
    } catch (error) {
      // A missing quote is a budget hold (B6): a blocked render, nothing reserved.
      if (!(isAppError(error) && error.code === 'missing_quote')) throw error;
      planHold = { code: 'missing_quote', message: error.message, availableMinor: 0 };
    }
  }
  // With generated clips the real bills exist; composing locally costs the workspace's setting (default 0).
  const clipCost = plan || planHold ? resolvePresenterVideoSettings(ctx.workspace.settings).localRenderCostMinor : ctx.workspace.settings.assumedClipCostMinor;
  const quote = renderer.quote({ clipCount: 1, assumedClipCostMinor: clipCost });

  return ctx.db(async (tx) => {
    // Renders of one revision take turns, so attempt numbers never collide.
    await tx.select({ id: scriptRevisions.id }).from(scriptRevisions).where(eq(scriptRevisions.id, revision.id)).for('update');
    const prior = await tx
      .select({ id: renders.id, status: renders.status })
      .from(renders)
      .where(and(eq(renders.workspaceId, ctx.workspaceId), eq(renders.scriptRevisionId, revision.id)));
    const running = prior.find((r) => LIVE_RENDER.includes(r.status));
    if (running) {
      const [row] = await tx.select().from(renders).where(eq(renders.id, running.id));
      return { render: row!, blocked: false, hold: null };
    }
    const attempt = prior.length + 1;
    const taskKey = `render:${revision.id}:${attempt}`;
    const renderId = newId('render');
    const now = ctx.now();
    const base = {
      id: renderId,
      workspaceId: ctx.workspaceId,
      creativeId: creative.id,
      scriptRevisionId: revision.id,
      provider: renderer.id,
      createdBy: actorLabel(ctx),
      createdAt: now,
    };

    const blockedRender = async (hold: { code: string; message: string; availableMinor: number }): Promise<RenderRequestResult> => {
      const [row] = await tx
        .insert(renders)
        .values({
          ...base,
          status: 'blocked',
          error: hold.message,
          settings: { attempt, taskKey, holdCode: hold.code, quote: quote.basis, estimateMaxMinor: quote.estimateMaxMinor, availableMinor: hold.availableMinor, ...(plan ? { presenterShots: plan.clips.length } : {}) },
        })
        .returning();
      await upsertAttention(ctx, {
        kind: 'held',
        code: 'render_budget_hold',
        title: 'Render on hold: budget',
        body: `${creative.code} revision ${revision.revisionNo} was not rendered. ${hold.message} Nothing was spent.`,
        actionLabel: 'Review budget',
        actionHref: '/app/budget',
        dedupeKey: `render_budget:${creative.id}`,
        subjectType: SUBJECT.render,
        subjectId: renderId,
        campaignId: campaign.id,
        productId: campaign.productId,
      });
      await logActivity(ctx, {
        workflow: 'creative',
        action: 'render.blocked',
        subjectType: SUBJECT.render,
        subjectId: renderId,
        campaignId: campaign.id,
        productId: campaign.productId,
        summary: `Render of ${creative.code} is on hold (${hold.code}): ${hold.message}`,
        detail: { holdCode: hold.code, taskKey, estimateMaxMinor: quote.estimateMaxMinor },
      });
      return { render: row!, blocked: true, hold };
    };
    if (planHold) return blockedRender(planHold);

    // One reservation per new clip (task key `pgen:<id>`), finished clips reused at no cost.
    let clips: { entries: PresenterClipEntry[]; created: PresenterGeneration[]; reused: PresenterGeneration[] } | null = null;
    if (plan) {
      const reservedClips = await reservePresenterClips(ctx, plan, {
        renderId,
        creativeId: creative.id,
        creativeCode: creative.code,
        campaignId: campaign.id,
        productId: campaign.productId,
        scriptRevisionId: revision.id,
      });
      if (reservedClips.hold) return blockedRender(reservedClips.hold);
      clips = reservedClips;
    }
    const releaseClips = async (why: string) => {
      for (const g of clips?.created ?? []) await releaseUnstartedGeneration(ctx, g, why);
    };

    const reserved = await reserveCost(ctx, {
      taskKey,
      purpose: `Render ${creative.code} revision ${revision.revisionNo} (attempt ${attempt})`,
      estimateMaxMinor: quote.estimateMaxMinor,
      quote: { basis: quote.basis, renderer: renderer.id, clipCount: 1, unitMinor: clipCost },
      provider: renderer.id,
      campaignId: campaign.id,
      creativeId: creative.id,
      presenterId,
    });

    if (!reserved.ok) {
      await releaseClips(`Not started: the budget refused the composition of this video (${reserved.hold.code}).`);
      return blockedRender(reserved.hold);
    }

    if (!reserved.created) {
      await releaseClips('Not started: the same render attempt was being started at the same moment.');
      // The same attempt was reserved at the same moment by another request: answer with its render.
      const [twin] = await tx.select().from(renders).where(and(eq(renders.workspaceId, ctx.workspaceId), eq(renders.costReservationId, reserved.reservation.id))).limit(1);
      if (twin) return { render: twin, blocked: false, hold: null };
      throw new ConflictError('This render is being started by someone else. Reload and try again.');
    }

    // Clips still on their way (new ones, or another render's) keep the render `preparing`.
    const waiting = clips ? [...clips.created, ...clips.reused].some((g) => g.status !== 'succeeded') : false;
    await tx.insert(renders).values({
      ...base,
      status: waiting ? 'preparing' : 'queued',
      costReservationId: reserved.reservation.id,
      settings: {
        attempt,
        taskKey,
        quote: quote.basis,
        estimateMaxMinor: quote.estimateMaxMinor,
        ...(clips
          ? {
              presenterClips: clips.entries,
              compositionCostMinor: clipCost,
              containsGeneratedPerson: true,
              campaignId: campaign.id,
              productId: campaign.productId,
            }
          : {}),
      },
    });
    let jobId: string | null = null;
    if (waiting) {
      for (const g of clips!.created) await enqueueGeneration(ctx, g, { renderId, campaignId: campaign.id, productId: campaign.productId });
    } else {
      const { job } = await enqueueJob(ctx, {
        type: 'render.run',
        taskKey: `render:${renderId}`,
        payload: { renderId, creativeId: creative.id, campaignId: campaign.id, productId: campaign.productId },
        subject: { type: SUBJECT.render, id: renderId },
        costReservationId: reserved.reservation.id,
        maxAttempts: 1,
      });
      jobId = job.id;
    }
    const [row] = await tx.update(renders).set({ jobId }).where(eq(renders.id, renderId)).returning();
    await tx
      .update(creatives)
      .set({ currentRenderId: renderId, status: 'rendering', updatedAt: now })
      .where(and(eq(creatives.workspaceId, ctx.workspaceId), eq(creatives.id, creative.id), inArray(creatives.status, ['approved', 'rendered', 'exported', 'published', 'in_review', 'draft', 'rendering'])));
    await resolveAttention(ctx, `render_budget:${creative.id}`);
    const clipCount = clips?.entries.length ?? 0;
    const newClips = clips?.created.length ?? 0;
    const clipsReserved = (clips?.created ?? []).reduce((sum, g) => sum + g.quotedMinor, 0);
    await logActivity(ctx, {
      workflow: 'creative',
      action: waiting ? 'render.preparing' : 'render.queued',
      subjectType: SUBJECT.render,
      subjectId: renderId,
      campaignId: campaign.id,
      productId: campaign.productId,
      summary: clips
        ? `${waiting ? 'Preparing' : 'Queued'} a render of ${creative.code} revision ${revision.revisionNo} with ${clipCount} presenter ${clipCount === 1 ? 'shot' : 'shots'} ` +
          `(${newClips} new, ${clipCount - newClips} reused at no cost); reserved up to ${formatMoney(clipsReserved + quote.estimateMaxMinor, ctx.workspace.settings.currency)}.`
        : `Queued a render of ${creative.code} revision ${revision.revisionNo}; reserved up to ${formatMoney(quote.estimateMaxMinor, ctx.workspace.settings.currency)}.`,
      detail: { taskKey, reservationId: reserved.reservation.id, jobId, ...(clips ? { presenterClips: clips.entries.map((e) => e.generationId) } : {}) },
    });
    return { render: row!, blocked: false, hold: null };
  });
}

export interface PresenterRenderPreview {
  /** Presenter shots in the storyboard. */
  shots: number;
  /** Shots whose clip exists (or is being made for another render): no new cost. */
  reused: number;
  /** Shots that would be paid for, each with its quote. */
  newClips: { sceneId: string; estimateMaxMinor: number; basis: string; source: Quote['source'] }[];
  /** What the new clips would reserve together. */
  newClipsMinor: number;
  /** The service the presenter's look is bound to, e.g. "Higgsfield". */
  providerLabel: string | null;
  simulated: boolean;
  /** Why a render would be refused or held now, in plain words; null when it can go ahead. */
  problem: string | null;
}

/**
 * What a render of this revision would pay for its presenter shots, for the confirmation before
 * it is requested: finished clips with the same clip key are reused at no cost, the others are
 * quoted the way the request will quote them. Nothing is reserved. Null without presenter shots.
 * Reads the look's keyframes: call it outside any transaction.
 */
export async function previewPresenterRender(ctx: Ctx, revisionId: string): Promise<PresenterRenderPreview | null> {
  requireRole(ctx, 'viewer');
  const { revision, creative, campaign } = await loadRevision(ctx, revisionId);
  const shots = revision.storyboard.filter((s) => s.visual.kind === 'presenter_shot').length;
  if (shots === 0) return null;
  const empty: PresenterRenderPreview = { shots, reused: 0, newClips: [], newClipsMinor: 0, providerLabel: null, simulated: false, problem: null };
  const pvId = creative.presenterVersionId ?? campaign.presenterVersionId;
  const pv = pvId ? await getPresenterVersion(ctx, pvId) : null;
  if (!pv) return { ...empty, problem: 'This campaign has no presenter. Choose an approved character revision first.' };
  const renderer = await rendererFor(ctx);
  const product = await getProduct(ctx, campaign.productId);
  let plan: PresenterRenderPlan | null;
  try {
    plan = await planPresenterRender(ctx, revision, pv, { productName: product?.name ?? null, canCompose: renderer.id !== 'simulator' });
  } catch (error) {
    if (!isAppError(error)) throw error;
    return { ...empty, problem: error.message };
  }
  if (!plan) return null;
  const out: PresenterRenderPreview = { ...empty, providerLabel: PRESENTER_VIDEO_LABELS[plan.look.provider], simulated: plan.provider.simulated };
  for (const clip of plan.clips) {
    if ((await findSucceeded(ctx, clip.clipKey)) || (await findInFlight(ctx, clip.clipKey))) {
      out.reused++;
      continue;
    }
    out.newClips.push({ sceneId: clip.sceneId, estimateMaxMinor: clip.quote.estimateMaxMinor, basis: clip.quote.basis, source: clip.quote.source });
    out.newClipsMinor += clip.quote.estimateMaxMinor;
  }
  return out;
}

/* ───────────── the job ───────────── */

async function finish(ctx: Ctx, render: Render, patch: Partial<typeof renders.$inferInsert>, activity: { action: string; summary: string; detail?: Record<string, unknown> }): Promise<void> {
  await ctx.db(async (tx) => {
    await tx.update(renders).set(patch).where(and(eq(renders.workspaceId, ctx.workspaceId), eq(renders.id, render.id)));
    const [c] = await tx
      .select({ campaignId: creatives.campaignId, code: creatives.code })
      .from(creatives)
      .where(and(eq(creatives.workspaceId, ctx.workspaceId), eq(creatives.id, render.creativeId)))
      .limit(1);
    await logActivity(ctx, {
      workflow: 'creative',
      action: activity.action,
      subjectType: SUBJECT.render,
      subjectId: render.id,
      campaignId: c?.campaignId ?? null,
      summary: activity.summary,
      detail: activity.detail,
    });
  });
}

async function releaseIfActive(ctx: Ctx, render: Render, reason: string): Promise<void> {
  if (!render.costReservationId) return;
  try {
    await releaseReservation(ctx, render.costReservationId, reason);
  } catch (error) {
    if (!(error instanceof ConflictError)) throw error;
  }
}

/** Failures that happen before the renderer does any work, so nothing is owed. */
const FREE_FAILURES = new Set(['invalid', 'asset_not_public', 'missing_rights', 'not_found', 'ffmpeg_unavailable', 'unreadable', 'too_large']);

function costOfFailure(error: unknown): number | null {
  const value = (error as { actualCostMinor?: unknown } | null)?.actualCostMinor;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Job `render.run`. Renders off the transaction and settles the cost whatever the outcome. */
export async function runRenderJob(ctx: Ctx, payload: Record<string, unknown>, run: Pick<JobRun, 'signal' | 'isCancelRequested' | 'heartbeat'> & { jobId: string }): Promise<JobOutcome> {
  const renderId = typeof payload.renderId === 'string' ? payload.renderId : '';
  const [render] = await ctx.db((tx) => tx.select().from(renders).where(and(eq(renders.workspaceId, ctx.workspaceId), eq(renders.id, renderId))).limit(1));
  if (!render) return { status: 'failed', error: 'The render record is missing.' };
  if (render.status !== 'queued' && render.status !== 'rendering') return { status: 'succeeded', result: { renderId, status: render.status } };

  /**
   * Cancelled. Before the renderer started nothing is owed and the reservation is released.
   * Once it has worked, the cost it reports is settled and kept (an interrupted render bills
   * what it used); with no reported cost there is nothing to settle.
   */
  const clipsCost = render.actualCostMinor ?? 0;
  const cancelled = async (spent: number | null = null): Promise<JobOutcome> => {
    if (spent !== null && render.costReservationId) {
      await settleCost(ctx, render.costReservationId, { actualMinor: spent, memo: `Cancelled render ${render.id}` });
      await finish(ctx, render, { status: 'cancelled', completedAt: ctx.now(), actualCostMinor: clipsCost + spent }, {
        action: 'render.cancelled',
        summary: `The render was cancelled while running. What it had cost (${formatMoney(spent, ctx.workspace.settings.currency)}) is kept.`,
        detail: { actualCostMinor: spent },
      });
    } else {
      await releaseIfActive(ctx, render, 'The render was cancelled before it cost anything.');
      await finish(ctx, render, { status: 'cancelled', completedAt: ctx.now(), actualCostMinor: render.actualCostMinor }, {
        action: 'render.cancelled',
        summary: clipsCost > 0 ? 'The render was cancelled before it was composed; its reservation was released. Its presenter clips are kept for the next attempt.' : 'The render was cancelled. Nothing was spent; its reservation was released.',
      });
    }
    return { status: 'failed', error: 'Cancelled.' };
  };
  if (run.isCancelRequested()) return cancelled();

  const revision = await getScriptRevision(ctx, render.scriptRevisionId);
  if (!revision) return { status: 'failed', error: 'The script revision is missing.' };
  // The approval, a hold or a revoked right may have changed while the job waited.
  try {
    await assertRenderable(ctx, revision);
  } catch (error) {
    if (!isAppError(error)) throw error;
    await releaseIfActive(ctx, render, `Not rendered: ${error.message}`);
    await finish(ctx, render, { status: 'blocked', error: error.message, settings: { ...render.settings, holdCode: error.code } }, {
      action: 'render.blocked',
      summary: `The render did not start: ${error.message}`,
      detail: { code: error.code },
    });
    return { status: 'held', reason: error.message };
  }

  await ctx.db((tx) => tx.update(renders).set({ status: 'rendering' }).where(eq(renders.id, render.id)));
  const renderer = await rendererFor(ctx);
  const composition = render.settings.compositionCostMinor;
  // With generated presenter clips, composing is the workspace's local render cost (their bills are settled already).
  const clipCost = typeof composition === 'number' && Number.isSafeInteger(composition) && composition >= 0 ? composition : ctx.workspace.settings.assumedClipCostMinor;
  const started = performance.now();
  let output: Awaited<ReturnType<VideoRenderer['render']>>;
  let spec: Awaited<ReturnType<typeof specForRevision>>;
  try {
    spec = await specForRevision(ctx, revision, { render });
    output = await renderer.render(spec.spec, { signal: run.signal, assumedClipCostMinor: clipCost });
  } catch (error) {
    const job = await getJob(ctx, run.jobId);
    if (job?.cancelRequested) return cancelled(costOfFailure(error));
    const renderMs = Math.round(performance.now() - started);
    // A spec the renderer refused before doing any work cost nothing.
    const free = isAppError(error) && FREE_FAILURES.has(error.code);
    const billed = free ? null : (costOfFailure(error) ?? clipCost);
    if (billed === null) await releaseIfActive(ctx, render, `The render could not start: ${errorMessage(error)}`);
    else if (render.costReservationId) await settleCost(ctx, render.costReservationId, { actualMinor: billed, memo: `Failed render ${render.id}` });
    await finish(ctx, render, { status: 'failed', error: errorMessage(error).slice(0, 500), actualCostMinor: clipsCost + (billed ?? 0), renderMs, completedAt: ctx.now() }, {
      action: 'render.failed',
      summary: `The render failed: ${errorMessage(error)}${billed ? ` Its cost (${formatMoney(billed, ctx.workspace.settings.currency)}) is kept.` : ''}`,
      detail: { actualCostMinor: billed ?? 0 },
    });
    return { status: 'failed', error: errorMessage(error) };
  }
  const renderMs = Math.round(performance.now() - started);

  const { creative, campaign } = spec;
  const label = `${campaign.code} ${creative.code} r${revision.revisionNo}`;
  // A video containing a simulated presenter clip is simulated as a whole: it is never published.
  const simulated = output.simulated || spec.presenterSimulated;
  const presenter = await presenterCostLines(ctx, render);
  const common = { productId: campaign.productId, meta: { renderId: render.id, creativeId: creative.id, scriptRevisionId: revision.id } };
  const video = await createAsset(ctx, {
    kind: 'render',
    label: `${label}.mp4`,
    bytes: output.mp4,
    mime: 'video/mp4',
    width: output.width,
    height: output.height,
    durationMs: output.durationMs,
    ...common,
    meta: { ...common.meta, simulated, inputHash: output.inputHash, ...(presenter ? { containsGeneratedPerson: true } : {}) },
  });
  const thumbnail = await createAsset(ctx, { kind: 'thumbnail', label: `${label} thumbnail.png`, bytes: output.thumbnailPng, mime: 'image/png', ...common });
  const srt = await createAsset(ctx, { kind: 'captions', label: `${label}.srt`, bytes: Buffer.from(output.captionsSrt, 'utf8'), mime: 'application/x-subrip', ...common });
  const vtt = await createAsset(ctx, { kind: 'captions', label: `${label}.vtt`, bytes: Buffer.from(output.captionsVtt, 'utf8'), mime: 'text/vtt', ...common });

  await ctx.db(async (tx) => {
    await tx
      .update(renders)
      .set({
        status: 'succeeded',
        providerVersion: output.ffmpegVersion,
        videoAssetId: video.id,
        thumbnailAssetId: thumbnail.id,
        captionsSrtAssetId: srt.id,
        captionsVttAssetId: vtt.id,
        renderHash: output.outputSha256,
        durationMs: output.durationMs,
        width: output.width,
        height: output.height,
        actualCostMinor: clipsCost + output.actualCostMinor,
        renderMs,
        error: null,
        completedAt: ctx.now(),
        settings: {
          ...render.settings,
          inputHash: output.inputHash,
          // The renderer's notes (drawing, length) and the sound's (words cut at a scene's end) apart.
          warnings: output.warnings,
          ...(spec.spec.audio ? { soundtrack: true, soundWarnings: spec.warnings } : spec.warnings.length ? { soundWarnings: spec.warnings } : {}),
          simulated,
          // What made it simulated: the renderer itself (a placeholder clip without FFmpeg), or presenter clips.
          rendererSimulated: output.simulated,
          costBasis: presenter ? (presenter.allBilled && output.actualCostMinor === 0 ? 'billed' : 'modeled') : output.costBasis,
          fps: output.fps,
          ...(presenter
            ? {
                presenterClips: presenter.entries,
                presenterSimulated: spec.presenterSimulated,
                costBreakdown: [...presenter.lines, { label: 'Composition (local FFmpeg)', actualMinor: output.actualCostMinor, basis: output.costBasis }],
              }
            : {}),
        },
      })
      .where(eq(renders.id, render.id));
    if (render.costReservationId) await settleCost(ctx, render.costReservationId, { actualMinor: output.actualCostMinor, memo: `Render ${label}` });
    await tx
      .update(creatives)
      .set({ status: 'rendered', currentRenderId: render.id, updatedAt: ctx.now() })
      .where(and(eq(creatives.workspaceId, ctx.workspaceId), eq(creatives.id, creative.id), inArray(creatives.status, ['rendering', 'approved', 'rendered', 'exported'])));
    await logActivity(ctx, {
      workflow: 'creative',
      action: 'render.succeeded',
      subjectType: SUBJECT.render,
      subjectId: render.id,
      campaignId: campaign.id,
      productId: campaign.productId,
      summary:
        `Rendered ${label} (${(output.durationMs / 1000).toFixed(1)} s, ${output.width}×${output.height})` +
        `${output.simulated ? ' as a simulated placeholder clip' : spec.presenterSimulated ? ' with simulated presenter clips' : ''}; cost ${formatMoney(clipsCost + output.actualCostMinor, ctx.workspace.settings.currency)} (${output.costBasis}${presenter ? ' composition, clips settled on their own' : ''}).`,
      detail: { renderHash: output.outputSha256, inputHash: output.inputHash, simulated },
    });
    await enqueueJob(ctx, {
      type: 'quality.check',
      taskKey: `quality:${render.id}`,
      payload: { renderId: render.id, creativeId: creative.id, campaignId: campaign.id },
      subject: { type: SUBJECT.render, id: render.id },
    });
  });
  return { status: 'succeeded', result: { renderId: render.id, renderHash: output.outputSha256 } };
}

/**
 * The `render.run` job ended without the handler closing the render: cancelled before it
 * started (a pause, or `cancelJob`), its worker died mid-render (lease reclaimed), or the handler
 * threw until its attempt ran out. Close the render so the creative can be rendered again, and
 * free the money: nothing is owed before the renderer started; once the render was running its
 * actual cost is unknown, so the assumed clip cost is kept, as for any failed render (B6, R2).
 * Idempotent: a render the handler already closed is left alone.
 */
export async function closeRenderOfEndedJob(ctx: Ctx, job: Pick<Job, 'id' | 'status' | 'payload' | 'error'>): Promise<void> {
  const renderId = typeof job.payload.renderId === 'string' ? job.payload.renderId : '';
  const render = await getRender(ctx, renderId);
  if (!render || render.jobId !== job.id || (render.status !== 'queued' && render.status !== 'rendering')) return;
  const reason = job.error ?? (job.status === 'cancelled' ? 'Cancelled.' : 'The job stopped.');
  if (render.status === 'queued') {
    await releaseIfActive(ctx, render, `The render did not start: ${reason}`);
    // Presenter clips already paid for stay on the render (they are reused by the next attempt).
    await finish(ctx, render, { status: job.status === 'cancelled' ? 'cancelled' : 'failed', error: reason.slice(0, 500), completedAt: ctx.now(), actualCostMinor: render.actualCostMinor }, {
      action: job.status === 'cancelled' ? 'render.cancelled' : 'render.failed',
      summary: `The render did not start (${reason.replace(/\.$/, '')}). Nothing was spent; its reservation was released. Request it again when ready.`,
    });
    return;
  }
  const composition = render.settings.compositionCostMinor;
  const kept = typeof composition === 'number' && Number.isSafeInteger(composition) && composition >= 0 ? composition : ctx.workspace.settings.assumedClipCostMinor;
  if (render.costReservationId) {
    try {
      await settleCost(ctx, render.costReservationId, { actualMinor: kept, memo: `Render ${render.id} stopped without a result` });
    } catch (error) {
      if (!(error instanceof ConflictError)) throw error;
    }
  }
  await finish(ctx, render, { status: 'failed', error: `The render stopped without a result: ${reason}`.slice(0, 500), actualCostMinor: (render.actualCostMinor ?? 0) + kept, completedAt: ctx.now() }, {
    action: 'render.failed',
    summary: `The render stopped without a result (${reason.replace(/\.$/, '')}). Its actual cost is unknown, so the assumed clip cost (${formatMoney(kept, ctx.workspace.settings.currency)}) is kept. Request it again when ready.`,
    detail: { actualCostMinor: kept, jobId: job.id },
  });
}

async function closeIfJobEnded(ctx: Ctx, render: Render): Promise<boolean> {
  const job = render.jobId ? await getJob(ctx, render.jobId) : null;
  if (!job || (job.status !== 'failed' && job.status !== 'cancelled')) return false;
  await closeRenderOfEndedJob(ctx, job);
  return true;
}

/* ───────────── cancel, approve, reject ───────────── */

/** Cancel a queued or running render. A queued one releases its reservation at once. */
export async function cancelRender(ctx: Ctx, renderId: string): Promise<Render> {
  requireRole(ctx, 'editor');
  const render = await getRender(ctx, renderId);
  if (!render) throw new NotFoundError('Render');
  if (render.status === 'preparing') return cancelPreparingRender(ctx, render);
  if (render.status !== 'queued' && render.status !== 'rendering') return render;
  if (render.jobId) {
    const { job, outcome } = await cancelJob(ctx, render.jobId, 'Render cancelled by a person.');
    if (outcome === 'already_finished' && (job.status === 'failed' || job.status === 'cancelled')) await closeRenderOfEndedJob(ctx, job);
    if (outcome !== 'cancelled') return (await getRender(ctx, renderId))!;
  }
  await releaseIfActive(ctx, render, 'The render was cancelled before it started.');
  await finish(ctx, render, { status: 'cancelled', completedAt: ctx.now() }, { action: 'render.cancelled', summary: 'Cancelled a queued render; its reservation was released.' });
  return (await getRender(ctx, renderId))!;
}

/**
 * Cancel a render whose presenter clips are still being made. Its composition reservation is
 * released. Clips already sent keep going and are kept by their clip key for the next attempt
 * (they are paid); clips not sent yet, which no other render waits for, are cancelled with
 * their reservations.
 */
async function cancelPreparingRender(ctx: Ctx, render: Render): Promise<Render> {
  const closed = await ctx.db(async (tx) => {
    const [row] = await tx
      .update(renders)
      .set({ status: 'cancelled', completedAt: ctx.now(), error: 'Cancelled by a person while its presenter clips were being made.' })
      .where(and(eq(renders.workspaceId, ctx.workspaceId), eq(renders.id, render.id), eq(renders.status, 'preparing')))
      .returning();
    if (!row) return null;
    await logActivity(ctx, {
      workflow: 'creative',
      action: 'render.cancelled',
      subjectType: SUBJECT.render,
      subjectId: render.id,
      campaignId: typeof render.settings.campaignId === 'string' ? render.settings.campaignId : null,
      productId: typeof render.settings.productId === 'string' ? render.settings.productId : null,
      summary: 'Cancelled a render while its presenter clips were being made; its composition reservation was released. Clips already sent are kept for the next attempt.',
    });
    return row;
  });
  if (!closed) return (await getRender(ctx, render.id))!;
  await releaseIfActive(ctx, render, 'The render was cancelled before it was composed.');
  // Clips not sent yet that no other render waits for are cancelled; their job's ended-hook releases them.
  const entries = presenterClipsOf(render);
  const generations = await listPresenterGenerations(ctx, { ids: entries.map((e) => e.generationId), status: ['reserved'] });
  for (const g of generations) {
    if (g.renderId !== render.id || !g.jobId) continue;
    const others = await ctx.db((tx) =>
      tx
        .select({ id: renders.id })
        .from(renders)
        .where(and(eq(renders.workspaceId, ctx.workspaceId), eq(renders.status, 'preparing'), sql`${renders.settings} @> ${JSON.stringify({ presenterClips: [{ generationId: g.id }] })}::jsonb`))
        .limit(1),
    );
    if (others.length === 0) await cancelJob(ctx, g.jobId, 'Render cancelled by a person.');
  }
  return (await getRender(ctx, render.id))!;
}

/** Each generated clip of a render with its settled cost (presenter-video design §12). Null without clips. */
async function presenterCostLines(ctx: Ctx, render: Render): Promise<{ entries: PresenterClipEntry[]; lines: { label: string; actualMinor: number; basis: string }[]; allBilled: boolean } | null> {
  const entries = presenterClipsOf(render);
  if (entries.length === 0) return null;
  const generations = new Map((await listPresenterGenerations(ctx, { ids: entries.map((e) => e.generationId), limit: 50 })).map((g) => [g.id, g]));
  let allBilled = true;
  const filled = entries.map((entry) => {
    const g = generations.get(entry.generationId);
    if (entry.costBasis === 'reused' || !g) return entry;
    if (g.costBasis !== 'billed') allBilled = false;
    const costBasis: PresenterClipEntry['costBasis'] = g.costBasis ?? 'pending';
    return { ...entry, costBasis, actualMinor: g.actualMinor };
  });
  const lines = filled.map((e) => ({
    label: `Presenter clip, scene ${e.sceneId}${e.costBasis === 'reused' ? ' (reused)' : ''}`,
    actualMinor: e.actualMinor ?? 0,
    basis: e.costBasis,
  }));
  return { entries: filled, lines, allBilled };
}

/**
 * The owner approves a finished render after every quality item passed (REQUIREMENTS C4). The
 * approval binds to the render hash; the MP4 and thumbnail become approved for public use.
 */
export async function approveRender(ctx: Ctx, renderId: string, note?: string): Promise<Render> {
  requireRole(ctx, 'owner');
  const render = await getRender(ctx, renderId);
  if (!render) throw new NotFoundError('Render');
  if (render.status !== 'succeeded' || !render.renderHash || !render.videoAssetId) {
    throw new BlockedError('not_approved', render.status === 'rejected' ? 'This render was rejected. Request a new render.' : 'Only a finished render can be approved.');
  }
  const review = await getQualityReview(ctx, { renderId });
  if (!review || review.status !== 'passed') {
    throw new BlockedError('not_approved', review?.blockingIssue ?? 'Every quality check must pass before the render is approved.', { reviewId: review?.id ?? null });
  }
  const revision = await getScriptRevision(ctx, render.scriptRevisionId);
  if (!revision || !(await getValidApproval(ctx, SUBJECT.scriptRevision, revision.id, revision.contentHash))) {
    throw new BlockedError('not_approved', 'The script this render was made from is no longer approved. Approve a current script and render it again.');
  }
  await assertNotHeld(ctx, SUBJECT.scriptRevision, revision.id);
  const { campaign } = await loadRevision(ctx, revision.id);
  await ctx.db(async () => {
    const approval = await requestApproval(ctx, {
      subjectType: SUBJECT.render,
      subjectId: render.id,
      contentHash: render.renderHash!,
      binding: { renderHash: render.renderHash, scriptRevisionId: revision.id, scriptHash: revision.contentHash, disclosure: revision.disclosureText },
      costMinor: render.actualCostMinor,
      workflow: 'quality',
    });
    await decideApproval(ctx, approval.id, 'approved', note, { workflow: 'quality' });
    await setAssetPublic(ctx, render.videoAssetId!, true);
    if (render.thumbnailAssetId) await setAssetPublic(ctx, render.thumbnailAssetId, true);
    await logActivity(ctx, {
      workflow: 'quality',
      action: 'render.approved',
      subjectType: SUBJECT.render,
      subjectId: render.id,
      campaignId: campaign.id,
      productId: campaign.productId,
      summary: 'Approved the render after its quality review. The video may now be exported or published.',
      detail: { approvalId: approval.id, renderHash: render.renderHash },
    });
  });
  return (await getRender(ctx, renderId))!;
}

/** The owner rejects a render: it stays private and can never be exported or published. */
export async function rejectRender(ctx: Ctx, renderId: string, note?: string): Promise<Render> {
  requireRole(ctx, 'owner');
  const render = await getRender(ctx, renderId);
  if (!render) throw new NotFoundError('Render');
  if (render.status === 'rejected') return render;
  if (render.status !== 'succeeded') throw new ValidationError('Only a finished render can be rejected. Cancel a render that is still running.');
  await ctx.db(async (tx) => {
    await tx.update(renders).set({ status: 'rejected', error: note ?? 'Rejected by the owner.' }).where(eq(renders.id, render.id));
    await expireApprovals(ctx, SUBJECT.render, render.id, 'Rejected by the owner.', { workflow: 'quality' });
    if (render.videoAssetId) await setAssetPublic(ctx, render.videoAssetId, false);
    if (render.thumbnailAssetId) await setAssetPublic(ctx, render.thumbnailAssetId, false);
    await logActivity(ctx, {
      workflow: 'quality',
      action: 'render.rejected',
      subjectType: SUBJECT.render,
      subjectId: render.id,
      summary: `Rejected the render${note ? `: ${note}` : '.'}`,
    });
  });
  return (await getRender(ctx, renderId))!;
}

/* ───────────── reads ───────────── */

/**
 * Which of these cost reservations paid for a finished video (a render that succeeded, or that
 * the owner then rejected): the Budget page counts finished clips by them (B2/B3). A realistic
 * presenter's steps (faces, keyframes, spoken lines, clips) are reservations of their own and are
 * never counted as clips here; the page shows them apart, by how each cost is known.
 */
export async function finishedRenderReservations(ctx: Ctx, reservationIds: readonly string[]): Promise<Set<string>> {
  requireRole(ctx, 'viewer');
  const ids = [...new Set(reservationIds)].slice(0, 2_000);
  if (ids.length === 0) return new Set();
  const rows = await ctx.db((tx) =>
    tx
      .select({ reservationId: renders.costReservationId })
      .from(renders)
      .where(and(eq(renders.workspaceId, ctx.workspaceId), inArray(renders.costReservationId, ids), inArray(renders.status, ['succeeded', 'rejected']))),
  );
  return new Set(rows.map((r) => r.reservationId).filter((id): id is string => Boolean(id)));
}

export async function getRender(ctx: Ctx, renderId: string): Promise<Render | null> {
  requireRole(ctx, 'viewer');
  const [row] = await ctx.db((tx) => tx.select().from(renders).where(and(eq(renders.workspaceId, ctx.workspaceId), eq(renders.id, renderId))).limit(1));
  return row ?? null;
}

export async function listRenders(ctx: Ctx, filters: { creativeId?: string; scriptRevisionId?: string } = {}): Promise<Render[]> {
  requireRole(ctx, 'viewer');
  return ctx.db((tx) =>
    tx
      .select()
      .from(renders)
      .where(
        and(
          eq(renders.workspaceId, ctx.workspaceId),
          ...(filters.creativeId ? [eq(renders.creativeId, filters.creativeId)] : []),
          ...(filters.scriptRevisionId ? [eq(renders.scriptRevisionId, filters.scriptRevisionId)] : []),
        ),
      )
      .orderBy(desc(renders.createdAt), desc(renders.id)),
  );
}

export interface ApprovedRender {
  render: Render;
  videoAssetId: string;
  thumbnailAssetId: string | null;
  /** SRT captions. */
  captionsAssetId: string | null;
  captionsVttAssetId: string | null;
  renderHash: string;
}

/**
 * Why an approved render may no longer be used, or null when it still may: the script it was
 * made from must still be approved for its exact content, nothing it relies on may be held
 * (the script revision, the creative, the campaign) and the script's gates must still pass
 * (claims usable, assets public, disclosure, no price while price copy is suppressed). A price
 * correction or a withdrawn claim therefore withdraws the video, not only the script.
 */
async function staleReason(ctx: Ctx, render: Render): Promise<string | null> {
  const revision = await getScriptRevision(ctx, render.scriptRevisionId);
  if (!revision) return 'The script it was made from no longer exists.';
  if (revision.status !== 'approved' || !(await getValidApproval(ctx, SUBJECT.scriptRevision, revision.id, revision.contentHash))) {
    return `The script it was made from (revision ${revision.revisionNo}) is no longer approved.`;
  }
  const [row] = await ctx.db((tx) =>
    tx
      .select({ creativeId: creatives.id, campaignId: campaigns.id })
      .from(creatives)
      .innerJoin(campaigns, eq(campaigns.id, creatives.campaignId))
      .where(and(eq(creatives.workspaceId, ctx.workspaceId), eq(creatives.id, render.creativeId)))
      .limit(1),
  );
  if (!row) return 'Its creative no longer exists.';
  for (const [type, id] of [
    [SUBJECT.scriptRevision, revision.id],
    [SUBJECT.creative, row.creativeId],
    [SUBJECT.campaign, row.campaignId],
  ] as const) {
    const held = await activeHolds(ctx, type, id);
    if (held.length > 0) return `On hold: ${held[0]!.reason}`;
  }
  const problems = await scriptGateProblems(ctx, revision);
  if (problems.length > 0) return problems.map((p) => p.message).join(' ');
  return null;
}

/**
 * Take a render out of use: its approval expires and the MP4 and thumbnail are no longer
 * public. The render itself stays (with its cost); a new approved script needs a new render.
 */
async function withdrawRender(ctx: Ctx, render: Render, reason: string): Promise<void> {
  await ctx.db(async (tx) => {
    const [c] = await tx
      .select({ campaignId: creatives.campaignId, code: creatives.code })
      .from(creatives)
      .where(and(eq(creatives.workspaceId, ctx.workspaceId), eq(creatives.id, render.creativeId)))
      .limit(1);
    const expired = await expireApprovals(ctx, SUBJECT.render, render.id, reason, { workflow: 'quality' });
    if (render.videoAssetId) await setAssetPublic(ctx, render.videoAssetId, false);
    if (render.thumbnailAssetId) await setAssetPublic(ctx, render.thumbnailAssetId, false);
    if (expired.length > 0) {
      await logActivity(ctx, {
        workflow: 'quality',
        action: 'render.withdrawn',
        subjectType: SUBJECT.render,
        subjectId: render.id,
        campaignId: c?.campaignId ?? null,
        summary: `Withdrew the approved render of ${c?.code ?? 'a creative'}: ${reason}`,
        detail: { reason },
      });
    }
  });
}

async function approvedRenders(ctx: Ctx, creativeId?: string): Promise<Render[]> {
  const list = await ctx.db((tx) =>
    tx
      .select()
      .from(renders)
      .where(and(eq(renders.workspaceId, ctx.workspaceId), eq(renders.status, 'succeeded'), ...(creativeId ? [eq(renders.creativeId, creativeId)] : [])))
      .orderBy(desc(renders.completedAt), desc(renders.createdAt)),
  );
  const out: Render[] = [];
  for (const r of list) {
    if (r.renderHash && r.videoAssetId && (await getValidApproval(ctx, SUBJECT.render, r.id, r.renderHash))) out.push(r);
  }
  return out;
}

/**
 * Withdraw every approved render that may no longer be used (see `staleReason`). Runs after an
 * offer change and whenever `latestApprovedRender` meets a stale render. Returns the render ids.
 */
export async function withdrawStaleRenders(ctx: Ctx, opts: { creativeId?: string } = {}): Promise<string[]> {
  const withdrawn: string[] = [];
  for (const r of await approvedRenders(ctx, opts.creativeId)) {
    const reason = await staleReason(ctx, r);
    if (reason) {
      await withdrawRender(ctx, r, reason);
      withdrawn.push(r.id);
    }
  }
  return withdrawn;
}

/**
 * The newest render of a creative whose approval still applies to its exact bytes and whose
 * script is still approved and not held, or null. Distribution publishes only this. A stale
 * render met on the way is withdrawn when the caller may write (editor, owner, system).
 */
export async function latestApprovedRender(ctx: Ctx, creativeId: string): Promise<ApprovedRender | null> {
  for (const r of await approvedRenders(ctx, creativeId)) {
    const reason = await staleReason(ctx, r);
    if (reason) {
      if (hasRole(ctx, 'editor')) await withdrawRender(ctx, r, reason);
      continue;
    }
    return {
      render: r,
      videoAssetId: r.videoAssetId!,
      thumbnailAssetId: r.thumbnailAssetId,
      captionsAssetId: r.captionsSrtAssetId,
      captionsVttAssetId: r.captionsVttAssetId,
      renderHash: r.renderHash!,
    };
  }
  return null;
}
