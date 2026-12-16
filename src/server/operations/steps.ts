/**
 * The specialist steps of a campaign preview (REQUIREMENTS W1). Each step calls the owning
 * domain through its public API, queues that domain's jobs where the work is slow, and reports
 * what it found. Held steps say why: a price mismatch, missing rights, no budget.
 *
 * Preview only (S4): no step publishes, changes a price or starts a render.
 */
import { formatMoney } from '@/lib/money';
import { errorMessage, isAppError } from '@/lib/errors';
import { getBudgetSummary, getJob, getJobByTaskKey, listJobs, type Ctx, type Job } from '@/server/core';
import { orderFeedHealth } from '@/server/commerce';
import {
  ANGLE_LABEL,
  characterRevisionLabel,
  createCampaign,
  createPresenter,
  getCampaign,
  getPresenterVersion,
  listCreatives,
  presenterRights,
  proposePresenters,
  requestDraft,
  scriptGateProblems,
} from '@/server/creative';
import {
  getCurrentOfferVersion,
  getOfferVersion,
  getProduct,
  hasActiveGrant,
  listClaims,
  listSources,
  openConflicts,
  priceLabel,
  requestOfferExtraction,
  type OfferVersion,
  type Product,
} from '@/server/evidence';
import { describePaymentsConnection } from '@/server/providers/payments';
import { describePublishingConnection } from '@/server/providers/publishing';
import { buildPlan, budgetReasons, type PlanFacts } from './plan';
import { loadRun, saveRun } from './runs';
import type { PreviewPlan, PreviewReason, PreviewRunRow, PreviewStepRecord } from './types';

/** How long a tick waits for a job that is running before it looks again (real worker only). */
export const RUNNING_RECHECK_MS = 2_000;

export type StepOutcome =
  | { kind: 'wait'; runAt: Date; record: PreviewStepRecord }
  | { kind: 'done'; record: PreviewStepRecord }
  | { kind: 'stop'; record: PreviewStepRecord; runStatus: 'held' | 'failed' | 'cancelled'; reason: string };

export interface StepContext {
  ctx: Ctx;
  run: PreviewRunRow;
  record: PreviewStepRecord;
  jobId: string;
  signal?: AbortSignal;
}

/* ───────────── helpers ───────────── */

function finish(record: PreviewStepRecord, ctx: Ctx, patch: Partial<PreviewStepRecord>): PreviewStepRecord {
  const next = { ...record, ...patch, finishedAt: ctx.now().toISOString() };
  // A step with reasons is held: the preview is complete, the next real-world action is not.
  if (next.state === 'done' && next.reasons.length > 0) next.state = 'held';
  return next;
}

function stop(
  sc: StepContext,
  runStatus: 'held' | 'failed' | 'cancelled',
  reason: PreviewReason,
  output: Record<string, unknown> = {},
): StepOutcome {
  const record = finish(sc.record, sc.ctx, {
    state: runStatus === 'failed' ? 'failed' : 'held',
    summary: reason.message,
    reasons: [{ ...reason, blocking: true }],
    output: { ...sc.record.output, ...output },
  });
  return { kind: 'stop', record, runStatus, reason: reason.message };
}

interface JobsState {
  pending: Job[];
  failed: Job[];
  held: Job[];
  cancelled: Job[];
}

async function jobsState(ctx: Ctx, ids: string[]): Promise<JobsState> {
  const state: JobsState = { pending: [], failed: [], held: [], cancelled: [] };
  for (const id of ids) {
    const job = await getJob(ctx, id);
    if (!job) continue;
    if (job.status === 'queued' || job.status === 'running') state.pending.push(job);
    else if (job.status === 'failed') state.failed.push(job);
    else if (job.status === 'held') state.held.push(job);
    else if (job.status === 'cancelled') state.cancelled.push(job);
  }
  return state;
}

/** When to look again: right after a due job (it runs first), at a delayed job's time, or soon for a running one. */
function recheckAt(ctx: Ctx, pending: Job[]): Date {
  const now = ctx.now().getTime();
  if (pending.length === 0) return new Date(now);
  if (pending.some((j) => j.status === 'running')) return new Date(now + RUNNING_RECHECK_MS);
  const earliest = Math.min(...pending.map((j) => j.runAt.getTime()));
  return new Date(Math.max(now, earliest));
}

