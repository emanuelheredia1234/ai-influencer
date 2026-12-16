/**
 * "Decision for next week" (REQUIREMENTS M4, X1, X3, K2, Q4, release 04 exit test).
 *
 * Rules in code, not a model: the studio may only recommend on sales it can observe. When the
 * order feed is missing, failing or quiet (commerce.orderFeedHealth), sales-based
 * recommendations are disabled with the reason, and only traffic is reported. Otherwise the
 * earliest broken step of the funnel (X1) comes first; then whether paid orders covered listed
 * costs; then which approach earned more, with the uncertainty stated plainly.
 */
import type { EvidenceLabel } from '@/db/types';
import { formatMoney } from '@/lib/money';
import { getBudgetSummary, requireRole, type Ctx } from '@/server/core';
import { sumBucket } from './buckets';
import { cohortReadings, compareApproaches, diagnoseFunnel, percentText, type ApproachVerdict, type CohortReadings, type StepReading } from './calc';
import { buildDashboard } from './dashboard';
import { loadMonth, resolvePeriod } from './month';

export interface Recommendation {
  period: string;
  status: 'ready' | 'disabled' | 'needs_data';
  /** The decision in one line. */
  title: string;
  /** What the numbers show. */
  body: string;
  /** How sure the numbers allow us to be. Always stated. */
  uncertainty: string;
  /** The one permitted next step. */
  nextStep: string;
  disabledReason: string | null;
  feed: { status: string; reason: string; source: string };
  diagnosis: { steps: StepReading[]; earliest: StepReading | null };
  /** X3 readings on one eligible cohort (sessions that arrived through a tracked video link). */
  readings:
    | (CohortReadings & {
        currency: string;
        cohort: string;
        linkedOrders: number;
        grossMinor: number;
        sessions: number | null;
        visitors: number | null;
        starts: number | null;
      })
    | null;
  questions: { question: string; answer: string }[];
  verdict: ApproachVerdict | null;
  /** A recommendation is a proposal derived from the figures. */
  evidence: EvidenceLabel;
}

function points(value: number): string {
  const v = Math.round(value * 1000) / 10;
  return `${v > 0 ? '+' : ''}${v.toFixed(1).replace(/\.0$/, '')}`;
}

