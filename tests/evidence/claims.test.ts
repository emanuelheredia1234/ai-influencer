import { describe, expect, it } from 'vitest';
import { ForbiddenError, ValidationError } from '@/lib/errors';
import { activeHolds, setDependencies } from '@/server/core';
import {
  approveOfferVersion,
  classifyClaim,
  decideClaim,
  getCurrentOfferVersion,
  isClaimUsable,
  listClaims,
  listUsableClaims,
} from '@/server/evidence';
import { buildOfferFields } from '@/server/evidence/offers';
import type { OfferExtraction } from '@/server/evidence/extraction';
import { useTestDb } from '../helpers/db';
import { asRole } from '../helpers/factories';
import { createTestCampaign, createTestCreative, createTestScriptRevision } from '../helpers/records';
import { importPlanner, setupEvidence } from './helpers';

describe('evidence: offer and claim register (E2, E5)', () => {
  useTestDb({ postgres: true });

  it('builds the Monday Map offer with evidence locators and audience hypotheses', async () => {
    const { ctx, drain, imported } = await (async () => {
      const s = await setupEvidence();
      const r = await importPlanner(s.ctx, s.drain);
      return { ...s, ...r };
    })();
    const offer = await getCurrentOfferVersion(ctx, imported.source.productId);
    expect(offer).toMatchObject({
      status: 'draft',
      title: 'Monday Map',
      edition: '2',
      priceMinor: 1200,
      currency: 'USD',
      task: 'Plan dinners and errands for the whole week on one page.',
      priceCopySuppressed: false,
    });
    expect(offer!.contents).toContain('1 weekly grid');
    expect(offer!.renewalTerms).toMatch(/One-time/);
    expect(offer!.audience.length).toBeGreaterThan(0);
    expect(offer!.audience.every((a) => a.isHypothesis)).toBe(true);
    expect(offer!.fieldEvidence.price).toEqual({ sourceVersionId: imported.version.id, locator: { page: 1, line: 5 }, excerpt: '$12' });
    expect(offer!.fieldEvidence.edition?.locator).toEqual({ page: 1, line: 1 });
    expect(offer!.fieldEvidence.allowedPreview?.locator.page).toBe(4);
    // No sample page is public until the owner grants it.
    expect(offer!.allowedPreview.pages).toEqual([]);
    await drain();
  });

  it('produces the E5 register with code-decided dispositions', async () => {
    const { ctx, drain } = await setupEvidence();
    const { product, imported } = await importPlanner(ctx, drain);
    const claims = await listClaims(ctx, product.id);
    const by = Object.fromEntries(claims.map((c) => [c.statement, c]));
    expect(Object.keys(by)).toEqual([
      'A six-page printable planner.',
      'Plan meals and errands together.',
      'Save five hours every week.',
      'I use this every Sunday.',
    ]);
    expect(by['A six-page printable planner.']).toMatchObject({ kind: 'content', disposition: 'use', dispositionNote: 'Use with the edition 2 offer.', evidenceStatus: 'supported' });
    expect(by['A six-page printable planner.']!.evidence.map((e) => e.locator)).toEqual([{ page: 1, line: 6 }, { page: 1, line: 1 }]);
    expect(by['Plan meals and errands together.']).toMatchObject({ kind: 'feature', disposition: 'show_example', dispositionNote: 'Show the example on page 4.' });
    expect(by['Plan meals and errands together.']!.evidence[0]).toMatchObject({ sourceVersionId: imported.version.id, locator: { page: 4, line: 3 } });
    expect(by['Save five hours every week.']).toMatchObject({ kind: 'outcome', disposition: 'remove', evidenceStatus: 'unsupported' });
    expect(by['Save five hours every week.']!.dispositionNote).toContain('No customer or study evidence');
    expect(by['Save five hours every week.']!.dispositionNote).toContain('Show the layout instead');
    expect(by['I use this every Sunday.']).toMatchObject({ kind: 'personal_experience', disposition: 'rewrite' });
    expect(by['I use this every Sunday.']!.dispositionNote).toContain('fictional presenter has no personal history');
    expect(by['I use this every Sunday.']!.rewriteText).toMatch(/Sunday planning session/);
    expect(claims.every((c) => c.reviewStatus === 'proposed' && !c.usable)).toBe(true);
  });

  it('only the owner decides; removed statements cannot be approved; usable means approved', async () => {
    const { ctx, drain } = await setupEvidence();
    const { product } = await importPlanner(ctx, drain);
    const claims = await listClaims(ctx, product.id);
    const id = (s: string) => claims.find((c) => c.statement === s)!.id;

    await expect(decideClaim(asRole(ctx, 'editor'), id('A six-page printable planner.'), { action: 'approve' })).rejects.toThrow(ForbiddenError);
    await expect(decideClaim(ctx, id('Save five hours every week.'), { action: 'approve' })).rejects.toThrow(ValidationError);

    await decideClaim(ctx, id('A six-page printable planner.'), { action: 'approve' });
    await decideClaim(ctx, id('Plan meals and errands together.'), { action: 'approve' });
    await decideClaim(ctx, id('I use this every Sunday.'), { action: 'approve', rewriteText: 'Watch a Sunday session fill the week.' });
    await decideClaim(ctx, id('Save five hours every week.'), { action: 'reject' });

    const usable = await listUsableClaims(ctx, product.id);
    expect(usable.map((c) => c.statement).sort()).toEqual(['A six-page printable planner.', 'I use this every Sunday.', 'Plan meals and errands together.']);
    expect(usable.find((c) => c.kind === 'personal_experience')!.rewriteText).toBe('Watch a Sunday session fill the week.');
  });

  it('rejecting or restricting a claim holds only the drafts that use it', async () => {
    const { ctx, drain } = await setupEvidence();
    const { product } = await importPlanner(ctx, drain);
    const claims = await listClaims(ctx, product.id);
    const planner = claims.find((c) => c.kind === 'content')!;
    const meals = claims.find((c) => c.kind === 'feature')!;
    const campaign = await createTestCampaign(ctx, product.id);
    const uses = await createTestScriptRevision(ctx, await createTestCreative(ctx, campaign), 'draft');
    const other = await createTestScriptRevision(ctx, await createTestCreative(ctx, campaign), 'draft');
    await setDependencies(ctx, { dependentType: 'script_revision', dependentId: uses }, [{ type: 'claim', id: planner.id }]);
    await setDependencies(ctx, { dependentType: 'script_revision', dependentId: other }, [{ type: 'claim', id: meals.id }]);

    await decideClaim(ctx, planner.id, { action: 'restrict', note: 'Only on the product page.' });
    expect((await activeHolds(ctx, 'script_revision', uses)).map((h) => h.reasonCode)).toEqual(['claim_rejected']);
    expect(await activeHolds(ctx, 'script_revision', other)).toEqual([]);
  });

  it('classification rules hold for testimonials and outcome claims with customer evidence', () => {
    const base = { fictionalPresenter: true, priceSuppressed: false, suggested: 'use' as const, suggestedNote: null, rewriteText: null, productName: 'Monday Map' };
    expect(classifyClaim({ ...base, kind: 'testimonial', evidence: { roles: ['file'] }, verifiedTestimonial: false })).toMatchObject({ disposition: 'remove', reviewStatus: 'rejected' });
    expect(classifyClaim({ ...base, kind: 'testimonial', evidence: { roles: [] }, verifiedTestimonial: true })).toMatchObject({ disposition: 'needs_review' });
    expect(classifyClaim({ ...base, kind: 'outcome', evidence: { roles: ['file'] }, verifiedTestimonial: false })).toMatchObject({ disposition: 'remove' });
    expect(classifyClaim({ ...base, kind: 'outcome', evidence: { roles: ['supporting'] }, verifiedTestimonial: false })).toMatchObject({ disposition: 'needs_review' });
    expect(classifyClaim({ ...base, kind: 'price', evidence: { roles: ['file'] }, verifiedTestimonial: false, priceSuppressed: true })).toMatchObject({ evidenceStatus: 'conflict' });
    expect(isClaimUsable({ reviewStatus: 'approved', disposition: 'rewrite', evidenceStatus: 'supported', rewriteText: null })).toBe(false);
    expect(isClaimUsable({ reviewStatus: 'approved', disposition: 'use', evidenceStatus: 'stale', rewriteText: null })).toBe(false);
    expect(isClaimUsable({ reviewStatus: 'restricted', disposition: 'use', evidenceStatus: 'supported', rewriteText: null })).toBe(false);
    expect(isClaimUsable({ reviewStatus: 'approved', disposition: 'show_example', evidenceStatus: 'supported', rewriteText: null })).toBe(true);
  });

  it('drops any field whose locator does not exist or whose excerpt is not in the segment', () => {
    const index = new Map([['sv_1', [{ locator: { page: 1, line: 1 }, text: 'Monday Map\nEdition 2' }, { locator: { page: 2, line: 3 }, text: 'Price: $12 one time' }]]]);
    const ev = (page: number, line: number, excerpt: string, id = 'sv_1') => [{ sourceVersionId: id, locator: { page, line }, excerpt }];
    const answer: OfferExtraction = {
      title: { value: 'Monday Map', evidence: ev(1, 1, 'Monday Map') },
      edition: { value: '3', evidence: ev(1, 1, 'Edition 3') }, // excerpt not in the text
      summary: 'Planner',
      audience: { value: [{ text: 'Parents', isHypothesis: false }], evidence: [] },
      task: { value: 'Plan meals', evidence: ev(9, 1, 'Plan meals') }, // no such locator
      contents: { value: ['grid'], evidence: ev(1, 1, 'Monday', 'sv_other') }, // unknown version
      price: { value: { amountMinor: 1200, currency: 'USD' }, evidence: ev(2, 3, '$12') },
      renewalTerms: { value: null, evidence: [] },
      objections: { value: ['Too simple?'], evidence: [] },
      brandVoice: { value: 'Calm', evidence: [] },
      checkoutUrl: { value: 'javascript:alert(1)', evidence: ev(2, 3, 'Price') },
      allowedPreview: { value: null, evidence: [] },
    };
    const fields = buildOfferFields({ name: 'Fallback' }, answer, index, [], { grantedPages: [4], defaultCurrency: 'USD' });
    expect(fields.title).toBe('Monday Map');
    expect(fields.edition).toBeNull();
    expect(fields.task).toBe('');
    expect(fields.contents).toEqual([]);
    expect(fields.priceMinor).toBe(1200);
    expect(fields.fieldEvidence.price?.locator).toEqual({ page: 2, line: 3 });
    expect(fields.checkoutUrl).toBeNull();
    expect(fields.audience).toEqual([{ text: 'Parents', isHypothesis: true }]);
    expect(fields.objections).toEqual(['Too simple?']);
    expect(fields.allowedPreview.pages).toEqual([4]);
    expect(Object.keys(fields.fieldEvidence).sort()).toEqual(['price', 'title']);
  });

  it('the owner approves the offer; an editor cannot', async () => {
    const { ctx, drain } = await setupEvidence();
    const { product } = await importPlanner(ctx, drain);
    const offer = (await getCurrentOfferVersion(ctx, product.id))!;
    await expect(approveOfferVersion(asRole(ctx, 'editor'), offer.id)).rejects.toThrow(ForbiddenError);
    const approved = await approveOfferVersion(ctx, offer.id);
    expect(approved.status).toBe('approved');
    expect((await getCurrentOfferVersion(ctx, product.id))!.id).toBe(offer.id);
  });
});