function wait(sc: StepContext, pending: Job[], patch: Partial<PreviewStepRecord> = {}): StepOutcome {
  const record: PreviewStepRecord = {
    ...sc.record,
    ...patch,
    state: 'running',
    startedAt: sc.record.startedAt ?? sc.ctx.now().toISOString(),
    jobIds: [...new Set([...(sc.record.jobIds ?? []), ...(patch.jobIds ?? []), ...pending.map((j) => j.id)])],
  };
  return { kind: 'wait', runAt: recheckAt(sc.ctx, pending), record };
}

/** A failed, held or cancelled job of a step stops the run with the job's own reason. */
function stopForJobs(sc: StepContext, state: JobsState, what: string): StepOutcome | null {
  if (state.cancelled.length > 0) {
    return stop(sc, 'cancelled', { code: 'paused', message: `${what} was cancelled, most likely because marketing work was paused. Resume the preview when work may continue.`, blocking: true });
  }
  if (state.held.length > 0) {
    const job = state.held[0]!;
    return stop(sc, 'held', { code: 'job_held', message: `${what} is on hold: ${job.holdReason ?? 'it waits for a person.'}`, blocking: true });
  }
  if (state.failed.length > 0) {
    const job = state.failed[0]!;
    return stop(sc, 'failed', { code: 'job_failed', message: `${what} failed: ${job.error ?? 'no reason was given.'}`, blocking: true });
  }
  return null;
}

/** The offer the run builds on: the chosen version, or the product's current one if it was replaced. */
async function offerOf(ctx: Ctx, run: PreviewRunRow): Promise<OfferVersion | null> {
  const chosen = run.offerVersionId ? await getOfferVersion(ctx, run.offerVersionId) : null;
  if (chosen && chosen.productId === run.productId && chosen.status !== 'superseded') return chosen;
  return getCurrentOfferVersion(ctx, run.productId);
}

/** Conflict values are stored as "1200 USD"; show them as "$12". */
function conflictLabel(value: string | undefined, fallback: string): string {
  const m = /^(\d{1,10}) ([A-Z]{3})$/.exec(value?.trim() ?? '');
  return m ? priceLabel(Number(m[1]), m[2]!) : (value ?? fallback);
}

async function priceReasons(ctx: Ctx, product: Product, offer: OfferVersion, message: (old: string, next: string) => string): Promise<PreviewReason[]> {
  const open = (await openConflicts(ctx, product.id)).filter((c) => c.field === 'price');
  if (open.length > 0) {
    const values = open[0]!.values;
    return [
      {
        code: 'price_mismatch',
        message: message(conflictLabel(values[0]?.value, 'the file price'), conflictLabel(values[1]?.value, 'another price')),
        href: `/app/products/${product.id}?tab=conflicts`,
        blocking: false,
      },
    ];
  }
  if (offer.priceCopySuppressed) {
    return [
      {
        code: 'price_mismatch',
        message: 'Price copy is suppressed for this offer until the price is confirmed.',
        href: `/app/products/${product.id}?tab=conflicts`,
        blocking: false,
      },
    ];
  }
  return [];
}

/* ───────────── 1. product research ───────────── */

