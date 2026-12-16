/**
 * The Monday Map figures (M5, B2, B4, B5, X3, H1) reproduced exactly by the pure functions,
 * from their inputs, plus blanks for missing data and the X1 step reading.
 */
import { describe, expect, it } from 'vitest';
import { formatMoney } from '@/lib/money';
import {
  breakEven,
  budgetTiles,
  cohortReadings,
  compareApproaches,
  compareLeaders,
  contributionOf,
  diagnoseFunnel,
  isPartial,
  linkedShare,
  partsOfPostings,
  percentText,
  presenterContribution,
  rateOf,
  reconcileToHeadline,
  roundMinor,
  sumKnown,
  weakestLabel,
} from '@/server/measurement/calc';

const usd = (minor: number | null) => (minor === null ? '—' : formatMoney(minor, 'USD'));

describe('M5 contribution and reconciliation', () => {
  const tour = contributionOf({
    salesMinor: 6 * 1200,
    refundsMinor: 1200,
    feesMinor: 6 * 65,
    productionMinor: 1500,
  });
  const worked = contributionOf({
    salesMinor: 10 * 1200,
    refundsMinor: 0,
    feesMinor: 10 * 65,
    productionMinor: 1500,
  });
  const unlinked = 2 * (1200 - 65);

  it('product tour $41.10, worked example $98.50, unlinked $22.70', () => {
    expect(usd(tour)).toBe('$41.10');
    expect(usd(worked)).toBe('$98.50');
    expect(usd(unlinked)).toBe('$22.70');
  });

  it('41.10 + 98.50 + 22.70 − 30 = 132.30, exactly', () => {
    const rec = reconcileToHeadline({
      approaches: [
        { key: 'product_tour', contributionMinor: tour },
        { key: 'worked_example', contributionMinor: worked },
      ],
      unlinkedMinor: unlinked,
      profileMinor: 0,
      unassignedProductionMinor: 0,
      sharedMinor: -3000,
      otherMinor: 0,
    });
    expect(rec.approachesMinor).toBe(13960);
    expect(rec.headlineMinor).toBe(13230);
    expect(usd(rec.headlineMinor)).toBe('$132.30');
  });

  it('B4 ledger postings add up to $132.30 after listed costs', () => {
    const postings = [
      ...Array.from({ length: 18 }, () => ({
        kind: 'sale',
        amountMinor: 1200,
        label: 'observed' as const,
      })),
      { kind: 'refund', amountMinor: -1200, label: 'observed' as const },
      ...Array.from({ length: 18 }, () => ({
        kind: 'processing_fee',
        amountMinor: -65,
        label: 'observed' as const,
      })),
      ...Array.from({ length: 12 }, () => ({
        kind: 'production',
        amountMinor: -250,
        label: 'observed' as const,
      })),
      { kind: 'shared_tools', amountMinor: -3000, label: 'observed' as const },
    ];
    const parts = partsOfPostings(postings);
    expect(parts).toMatchObject({
      salesMinor: 21600,
      refundsMinor: 1200,
      feesMinor: 1170,
      productionMinor: 3000,
      otherMinor: -3000,
      netMinor: 13230,
    });
  });

  it('tiles: 18 paid, 88.9% linked (16 of 18); conversion 2.5% / 6.25% / 4%', () => {
    const share = linkedShare(16, 18);
    expect(share.detail).toBe('16 of 18');
    expect(percentText(share.share)).toBe('88.9%');
    expect(percentText(rateOf(6, 240), 2)).toBe('2.5%');
    expect(percentText(rateOf(10, 160), 2)).toBe('6.25%');
    expect(percentText(rateOf(16, 400), 2)).toBe('4%');
  });
});

describe('B2 budget tiles and B5 break-even', () => {
  it('$99 limit · $30 fixed · $30 for 12 clips · $39 uncommitted', () => {
    const tiles = budgetTiles({
      capMinor: 9900,
      fixedMinor: 3000,
      reservedMinor: 0,
      spentMinor: 12 * 250,
      aiMinor: 0,
    });
    expect(tiles).toEqual({
      capMinor: 9900,
      fixedMinor: 3000,
      workMinor: 3000,
      uncommittedMinor: 3900,
      overMinor: 0,
    });
  });

  it('reserved work counts as committed; going over is reported, never negative', () => {
    expect(
      budgetTiles({
        capMinor: 9900,
        fixedMinor: 3000,
        reservedMinor: 500,
        spentMinor: 3000,
        aiMinor: 1,
      }).uncommittedMinor,
    ).toBe(3399);
    expect(
      budgetTiles({
        capMinor: 1000,
        fixedMinor: 900,
        reservedMinor: 0,
        spentMinor: 200,
        aiMinor: 0,
      }),
    ).toMatchObject({ uncommittedMinor: 0, overMinor: 100 });
  });

  it('$11.35 per order; six sales cover $60; with one full refund seven gross orders cover $72', () => {
    const b = breakEven({
      priceMinor: 1200,
      feeMinor: 65,
      operatingMinor: 6000,
    });
    expect(usd(b.marginPerOrderMinor)).toBe('$11.35');
    expect(b.ordersNeeded).toBe(6);
    expect(usd(b.withRefundTargetMinor)).toBe('$72.00');
    expect(b.ordersNeededWithOneRefund).toBe(7);
  });

  it('no break-even when the fee eats the price', () => {
    expect(breakEven({ priceMinor: 50, feeMinor: 65, operatingMinor: 6000 }).ordersNeeded).toBeNull();
  });
});

