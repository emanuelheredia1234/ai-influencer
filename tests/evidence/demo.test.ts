import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { aiRequests } from '@/db/schema';
import { getCurrentOfferVersion, listClaims } from '@/server/evidence';
import { listSimulatedPurposes, resolveLlmSelection } from '@/server/providers/llm';
import { useTestDb } from '../helpers/db';
import { importPlanner, setupEvidence } from './helpers';

describe('evidence: the demo runs on simulators (I3)', () => {
  useTestDb({ postgres: true });

  it('registers both purposes and a demo workspace extracts the Monday Map offer with no keys', async () => {
    const { ctx, drain } = await setupEvidence({ isDemo: true, name: 'Demo studio' });
    expect(listSimulatedPurposes()).toEqual(expect.arrayContaining(['evidence.offer', 'evidence.claims']));
    process.env.ANTHROPIC_API_KEY = 'sk-should-not-be-used';
    try {
      expect((await resolveLlmSelection(ctx)).provider).toBe('simulator');
      const { product } = await importPlanner(ctx, drain);
      expect(product.isDemo).toBe(true);
      const offer = await getCurrentOfferVersion(ctx, product.id);
      expect(offer).toMatchObject({ title: 'Monday Map', edition: '2', priceMinor: 1200, currency: 'USD' });
      expect((await listClaims(ctx, product.id)).map((c) => c.disposition)).toEqual(['use', 'show_example', 'remove', 'rewrite']);
      const calls = await withSystem((tx) => tx.select().from(aiRequests).where(eq(aiRequests.workspaceId, ctx.workspaceId)));
      expect(calls.length).toBe(2);
      expect(calls.every((c) => c.provider === 'simulator' && c.costMicros === 0)).toBe(true);
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });
});