export async function researchStep(sc: StepContext): Promise<StepOutcome> {
  const { ctx, run } = sc;
  const product = await getProduct(ctx, run.productId);
  if (!product) return stop(sc, 'failed', { code: 'not_found', message: 'The product no longer exists.', blocking: true });

  // Wait for the product's sources to be read and its offer extracted.
  const pending: Job[] = [];
  for (const source of await listSources(ctx, product.id)) {
    if (!source.currentVersionId) continue;
    const job = await getJobByTaskKey(ctx, `source.import:${source.currentVersionId}`);
    if (job && (job.status === 'queued' || job.status === 'running')) pending.push(job);
  }
  const extracting = (await listJobs(ctx, { type: 'offer.extract', status: ['queued', 'running'], limit: 200 })).filter(
    (j) => j.payload.productId === product.id,
  );
  pending.push(...extracting);
  if (pending.length > 0) return wait(sc, pending, { summary: 'Reading the product sources.' });

  const offer = await offerOf(ctx, run);
  if (!offer) {
    if (sc.record.output.extractionRequested === true) {
      return stop(sc, 'held', {
        code: 'no_offer',
        message: 'No offer could be built: the product has no readable source yet. Add a PDF, a document or a page, then resume the preview.',
        href: `/app/products/${product.id}`,
        blocking: true,
      });
    }
    const jobId = await requestOfferExtraction(ctx, product.id);
    const job = await getJob(ctx, jobId);
    return wait(sc, job ? [job] : [], { summary: 'Building the offer from the sources.', output: { ...sc.record.output, extractionRequested: true }, jobIds: [jobId] });
  }
  if (offer.id !== run.offerVersionId) await saveRun(ctx, run.id, { offerVersionId: offer.id });

  const claims = await listClaims(ctx, product.id);
  const usable = claims.filter((c) => c.usable).length;
  const needsReview = claims.filter((c) => c.reviewStatus === 'proposed').length;
  const removed = claims.filter((c) => c.reviewStatus === 'rejected' || c.disposition === 'remove').length;
  const reasons = await priceReasons(
    ctx,
    product,
    offer,
    (oldValue, newValue) => `Price mismatch: the offer says ${oldValue}, the checkout says ${newValue}. The drafts leave the price out until you confirm it.`,
  );
  const price = offer.priceCopySuppressed ? 'price suppressed' : offer.priceMinor !== null ? formatMoney(offer.priceMinor, offer.currency) : 'no price found';
  const hypotheses = offer.audience.filter((a) => a.isHypothesis).length;

  return {
    kind: 'done',
    record: finish(sc.record, ctx, {
      state: 'done',
      startedAt: sc.record.startedAt ?? ctx.now().toISOString(),
      summary:
        `Offer version ${offer.versionNo} (${offer.status.replace('_', ' ')}): ${offer.title}, ${price}. ` +
        `${usable} of ${claims.length} claims can be used in copy${needsReview ? `, ${needsReview} wait for your review` : ''}${removed ? `, ${removed} removed` : ''}.`,
      reasons,
      output: {
        ...sc.record.output,
        offerVersionId: offer.id,
        offerVersionNo: offer.versionNo,
        offerStatus: offer.status,
        offerTitle: offer.title,
        priceMinor: offer.priceCopySuppressed ? null : offer.priceMinor,
        currency: offer.currency,
        priceSuppressed: offer.priceCopySuppressed,
        claims: { total: claims.length, usable, needsReview, removed },
        audienceHypotheses: hypotheses,
        objections: offer.objections.length,
        destinationKind: offer.destinationKind,
      },
    }),
  };
}

/* ───────────── 2. plan ───────────── */

export async function planStep(sc: StepContext): Promise<StepOutcome> {
  const { ctx, run } = sc;
  const product = await getProduct(ctx, run.productId);
  const offer = await offerOf(ctx, run);
  if (!product || !offer) return stop(sc, 'failed', { code: 'not_found', message: 'The product or its offer no longer exists.', blocking: true });
  const claims = await listClaims(ctx, product.id);
  const budget = await getBudgetSummary(ctx);
  let presenterApproved: boolean | null = null;
  if (run.presenterChoice !== 'propose' && !run.presenterChoice.startsWith('template:')) {
    presenterApproved = (await getPresenterVersion(ctx, run.presenterChoice))?.version.status === 'approved';
  }
  const priceConflict = (await openConflicts(ctx, product.id)).some((c) => c.field === 'price') || offer.priceCopySuppressed;
  const facts: PlanFacts = {
    productName: product.name,
    offerTitle: offer.title,
    offerTask: offer.task,
    claimsNeedingReview: claims.filter((c) => c.reviewStatus === 'proposed').length,
    priceConflict,
    presenterApproved,
    destinationKind: offer.destinationKind,
    primaryOutcome: run.primaryOutcome,
    currency: budget?.currency ?? offer.currency ?? ctx.workspace.settings.currency,
    clipCostMinor: ctx.workspace.settings.assumedClipCostMinor,
    budget: budget ? { period: budget.period, availableMinor: budget.availableMinor, capMinor: budget.capMinor } : null,
    campaignCapMinor: run.budgetCapMinor,
  };
  const plan = await buildPlan(ctx, facts, { jobId: sc.jobId, signal: sc.signal });
  await saveRun(ctx, run.id, { plan: plan as unknown as Record<string, unknown> });
  return {
    kind: 'done',
    record: finish(sc.record, ctx, {
      state: 'done',
      startedAt: sc.record.startedAt ?? ctx.now().toISOString(),
      summary: `Cost ceiling ${formatMoney(plan.costCeilingMinor, plan.currency)}, stop date ${plan.stopDate}. First: ${plan.priorities[0]?.title.toLowerCase() ?? 'review the drafts'}.`,
      reasons: budgetReasons(facts),
      output: { costCeilingMinor: plan.costCeilingMinor, currency: plan.currency, stopDate: plan.stopDate, budgetApproved: budget !== null },
    }),
  };
}