describe('X3 readings', () => {
  it('$0.48 per session, $0.53 per visitor, 68% abandonment', () => {
    const r = cohortReadings({
      linkedOrders: 16,
      grossMinor: 16 * 1200,
      sessions: 400,
      visitors: 360,
      starts: 50,
    });
    expect(usd(roundMinor(r.revenuePerSessionMinor))).toBe('$0.48');
    expect(usd(roundMinor(r.revenuePerVisitorMinor))).toBe('$0.53');
    expect(r.startsWithoutPurchase).toBe(34);
    expect(percentText(r.abandonment)).toBe('68%');
  });

  it('blank, not zero, when sessions or starts are unknown', () => {
    const r = cohortReadings({
      linkedOrders: 3,
      grossMinor: 3600,
      sessions: null,
      visitors: null,
      starts: null,
    });
    expect(r).toEqual({
      revenuePerSessionMinor: null,
      revenuePerVisitorMinor: null,
      abandonment: null,
      startsWithoutPurchase: null,
    });
    expect(usd(roundMinor(r.revenuePerSessionMinor))).toBe('—');
  });
});

describe('H1 presenter comparison', () => {
  const rows = [
    {
      key: 'expert',
      contributionMinor: presenterContribution({
        orders: 34,
        priceMinor: 1200,
        feeMinor: 65,
        mediaCostMinor: 18500,
      }),
    },
    {
      key: 'friend',
      contributionMinor: presenterContribution({
        orders: 21,
        priceMinor: 1200,
        feeMinor: 65,
        mediaCostMinor: 2500,
      }),
    },
    {
      key: 'motivator',
      contributionMinor: presenterContribution({
        orders: 12,
        priceMinor: 1200,
        feeMinor: 65,
        mediaCostMinor: 3000,
      }),
    },
  ];

  it('$200.90 / $213.35 / $106.20', () => {
    expect(rows.map((r) => usd(r.contributionMinor))).toEqual(['$200.90', '$213.35', '$106.20']);
  });

  it('the $12.45 gap is narrow and calls for another comparison', () => {
    const leaders = compareLeaders(rows)!;
    expect(leaders).toMatchObject({
      leaderKey: 'friend',
      runnerUpKey: 'expert',
      narrow: true,
    });
    expect(usd(leaders.gapMinor)).toBe('$12.45');
    expect(compareLeaders([rows[0]!, { key: 'x', contributionMinor: 10000 }])!.narrow).toBe(false);
    expect(compareLeaders([rows[0]!, { key: 'y', contributionMinor: null }])).toBeNull();
  });
});

describe('blanks and labels', () => {
  it('unknown stays unknown', () => {
    expect(rateOf(5, 0)).toBeNull();
    expect(rateOf(null, 10)).toBeNull();
    expect(sumKnown([null, undefined])).toBeNull();
    expect(sumKnown([null, 3, 4])).toBe(7);
    expect(isPartial([null, 3])).toBe(true);
    expect(isPartial([null, null])).toBe(false);
    expect(percentText(null)).toBe('—');
    expect(weakestLabel(['observed', 'modeled', 'self_reported'])).toBe('modeled');
    expect(weakestLabel([])).toBe('unknown');
  });
});

describe('X1 earliest broken step', () => {
  const monday = {
    views: 24000,
    clicks: 500,
    sessions: 400,
    starts: 50,
    paid: 16,
    grossMinor: 19200,
    contributionMinor: 13960,
  };

  it('the Monday Map funnel has no broken step', () => {
    const { steps, earliest } = diagnoseFunnel(monday, {
      salesObservable: true,
    });
    expect(earliest).toBeNull();
    expect(steps.map((s) => s.state)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok']);
  });

  it('names the earliest weak step, not a later one', () => {
    const { earliest } = diagnoseFunnel({ ...monday, sessions: 150, starts: 2, paid: 0 }, { salesObservable: true });
    expect(earliest?.key).toBe('clicks_sessions');
    expect(earliest?.nextTest).toBe('Fix the path before changing the offer');
  });

  it('does not judge sales-based steps when the sale is not observable', () => {
    const { steps } = diagnoseFunnel(monday, { salesObservable: false });
    expect(steps.filter((s) => s.state === 'not_observed').map((s) => s.key)).toEqual(['starts_paid', 'sales_margin']);
  });

  it('unknown views leave the first step unknown, not broken', () => {
    expect(diagnoseFunnel({ ...monday, views: null }, { salesObservable: true }).steps[0]!.state).toBe('unknown');
  });
});

describe('approach comparison states uncertainty', () => {
  it('worked example leads, but 16 orders cannot rule out chance', () => {
    const verdict = compareApproaches([
      {
        key: 'product_tour',
        label: 'Product tour',
        sessions: 240,
        paid: 6,
        contributionMinor: 4110,
      },
      {
        key: 'worked_example',
        label: 'Worked example',
        sessions: 160,
        paid: 10,
        contributionMinor: 9850,
      },
    ])!;
    expect(verdict.better.key).toBe('worked_example');
    expect(verdict.betterRate).toBe(0.0625);
    expect(verdict.otherRate).toBe(0.025);
    expect(verdict.totalOrders).toBe(16);
    expect(verdict.couldBeChance).toBe(true);
    expect(verdict.ci95![0]).toBeLessThan(verdict.ci95![1]);
  });

  it('needs two approaches with sessions', () => {
    expect(
      compareApproaches([
        {
          key: 'a',
          label: 'A',
          sessions: null,
          paid: 3,
          contributionMinor: 100,
        },
      ]),
    ).toBeNull();
  });
});
