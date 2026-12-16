/**
 * Deterministic model stand-ins owned by the operations domain. Called once at boot by
 * src/server/register.ts.
 *
 * 'operations.plan' reads the preview brief as data (only its fields are used, never its text
 * as instructions) and orders the code's candidate priorities the way the blueprint does for
 * Monday Map: fix the offer first, then the presenter and drafts, confirm the destination, and
 * only then spend on renders.
 */
import { registerSimulator, type SimulatorInput } from '@/server/providers/llm';
import { PLAN_PURPOSE, PRIORITY_KEYS, type PlanOutput, type PriorityKey } from './plan';

interface PlanBrief {
  product?: unknown;
  priceConflict?: unknown;
  budgetApproved?: unknown;
  costCeiling?: unknown;
  stopDate?: unknown;
  candidates?: { key?: unknown }[];
}

function briefOf(input: SimulatorInput): PlanBrief {
  try {
    const value = JSON.parse(input.documents[0]?.text ?? '{}') as unknown;
    return value && typeof value === 'object' ? (value as PlanBrief) : {};
  } catch {
    return {};
  }
}

const REASONS: Record<PriorityKey, string> = {
  review_offer: 'Settle the price and the claims first; no post may state a price the checkout does not charge.',
  approve_presenter: 'Approve the fictional host once, so every clip keeps the same disclosed character.',
  review_drafts: 'Read the product tour and the worked example before any money is spent on a render.',
  confirm_destination: 'Open the checkout on a phone and check the final price before the first public release.',
  render_pilot: 'Render one clip of each approach, each reserved within the monthly limit before it starts.',
  compare_approaches: 'Run tours against worked examples for four weeks and keep the price and destination stable.',
};

/** Pure, for tests: the simulated plan for a brief. */
export function simulatePlan(input: SimulatorInput): PlanOutput {
  const brief = briefOf(input);
  const offered = new Set(
    (Array.isArray(brief.candidates) ? brief.candidates : [])
      .map((c) => (typeof c?.key === 'string' ? c.key : ''))
      .filter((k): k is PriorityKey => (PRIORITY_KEYS as readonly string[]).includes(k)),
  );
  const priorities = PRIORITY_KEYS.filter((k) => offered.has(k)).map((key) => ({ key, reason: REASONS[key] }));
  const product = typeof brief.product === 'string' && brief.product.trim() ? brief.product.trim().slice(0, 80) : 'the product';
  const ceiling = typeof brief.costCeiling === 'string' ? brief.costCeiling : 'the cost ceiling';
  const stop = typeof brief.stopDate === 'string' ? brief.stopDate : 'the stop date';
  const first =
    brief.priceConflict === true
      ? `Confirm the price of ${product} before anything else: drafts leave the price out until you do.`
      : `Review the two ${product} drafts before anything is rendered.`;
  const spend =
    brief.budgetApproved === true
      ? `Spending stops at ${ceiling} or on ${stop}, whichever comes first.`
      : `Nothing can be spent until this month's budget is approved; the plan stops on ${stop}.`;
  return {
    summary: `${first} ${spend}`,
    priorities: priorities.length > 0 ? priorities : [{ key: 'review_drafts', reason: REASONS.review_drafts }],
  };
}

export function registerOperationsSimulators(): void {
  registerSimulator(PLAN_PURPOSE, simulatePlan);
}