/* ───────────── 3. creative ───────────── */

function campaignPlanOf(run: PreviewRunRow) {
  const plan = run.plan as unknown as PreviewPlan | null;
  return plan
    ? {
        priorities: plan.priorities,
        costCeilingMinor: plan.costCeilingMinor,
        reason: plan.reason,
        stopDate: plan.stopDate,
        ...(plan.weeks ? { weeks: plan.weeks } : {}),
        ...(plan.reportingWindowClosesOn ? { reportingWindowClosesOn: plan.reportingWindowClosesOn } : {}),
      }
    : null;
}

/** The presenter a delivery of this step already recorded on the run, if any (read under the caller's lock when there is one). */
async function recordedPresenter(ctx: Ctx, runId: string, opts: { forUpdate?: boolean } = {}): Promise<{ versionId: string; note: string } | null> {
  const fresh = await loadRun(ctx, runId, opts);
  const output = fresh?.steps.find((s) => s.key === 'creative')?.output ?? {};
  return typeof output.presenterVersionId === 'string' ? { versionId: output.presenterVersionId, note: String(output.presenterNote ?? '') } : null;
}

/**
 * Resolve the presenter choice to a character revision (a template or proposal creates one).
 * The choice is written on the run in the same transaction that creates the presenter, under the
 * run's row lock, so a repeated or overlapping tick reuses it instead of creating a second one.
 */
async function choosePresenter(sc: StepContext): Promise<{ versionId: string; note: string } | StepOutcome> {
  const { ctx, run } = sc;
  const remember = (chosen: { versionId: string; note: string }) => {
    sc.record = { ...sc.record, output: { ...sc.record.output, presenterVersionId: chosen.versionId, presenterNote: chosen.note } };
    return chosen;
  };
  const known = sc.record.output.presenterVersionId;
  if (typeof known === 'string') return { versionId: known, note: String(sc.record.output.presenterNote ?? '') };
  const already = await recordedPresenter(ctx, run.id);
  if (already) return remember(already);

  const choice = run.presenterChoice;
  if (choice === 'propose') {
    // A model call: made here, outside any transaction (creative's own function).
    const result = await proposePresenters(ctx, { productId: run.productId, count: 1 });
    const first = result.proposals[0];
    if (!first) return stop(sc, 'held', { code: 'no_presenter', message: 'No presenter could be proposed. Choose one on the presenters page, then resume.', href: '/app/presenters', blocking: true });
    return ctx.db(async () => {
      const raced = await recordedPresenter(ctx, run.id, { forUpdate: true });
      if (raced) return remember(raced);
      const chosen = remember({ versionId: first.version.id, note: `${first.reused ? 'Reused' : 'Proposed'} ${first.presenter.name}: ${first.fitReason}` });
      await saveRunStep(ctx, run, sc.record);
      return chosen;
    });
  }
  if (choice.startsWith('template:')) {
    const template = choice.slice('template:'.length) as 'organizer' | 'explainer' | 'skeptic';
    // No network call: the presenter and the run's record of it are written together.
    return ctx.db(async () => {
      const raced = await recordedPresenter(ctx, run.id, { forUpdate: true });
      if (raced) return remember(raced);
      const created = await createPresenter(ctx, { template });
      const chosen = remember({ versionId: created.version.id, note: `Created ${created.presenter.name} from the ${template} template as a draft character.` });
      await saveRunStep(ctx, run, sc.record);
      return chosen;
    });
  }
  const pv = await getPresenterVersion(ctx, choice);
  if (!pv || pv.version.status === 'retired') {
    return stop(sc, 'held', { code: 'no_presenter', message: 'The chosen presenter revision is no longer available. Start a new preview with another presenter.', blocking: true });
  }
  const chosen = remember({
    versionId: pv.version.id,
    note: `Reusing ${characterRevisionLabel(pv.presenter.name, pv.version.revisionNo)}${pv.version.status === 'approved' ? ' (approved)' : ''}.`,
  });
  await saveRunStep(ctx, run, sc.record);
  return chosen;
}

