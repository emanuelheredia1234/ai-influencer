import { describe, expect, it } from 'vitest';
import { deriveState, summarizeRefunds, type PaymentFacts } from '@/server/providers/payments';

const t = (s: number) => new Date(Date.UTC(2026, 11, 1, 17, 0, s));

function facts(over: Partial<PaymentFacts> = {}): PaymentFacts {
  return { currency: 'usd', livemode: false, refunds: [], disputes: [], ...over };
}

const paidIntent = { id: 'pi_1', status: 'succeeded', amountMinor: 1200, currency: 'usd', hasPaymentError: false };
const paidCharge = { id: 'ch_1', paid: true, status: 'succeeded', createdAt: t(10) };

describe('deriveState', () => {
  it('open checkout with no facts', () => {
    const s = deriveState(facts({ session: { status: 'open', paymentStatus: 'unpaid', amountTotalMinor: 1200, currency: 'usd' } }));
    expect(s).toMatchObject({ status: 'open', amountMinor: 1200, currency: 'USD', feeMinor: null, netMinor: null, refunds: [], disputes: [] });
  });

  it('paid with the fee not reported yet keeps fee and net null', () => {
    const s = deriveState(facts({ intent: paidIntent, charge: paidCharge }));
    expect(s).toMatchObject({ status: 'paid', paidAt: t(10), paymentIntentId: 'pi_1', chargeId: 'ch_1', feeMinor: null, netMinor: null });
  });

  it('paid with the balance transaction reports fee and net', () => {
    const s = deriveState(facts({ intent: paidIntent, charge: paidCharge, balance: { feeMinor: 65, netMinor: 1135 } }));
    expect(s.feeMinor).toBe(65);
    expect(s.netMinor).toBe(1135);
  });

  it('a refund seen before the payment still yields paid with the refund (out of order)', () => {
    // Only the refund is known so far: the intent still looks unpaid in a stale read.
    const early = deriveState(
      facts({
        intent: { ...paidIntent, status: 'requires_payment_method' },
        refunds: [{ id: 're_1', amountMinor: 300, status: 'succeeded', createdAt: t(20) }],
      }),
    );
    expect(early.status).toBe('paid');
    expect(early.refunds).toEqual([{ providerRefundId: 're_1', amountMinor: 300, status: 'succeeded', createdAt: t(20) }]);

    // The payment fact arrives later: the refund is still there.
    const later = deriveState(
      facts({ intent: paidIntent, charge: paidCharge, refunds: [{ id: 're_1', amountMinor: 300, status: 'succeeded', createdAt: t(20) }] }),
    );
    expect(later.status).toBe('paid');
    expect(summarizeRefunds(later)).toEqual({ succeededMinor: 300, pendingMinor: 0, fullyRefunded: false });
  });

  it('the same refund reported twice counts once and the later stage wins whatever the order', () => {
    const rows = [
      { id: 're_1', amountMinor: 300, status: 'succeeded', createdAt: t(20) },
      { id: 're_1', amountMinor: 300, status: 'pending', createdAt: t(20) },
    ];
    for (const refunds of [rows, [...rows].reverse()]) {
      const s = deriveState(facts({ intent: paidIntent, charge: paidCharge, refunds }));
      expect(s.refunds).toHaveLength(1);
      expect(s.refunds[0]!.status).toBe('succeeded');
    }
  });

  it('a failed refund gives the money back and does not count', () => {
    const s = deriveState(facts({ intent: paidIntent, charge: paidCharge, refunds: [{ id: 're_1', amountMinor: 1200, status: 'failed', createdAt: t(20) }] }));
    expect(summarizeRefunds(s)).toEqual({ succeededMinor: 0, pendingMinor: 0, fullyRefunded: false });
  });

  it('requires_action refunds are pending', () => {
    const s = deriveState(facts({ intent: paidIntent, refunds: [{ id: 're_1', amountMinor: 500, status: 'requires_action', createdAt: t(20) }] }));
    expect(s.refunds[0]!.status).toBe('pending');
    expect(summarizeRefunds(s).pendingMinor).toBe(500);
  });

  it('refund totals are capped at the paid amount and a full refund is flagged', () => {
    const s = deriveState(
      facts({
        intent: paidIntent,
        refunds: [
          { id: 're_1', amountMinor: 1000, status: 'succeeded', createdAt: t(20) },
          { id: 're_2', amountMinor: 1000, status: 'succeeded', createdAt: t(21) },
        ],
      }),
    );
    expect(summarizeRefunds(s)).toEqual({ succeededMinor: 1200, pendingMinor: 0, fullyRefunded: true });
  });

  it('a dispute proves payment and a closed dispute never reopens from an older fact', () => {
    const s = deriveState(
      facts({
        disputes: [
          { id: 'du_1', amountMinor: 1200, status: 'lost', createdAt: t(30) },
          { id: 'du_1', amountMinor: 1200, status: 'needs_response', createdAt: t(30) },
        ],
      }),
    );
    expect(s.status).toBe('paid');
    expect(s.disputes).toEqual([{ providerDisputeId: 'du_1', amountMinor: 1200, status: 'lost', createdAt: t(30) }]);
  });

  it('processing: completed checkout awaiting funds, or a processing intent', () => {
    expect(deriveState(facts({ session: { status: 'complete', paymentStatus: 'unpaid', amountTotalMinor: 1200 } })).status).toBe('processing');
    expect(deriveState(facts({ intent: { ...paidIntent, status: 'processing' } })).status).toBe('processing');
  });

  it('failed, expired and cancelled', () => {
    expect(deriveState(facts({ intent: { ...paidIntent, status: 'requires_payment_method', hasPaymentError: true } })).status).toBe('failed');
    expect(deriveState(facts({ intent: { ...paidIntent, status: 'requires_payment_method' } })).status).toBe('open');
    expect(deriveState(facts({ session: { status: 'expired', paymentStatus: 'unpaid', amountTotalMinor: 1200 } })).status).toBe('expired');
    expect(deriveState(facts({ intent: { ...paidIntent, status: 'canceled' } })).status).toBe('cancelled');
  });

  it('a payment beats an expiry seen later (expired session, succeeded intent)', () => {
    const s = deriveState(facts({ session: { status: 'expired', paymentStatus: 'unpaid', amountTotalMinor: 1200 }, intent: paidIntent }));
    expect(s.status).toBe('paid');
  });
  it('repeated dispute facts give the same result in every order (review PAY-4)', () => {
    const rows = [
      { id: 'du_2', amountMinor: 1200, status: 'warning_needs_response', createdAt: t(30) },
      { id: 'du_2', amountMinor: 1200, status: 'needs_response', createdAt: t(30) },
      { id: 'du_2', amountMinor: 1200, status: 'under_review', createdAt: t(30) },
      { id: 'du_2', amountMinor: 1200, status: 'won', createdAt: t(30) },
      { id: 'du_2', amountMinor: 1200, status: 'some_new_status', createdAt: t(30) },
    ];
    const permutations = (xs: typeof rows): (typeof rows)[] =>
      xs.length <= 1 ? [xs] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((rest) => [x, ...rest]));
    const results = new Set(permutations(rows).map((order) => JSON.stringify(deriveState(facts({ intent: paidIntent, disputes: order })).disputes)));
    expect(results.size).toBe(1);
    expect(deriveState(facts({ disputes: rows })).disputes[0]!.status).toBe('won');
    // Lifecycle order without a final stage: under_review beats needs_response beats an inquiry.
    expect(deriveState(facts({ disputes: rows.slice(0, 3).reverse() })).disputes[0]!.status).toBe('under_review');
  });

  it('refund facts with the same rank and different details resolve the same way in any order', () => {
    const a = { id: 're_9', amountMinor: 300, status: 'failed', createdAt: t(40) };
    const b = { id: 're_9', amountMinor: 300, status: 'canceled', createdAt: t(40) };
    expect(deriveState(facts({ intent: paidIntent, refunds: [a, b] })).refunds).toEqual(
      deriveState(facts({ intent: paidIntent, refunds: [b, a] })).refunds,
    );
  });
});