export async function recommendation(ctx: Ctx, input: { period?: string | null } = {}): Promise<Recommendation> {
  requireRole(ctx, 'viewer');
  const period = await resolvePeriod(ctx, input.period);
  const month = await loadMonth(ctx, period);
  const dash = await buildDashboard(ctx, month);
  const funnel = dash.funnel;
  const home = ctx.workspace.settings.currency.toUpperCase();
  const homeDash = dash.currencies.find((c) => c.currency === home) ?? dash.currencies[0] ?? null;
  const homeBuckets = month.buckets.find((b) => b.currency === (homeDash?.currency ?? home)) ?? null;
  // X3 and the session-based X1 steps read one eligible cohort: the videos with tracked
  // sessions, their sessions, their starts, their paid orders and their money. Orders of a
  // video with only an external seller link are never divided by other videos' sessions.
  const cohort = funnel.total.tracked;
  const cohortIds = new Set(cohort.creativeIds);
  const creativeMoney = sumBucket(homeBuckets ? [...homeBuckets.byCreative.entries()].filter(([id]) => cohortIds.has(id)).flatMap(([, p]) => p) : []);
  const allowed = dash.feed.salesRecommendationsAllowed;

  const diagnosis = diagnoseFunnel(
    {
      views: funnel.total.views,
      clicks: funnel.total.clicks,
      sessionClicks: cohort.clicks,
      sessions: cohort.sessions,
      starts: cohort.starts,
      paid: cohort.paid,
      grossMinor: creativeMoney.postings > 0 ? creativeMoney.salesMinor : null,
      contributionMinor: creativeMoney.postings > 0 ? creativeMoney.netMinor : null,
    },
    { salesObservable: allowed },
  );
  const currency = homeDash?.currency ?? home;
  const money = (minor: number) => formatMoney(minor, currency);
  const feed = {
    status: dash.feed.status,
    reason: dash.feed.reason,
    source: dash.feed.source,
  };

  const readings =
    allowed && cohort.paid !== null
      ? {
          ...cohortReadings({
            linkedOrders: cohort.paid,
            grossMinor: creativeMoney.salesMinor,
            sessions: cohort.sessions,
            visitors: cohort.visitors,
            starts: cohort.starts,
          }),
          currency,
          cohort:
            'Sessions that arrived through a tracked video link this month, and the paid orders credited to those same videos.' +
            (funnel.total.untrackedPaid ? ` ${funnel.total.untrackedPaid} orders from videos without tracked sessions are left out.` : ''),
          linkedOrders: cohort.paid,
          grossMinor: creativeMoney.salesMinor,
          sessions: cohort.sessions,
          visitors: cohort.visitors,
          starts: cohort.starts,
        }
      : null;

  const observeAnswer = allowed ? `Yes. ${dash.feed.reason}` : `No. ${dash.feed.reason} Report traffic only and request an authorized order or seller connection.`;

  if (!allowed) {
    return {
      period,
      status: 'disabled',
      title: 'Sales-based recommendations are off',
      body: diagnosis.earliest
        ? `Traffic shows a weak step: ${diagnosis.earliest.observation.toLowerCase()}. First check: ${diagnosis.earliest.firstCheck.toLowerCase()}.`
        : 'Only traffic can be reported until the order feed is working.',
      uncertainty: 'Purchases are not observable right now, so no figure here says which video sells.',
      nextStep: 'Restore or connect the order feed (owned checkout or a seller report). Do not optimize for a purchase the studio cannot observe.',
      disabledReason: dash.feed.reason,
      feed,
      diagnosis,
      readings: null,
      questions: [
        { question: 'Can the app observe the sale?', answer: observeAnswer },
        {
          question: 'Did paid orders cover listed costs?',
          answer: 'Unknown until the order feed is working again.',
        },
        {
          question: 'Is there enough evidence to expand?',
          answer: 'No. Hold spending changes until sales are observable.',
        },
      ],
      verdict: null,
      evidence: 'unknown',
    };
  }

  const headline = homeDash?.contributionMinor ?? null;
  const coverAnswer =
    headline === null
      ? 'Unknown: nothing is in the ledger for this month yet.'
      : headline >= 0
        ? `Yes: ${money(headline)} after listed costs, before taxes, labor and other unlisted costs.`
        : `No: ${money(headline)} after listed costs. Reduce production before increasing the ceiling.`;

  const approachRows = (homeDash?.approaches ?? []).map((a) => {
    const conv = dash.conversion.find((c) => c.key === a.angle);
    return {
      key: a.angle,
      label: a.label,
      sessions: conv?.sessions ?? null,
      paid: conv?.paid ?? a.orders,
      contributionMinor: a.contributionMinor,
    };
  });
  const verdict = compareApproaches(approachRows);
  const expandAnswer = !verdict
    ? 'Not yet: there is no comparison of two approaches with tracked sessions this month.'
    : verdict.couldBeChance
      ? `Not yet: ${verdict.totalOrders} linked orders cannot separate the approaches from chance. Repeat the promising format under comparable conditions.`
      : 'Possibly: repeat the promising format under comparable conditions first. Add a second presenter only if it tests a different explanation.';
  const questions = [
    { question: 'Can the app observe the sale?', answer: observeAnswer },
    { question: 'Did paid orders cover listed costs?', answer: coverAnswer },
    { question: 'Is there enough evidence to expand?', answer: expandAnswer },
  ];
  const budget = await getBudgetSummary(ctx, period);
  const keepFree = budget ? ` Keep the ${formatMoney(budget.availableMinor, budget.currency)} still uncommitted this month free.` : '';
  const base = {
    period,
    disabledReason: null,
    feed,
    diagnosis,
    readings,
    questions,
    verdict,
    evidence: 'modeled' as const,
  };

  if (diagnosis.earliest) {
    const step = diagnosis.earliest;
    return {
      ...base,
      status: 'ready',
      title: `Fix the earliest weak step first: ${step.observation.toLowerCase()}`,
      body: `Across tracked videos, ${step.ratioLabel} is ${percentText(step.rate)} (working threshold ${percentText(step.threshold)}). Later steps are not judged until this one is checked.`,
      uncertainty: 'The threshold is a pilot working value, not a benchmark; small counts move it a lot. Check the cause before changing the offer.',
      nextStep: `First check: ${step.firstCheck}. Permitted next test: ${step.nextTest}.${keepFree}`,
    };
  }
  if (headline !== null && headline < 0) {
    return {
      ...base,
      status: 'ready',
      title: 'Reduce production before anything else',
      body: `Paid orders did not cover listed costs this month: ${money(headline)} after listed costs.`,
      uncertainty: 'This is a ledger fact for the month; later refunds or bills can still change it.',
      nextStep: `Reconcile refunds, production costs and fees, and use cheaper assets for the next test. Do not raise the ceiling.${keepFree}`,
    };
  }
  if (!verdict) {
    return {
      ...base,
      status: 'needs_data',
      title: 'Not enough evidence for a change yet',
      body: 'This month has no two approaches with tracked sessions to compare.',
      uncertainty: 'With no comparison, any change would be a guess.',
      nextStep: `Publish comparable posts of each approach (same offer, price, destination and length) and read this again after the seven-day click window.${keepFree}`,
    };
  }
  const { better, other } = verdict;
  const chance = verdict.couldBeChance ? 'the gap could still be chance' : 'chance alone is an unlikely explanation';
  const ci = verdict.ci95
    ? `The 95% interval on the difference in conversion runs from ${points(verdict.ci95[0])} to ${points(verdict.ci95[1])} percentage points, so ${chance}.`
    : `${chance.charAt(0).toUpperCase()}${chance.slice(1)}.`;
  return {
    ...base,
    status: 'ready',
    title: `Make the next video test a ${better.label.toLowerCase()}`,
    body:
      `${better.label} videos earned ${money(better.contributionMinor)} before shared expenses against ${money(other.contributionMinor)} for ${other.label.toLowerCase()} videos, ` +
      `and converted ${percentText(verdict.betterRate, 2)} of tracked sessions against ${percentText(verdict.otherRate, 2)}.`,
    uncertainty:
      `Based on ${verdict.totalOrders} linked orders (${better.paid} and ${other.paid}). ${ci} ` + 'The platform chose who saw each video, so treat the comparison as directional.',
    nextStep:
      `Review one new ${better.label.toLowerCase()} storyboard before paying for a render. Keep price, destination, length and posting times comparable.` +
      (verdict.couldBeChance ? ' Keep the other approach in the plan until the difference repeats.' : '') +
      keepFree,
  };
}