async function saveRunStep(ctx: Ctx, run: PreviewRunRow, record: PreviewStepRecord): Promise<void> {
  const fresh = (await loadRun(ctx, run.id)) ?? run;
  await saveRun(ctx, run.id, { steps: fresh.steps.map((s) => (s.key === record.key ? record : s)) });
}

export async function creativeStep(sc: StepContext): Promise<StepOutcome> {
  const { ctx } = sc;
  let run = sc.run;

  if (!run.campaignId) {
    const offer = await offerOf(ctx, run);
    if (!offer) return stop(sc, 'failed', { code: 'not_found', message: 'The offer no longer exists.', blocking: true });
    const chosen = await choosePresenter(sc);
    if ('kind' in chosen) return chosen;
    try {
      // Campaign, starter creatives, draft jobs and the run's link to them: one transaction,
      // under the run's row lock. A tick that finds the campaign already made reuses it.
      const created = await ctx.db(async () => {
        const fresh = await loadRun(ctx, run.id, { forUpdate: true });
        if (fresh?.campaignId) {
          const existing = await getCampaign(ctx, fresh.campaignId);
          if (existing) {
            const recorded = fresh.steps.find((s) => s.key === 'creative')?.jobIds ?? [];
            const jobIds = [...recorded];
            if (jobIds.length === 0) {
              for (const creative of await listCreatives(ctx, { campaignId: existing.id })) {
                if (!creative.currentScriptRevisionId) jobIds.push((await requestDraft(ctx, creative.id)).jobId);
              }
            }
            return { campaign: existing, jobIds, saved: fresh };
          }
        }
        const campaign = await createCampaign(ctx, {
          productId: run.productId,
          offerVersionId: offer.id,
          presenterVersionId: chosen.versionId,
          primaryOutcome: run.primaryOutcome as 'sales',
          budgetCapMinor: run.budgetCapMinor,
          name: run.name ?? undefined,
          plan: campaignPlanOf(run),
          starterCreatives: true,
        });
        const jobIds: string[] = [];
        for (const creative of await listCreatives(ctx, { campaignId: campaign.id })) jobIds.push((await requestDraft(ctx, creative.id)).jobId);
        const saved = await saveRun(ctx, run.id, { campaignId: campaign.id });
        return { campaign, jobIds, saved };
      });
      run = created.saved;
      const jobs = (await jobsState(ctx, created.jobIds)).pending;
      return wait(sc, jobs, {
        summary: `Campaign ${created.campaign.code} created; drafting the product tour and the worked example.`,
        output: { ...sc.record.output, campaignId: created.campaign.id, campaignCode: created.campaign.code },
        jobIds: created.jobIds,
      });
    } catch (error) {
      if (isAppError(error) && error.status < 500) {
        return stop(sc, error.code === 'paused' ? 'cancelled' : 'held', { code: error.code, message: error.message, blocking: true });
      }
      throw error;
    }
  }

  if (sc.record.jobIds.length === 0) {
    // Picked up again without its draft jobs: ask for the drafts that are still missing.
    const jobIds: string[] = [];
    for (const creative of await listCreatives(ctx, { campaignId: run.campaignId })) {
      if (!creative.currentScriptRevisionId) jobIds.push((await requestDraft(ctx, creative.id)).jobId);
    }
    if (jobIds.length > 0) return wait(sc, (await jobsState(ctx, jobIds)).pending, { jobIds });
  }
  const state = await jobsState(ctx, sc.record.jobIds);
  if (state.pending.length > 0) return wait(sc, state.pending);
  const stopped = stopForJobs(sc, state, 'Drafting');
  if (stopped) return stopped;

  const campaign = await getCampaign(ctx, run.campaignId);
  if (!campaign) return stop(sc, 'failed', { code: 'not_found', message: 'The campaign no longer exists.', blocking: true });
  const pv = campaign.presenterVersionId ? await getPresenterVersion(ctx, campaign.presenterVersionId) : null;
  const reasons: PreviewReason[] = [];
  const notes: string[] = [];
  const hasSampleRights = await hasActiveGrant(ctx, { kind: 'sample_pages', productId: run.productId });
  const drafts: Record<string, unknown>[] = [];
  let rightsProblem = false;
  let pricedScene = false;
  let claimProblems = 0;
  for (const creative of campaign.creatives) {
    const rev = creative.currentRevision;
    const problems = rev ? await scriptGateProblems(ctx, rev) : [];
    if (problems.some((p) => p.code === 'asset_not_public')) rightsProblem = true;
    if (problems.some((p) => p.code === 'price_suppressed')) pricedScene = true;
    claimProblems += problems.filter((p) => p.code === 'claim_not_approved').length;
    drafts.push({
      creativeId: creative.id,
      code: creative.code,
      angle: creative.angle,
      label: ANGLE_LABEL[creative.angle],
      revisionId: rev?.id ?? null,
      revisionNo: rev?.revisionNo ?? null,
      scenes: rev?.storyboard.length ?? 0,
      problems: problems.map((p) => p.message),
    });
  }
  const product = await getProduct(ctx, run.productId);
  if (!hasSampleRights && product?.kind === 'document') {
    // S3: the owner permits sample pages; without them no draft may show the product itself.
    reasons.push({
      code: 'missing_rights',
      message: 'Missing rights: no sample page of the product is permitted for public use, so the drafts cannot show the real page. Permit a sample page, then regenerate the drafts.',
      href: `/app/products/${run.productId}?tab=rights`,
      blocking: false,
    });
  } else if (rightsProblem) {
    reasons.push({
      code: 'missing_rights',
      message: 'A scene needs a sample image approved for public renders. Approve the sample page before the draft can be approved.',
      href: `/app/products/${run.productId}?tab=rights`,
      blocking: false,
    });
  }
  if (pv) {
    const rights = await presenterRights(ctx, pv.presenter, pv.version);
    if (rights.problems.length > 0) {
      reasons.push({ code: 'missing_rights', message: `Missing rights for ${pv.presenter.name}: ${rights.problems.join(' ')}`, href: '/app/presenters', blocking: false });
    }
    if (pv.version.status !== 'approved') notes.push(`Approve ${characterRevisionLabel(pv.presenter.name, pv.version.revisionNo)} before a render.`);
  }
  if (pricedScene) {
    reasons.push({ code: 'price_mismatch', message: 'A scene states the price while price copy is suppressed; it cannot be approved until the price is confirmed.', blocking: false });
  }
  if (claimProblems > 0) notes.push(`${claimProblems} referenced ${claimProblems === 1 ? 'claim needs' : 'claims need'} your review before the drafts can be approved.`);

  const presenterLabel = pv ? characterRevisionLabel(pv.presenter.name, pv.version.revisionNo) : 'the presenter';
  return {
    kind: 'done',
    record: finish(sc.record, ctx, {
      state: 'done',
      summary: `Campaign ${campaign.code} with ${presenterLabel}: ${campaign.creatives.map((c) => `${ANGLE_LABEL[c.angle].toLowerCase()} ${c.code}`).join(' and ')} drafted for your review.`,
      reasons,
      output: {
        ...sc.record.output,
        campaignId: campaign.id,
        campaignCode: campaign.code,
        presenter: pv ? { name: pv.presenter.name, revisionNo: pv.version.revisionNo, status: pv.version.status, fictional: pv.presenter.isFictional } : null,
        drafts,
        notes,
      },
    }),
  };
}

