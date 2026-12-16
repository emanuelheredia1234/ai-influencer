import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { aiRequests, assets, requestEvidence } from '@/db/schema';
import { ForbiddenError } from '@/lib/errors';
import { importRequests, listThemes, NOT_PERMITTED_TEXT, proposeConcept } from '@/server/creation';
import { getProduct } from '@/server/evidence';
import { useTestDb } from '../helpers/db';
import { asRole } from '../helpers/factories';
import { importPaint, PAINT_REQUESTS, setupCreation } from './helpers';

describe('creation: requests and themes (N1, N2, N6)', () => {
  useTestDb({ postgres: true });

  it('stores requests with names and contact details removed, and the original only by opt-in', async () => {
    const { ctx } = await setupCreation();
    const result = await importPaint(ctx);
    expect(result).toMatchObject({ imported: 6, duplicates: 0, notPermitted: 1, originalsAssetId: null });
    expect(result.removed.email).toBeGreaterThanOrEqual(1);
    expect(result.removed.phone).toBeGreaterThanOrEqual(2);
    expect(result.removed.name).toBeGreaterThanOrEqual(3);

    const rows = await withSystem((tx) => tx.select().from(requestEvidence).where(eq(requestEvidence.workspaceId, ctx.workspaceId)));
    const all = JSON.stringify(rows);
    for (const leaked of ['Maria', 'Lopez', 'maria.lopez@example.com', '201-3344', 'Tom', 'Priya', '7946']) expect(all).not.toContain(leaked);
    const notPermitted = rows.filter((r) => !r.permitted);
    expect(notPermitted).toHaveLength(1);
    expect(notPermitted[0]!.text.startsWith(NOT_PERMITTED_TEXT)).toBe(true);
    // No original was kept.
    const kept = await withSystem((tx) => tx.select().from(assets).where(eq(assets.workspaceId, ctx.workspaceId)));
    expect(kept).toHaveLength(0);

    // A retry of the same import adds nothing.
    const again = await importPaint(ctx);
    expect(again).toMatchObject({ imported: 0, duplicates: 6 });
  });

  it('keeps originals only when the owner opts in, as a private file', async () => {
    const { ctx } = await setupCreation();
    await expect(importRequests(asRole(ctx, 'editor'), { items: PAINT_REQUESTS.slice(0, 1), keepOriginals: true })).rejects.toBeInstanceOf(ForbiddenError);
    const result = await importPaint(ctx, { keepOriginals: true });
    expect(result.originalsAssetId).toBeTruthy();
    const [asset] = await withSystem((tx) => tx.select().from(assets).where(eq(assets.id, result.originalsAssetId!)));
    expect(asset).toMatchObject({ publicOk: false, kind: 'source_file' });
  });

  it('groups permitted requests by task and keeps every evidence link', async () => {
    const { ctx } = await setupCreation();
    const result = await importPaint(ctx);
    expect(result.grouping).toMatchObject({ themesCreated: 2, linked: 5, unassigned: 0 });

    const themes = await listThemes(ctx);
    expect(themes.map((t) => [t.theme.task, t.requestCount])).toEqual([
      ['Estimate how much paint a room needs', 4],
      ['Price a painting job for a client', 1],
    ]);
    const estimate = themes[0]!;
    // Each theme links to its evidence rows; the not-permitted request is in none.
    const ids = new Set(themes.flatMap((t) => t.evidence.map((e) => e.id)));
    const rows = await withSystem((tx) => tx.select().from(requestEvidence).where(eq(requestEvidence.workspaceId, ctx.workspaceId)));
    for (const row of rows) {
      if (row.permitted) expect(ids.has(row.id)).toBe(true);
      else expect(row.themeId).toBeNull();
    }
    expect(estimate.evidence.every((e) => rows.find((r) => r.id === e.id)?.themeId === estimate.theme.id)).toBe(true);
    expect(estimate.evidence.map((e) => e.sourceLabel)).toContain('Support inbox');

    // The model saw only redacted, permitted text: one logged call, no prompt stored.
    const calls = await withSystem((tx) => tx.select().from(aiRequests).where(eq(aiRequests.workspaceId, ctx.workspaceId)));
    expect(calls.map((c) => c.purpose)).toEqual(['creation.themes']);

    // New requests for the same task extend the theme instead of adding another.
    await importRequests(ctx, { items: [{ text: 'How much paint for a hallway with three doors?', permitted: true, sourceLabel: 'Email' }] });
    const after = await listThemes(ctx);
    expect(after.find((t) => t.theme.id === estimate.theme.id)!.requestCount).toBe(5);
    expect(after).toHaveLength(2);
  });

  it('proposes the unvalidated concept card from a theme (N6)', async () => {
    const { ctx } = await setupCreation();
    await importPaint(ctx);
    const [theme] = await listThemes(ctx);
    const concept = await proposeConcept(asRole(ctx, 'editor'), { themeId: theme!.theme.id });
    expect(concept).toMatchObject({
      validation: 'unvalidated',
      stage: 'choose',
      sampleQuestionIsHypothetical: true,
      alternatives: [],
      termsReviewed: false,
      deliveryReviewed: false,
    });
    expect(concept.problem).toMatch(/how much paint/i);
    expect(concept.sampleDescription).toMatch(/blank room worksheet with clearly labeled quantities/);
    expect(concept.decisionRule).toMatch(/at least 5/);
    const product = await getProduct(ctx, concept.productId);
    expect(product).toMatchObject({ name: 'Paint estimating worksheet', mode: 'creation', kind: 'concept', status: 'draft' });

    // Proposing again for the same theme returns the same concept.
    const again = await proposeConcept(ctx, { themeId: theme!.theme.id });
    expect(again.id).toBe(concept.id);
    const [chosen] = await listThemes(ctx);
    expect(chosen!.theme).toMatchObject({ status: 'chosen', productId: concept.productId });
    await expect(proposeConcept(asRole(ctx, 'viewer'), { themeId: theme!.theme.id })).rejects.toBeInstanceOf(ForbiddenError);
  });
});