/* ───────────── 4. distribution plan ───────────── */

/** REQUIREMENTS D2, condensed. Export first; direct publishing per account only after a proven access test (D1). */
export const CHANNEL_RULES = [
  {
    channel: 'tiktok',
    label: 'TikTok',
    rule: 'Native posting for the pilot; unaudited uploads stay private. Review the promotional and AI disclosure settings.',
    fallback: 'Export the video, caption and cover. Verify a usable destination before promising a profile link.',
  },
  {
    channel: 'instagram',
    label: 'Instagram',
    rule: 'Check the professional account, its login route and publishing permission for the chosen format.',
    fallback: 'Export reel, cover and caption if access is missing. A shared profile link identifies the account or campaign only.',
  },
  {
    channel: 'youtube',
    label: 'YouTube Shorts',
    rule: 'Disclose realistic synthetic scenes in the upload flow. Description and comment links are not clickable.',
    fallback: 'Point to the channel profile link with a tagged destination; keep the individual Short unassigned.',
  },
  {
    channel: 'owned_web',
    label: 'Owned web or email',
    rule: 'Cleared media and an approved audience; each clickable placement gets its own tracked link.',
    fallback: 'Open the exact link on a phone: redirects, consent, checkout availability and final price.',
  },
] as const;

export const PACKAGE_CONTENTS = [
  'Vertical video',
  'Editable script',
  'Readable captions',
  'Thumbnail',
  'Caption copy',
  'Approved source references',
  'Placement-specific call to action',
];

export async function distributionStep(sc: StepContext): Promise<StepOutcome> {
  const { ctx, run } = sc;
  const product = await getProduct(ctx, run.productId);
  const offer = await offerOf(ctx, run);
  if (!product || !offer) return stop(sc, 'failed', { code: 'not_found', message: 'The product or its offer no longer exists.', blocking: true });
  // No network call: a saved key is reported as unchecked until someone checks it.
  const publishing = await describePublishingConnection(ctx, { check: false });
  const reasons = await priceReasons(
    ctx,
    product,
    offer,
    (oldValue, newValue) => `Release is held until the price is confirmed (${oldValue} in the file, ${newValue} at checkout): no post may show a price the checkout does not charge.`,
  );
  if (offer.destinationKind === 'external_link' && !offer.checkoutUrl) {
    reasons.push({
      code: 'invalid_destination',
      message: 'The offer has no checkout or seller link yet, so there is no destination to promise. Add one before release.',
      href: `/app/products/${product.id}`,
      blocking: false,
    });
  }
  const direct = publishing.mode === 'live';
  return {
    kind: 'done',
    record: finish(sc.record, ctx, {
      state: 'done',
      startedAt: sc.record.startedAt ?? ctx.now().toISOString(),
      summary:
        'Export first: each post is prepared as a complete package. ' +
        (direct
          ? 'Direct publishing is enabled per account only after an access test proves it.'
          : `Publishing is ${publishing.mode === 'simulated' ? 'simulated' : 'not yet proven'}, so posts go out as exports you publish yourself.`) +
        (ctx.workspace.settings.noAds ? ' No paid ads.' : ''),
      reasons,
      output: {
        publishing: { label: publishing.label, mode: publishing.mode, detail: publishing.detail },
        mode: 'export_first',
        channels: CHANNEL_RULES.map((c) => ({ ...c })),
        packageContents: PACKAGE_CONTENTS,
        noAds: ctx.workspace.settings.noAds,
        firstReleaseNeedsOwner: true,
      },
    }),
  };
}

/* ───────────── 5. measurement plan ───────────── */

const ROUTE: Record<string, { output: string; measure: string }> = {
  document: { output: 'A short lesson using a permitted sample, plus a link to the full offer', measure: 'Paid order and successful delivery' },
  software: { output: 'An accurate screen demonstration from an authorized account with sample data', measure: 'Trial, activation, paid subscription and renewal, separately' },
  physical: { output: 'A demonstration with approved assets and a commercial disclosure', measure: 'Seller-reported orders or approved commissions' },
  affiliate: { output: 'A demonstration with approved assets and a commercial disclosure', measure: 'Seller-reported orders or approved commissions' },
  concept: { output: 'A demand test with a sample', measure: 'Interest first, paid orders after launch' },
};

/** REQUIREMENTS A2: what each level of access shows, and what stays unknown. */
export const ACCESS_LEVELS = {
  external_link: {
    label: 'External link only',
    available: ['Filtered redirect clicks by link, time and placement'],
    unknown: ['Visits', 'Conversions', 'Revenue', 'Refunds'],
  },
  landing_page: {
    label: 'Landing page access',
    available: ['Redirect clicks', 'Measured sessions', 'Scroll milestones', 'Button clicks', 'Checkout starts'],
    unknown: ['Successful payment without a trusted order feed'],
  },
  seller_feed: {
    label: 'Seller or affiliate feed',
    available: ['Redirect clicks', 'Verified orders or commissions by reference ID (pending, approved and reversed separately)'],
    unknown: ['Which video sold when the link is shared or the seller strips the ID'],
  },
  owned_checkout: {
    label: 'Owned checkout',
    available: ['Redirect clicks', 'Measured sessions', 'Checkout starts', 'Server-linked paid orders', 'Refunds', 'Contribution after listed costs'],
    unknown: ['The cause of a sale', 'The identity of an anonymous viewer'],
  },
} as const;

export async function measurementStep(sc: StepContext): Promise<StepOutcome> {
  const { ctx, run } = sc;
  const product = await getProduct(ctx, run.productId);
  const offer = await offerOf(ctx, run);
  if (!product || !offer) return stop(sc, 'failed', { code: 'not_found', message: 'The product or its offer no longer exists.', blocking: true });
  const level = ACCESS_LEVELS[offer.destinationKind] ?? ACCESS_LEVELS.external_link;
  const route = ROUTE[product.kind] ?? ROUTE.document!;
  const payments = await describePaymentsConnection(ctx);
  let feedStatus: string | null = null;
  let feedReason: string | null = null;
  try {
    const feed = await orderFeedHealth(ctx);
    feedStatus = feed.status;
    feedReason = feed.reason;
  } catch (error) {
    feedReason = `The order feed could not be read: ${errorMessage(error)}`;
  }

  const reasons: PreviewReason[] = [];
  let available: string[] = [...level.available];
  const unknown: string[] = [...level.unknown];
  const ownedCheckout = offer.destinationKind === 'owned_checkout';
  // S3: if either connection fails, show which metrics remain available.
  const paymentsFailed = ownedCheckout && payments.mode === 'error';
  const feedFailed = feedStatus === 'failing';
  if (paymentsFailed || feedFailed) {
    available = ['Filtered redirect clicks by link, time and placement', ...(offer.destinationKind !== 'external_link' ? ['Measured sessions and checkout starts on your landing page'] : [])];
    const lost = ownedCheckout ? ['Paid orders', 'Refunds', 'Contribution'] : ['Verified orders or commissions'];
    unknown.unshift(...lost.filter((l) => !unknown.includes(l)));
    reasons.push({
      code: 'connection_failed',
      message: `${paymentsFailed ? `Checkout connection: ${payments.detail}` : `Order feed: ${feedReason ?? 'failing.'}`} Until it works, these metrics remain available: ${available.join('; ')}.`,
      href: '/app/settings/connections',
      blocking: false,
    });
  }
  const notes: string[] = [];
  if (run.primaryOutcome === 'sales' && offer.destinationKind === 'external_link') {
    notes.push('Sales are the goal, but an external link shows clicks only. Report traffic and connect a seller feed before judging sales.');
  }
  if (ownedCheckout && payments.mode === 'simulated') notes.push('Checkout uses the mock provider: test orders are labeled simulated and move no money.');
  const settings = ctx.workspace.settings;

  return {
    kind: 'done',
    record: finish(sc.record, ctx, {
      state: 'done',
      startedAt: sc.record.startedAt ?? ctx.now().toISOString(),
      summary: `${level.label}: ${available.length} kinds of numbers can be observed; ${unknown.length} stay unknown. Measure: ${route.measure.toLowerCase()}.`,
      reasons,
      output: {
        accessLevel: offer.destinationKind,
        accessLabel: level.label,
        route,
        available,
        unknown,
        payments: { label: payments.label, mode: payments.mode },
        feed: { status: feedStatus, reason: feedReason },
        attribution: `Last eligible tracked click within ${settings.attributionWindowDays} days (${settings.attributionRuleVersion}); first touch kept separately.`,
        notes,
      },
    }),
  };
}
