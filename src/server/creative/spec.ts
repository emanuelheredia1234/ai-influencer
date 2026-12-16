/**
 * Script revision → VideoSpec, shared by renders, quality checks and scene stills. Reads the
 * sample images (outside any transaction) and adds the disclosure, the presenter plate and the
 * offer card. Only assets the gates allowed reach this point; it re-checks `publicOk` anyway.
 */
import { and, eq } from 'drizzle-orm';
import { campaigns, creatives } from '@/db/schema';
import { BlockedError, NotFoundError } from '@/lib/errors';
import { readAsset, type Ctx } from '@/server/core';
import { getOfferVersion, getProduct, priceLabel } from '@/server/evidence';
import { specFromStoryboard, type VideoSpec } from '@/server/providers/video';
import { getPresenterVersion } from './presenters';
import { FICTIONAL_BADGE, type Campaign, type Creative, type ScriptRevision } from './types';

export interface RevisionSpec {
  spec: VideoSpec;
  creative: Creative;
  campaign: Campaign;
  productName: string;
  /** Asset ids whose images were missing or not public (placeholder mode only). */
  missing: string[];
}

export async function specForRevision(
  ctx: Ctx,
  revision: ScriptRevision,
  opts: { missingImages?: 'error' | 'placeholder'; purpose?: string } = {},
): Promise<RevisionSpec> {
  const [row] = await ctx.db((tx) =>
    tx
      .select({ creative: creatives, campaign: campaigns })
      .from(creatives)
      .innerJoin(campaigns, eq(campaigns.id, creatives.campaignId))
      .where(and(eq(creatives.workspaceId, ctx.workspaceId), eq(creatives.id, revision.creativeId)))
      .limit(1),
  );
  if (!row) throw new NotFoundError('Creative');
  const product = await getProduct(ctx, row.campaign.productId);
  const offer = revision.offerVersionId ? await getOfferVersion(ctx, revision.offerVersionId) : null;
  const pvId = row.creative.presenterVersionId ?? row.campaign.presenterVersionId;
  const pv = pvId ? await getPresenterVersion(ctx, pvId) : null;

  const images = new Map<string, Uint8Array>();
  const missing: string[] = [];
  for (const scene of revision.storyboard) {
    const id = scene.visual.assetId;
    if (!id || images.has(id) || missing.includes(id)) continue;
    try {
      const { asset, bytes } = await readAsset(ctx, id, { purpose: opts.purpose ?? 'render' });
      if (!asset.publicOk) {
        if (opts.missingImages === 'placeholder') {
          missing.push(id);
          continue;
        }
        throw new BlockedError('asset_not_public', `Scene ${scene.id} shows a file that is not approved for public renders.`, { assetId: id });
      }
      images.set(id, bytes);
    } catch (error) {
      if (opts.missingImages !== 'placeholder') throw error;
      missing.push(id);
    }
  }

  const showPrice = offer && !offer.priceCopySuppressed && offer.priceMinor !== null;
  const crossfade = pv?.version.renderingSettings.crossfadeMs;
  const spec = specFromStoryboard(revision.storyboard, {
    disclosureLabel: revision.disclosureText,
    productName: product?.name ?? offer?.title ?? undefined,
    presenter: pv ? { name: pv.presenter.name, badge: FICTIONAL_BADGE } : undefined,
    images,
    missingImages: opts.missingImages ?? 'error',
    offer: {
      ...(showPrice ? { priceLabel: priceLabel(offer.priceMinor!, offer.currency) } : {}),
      ...(revision.ctaText ? { ctaLabel: revision.ctaText.slice(0, 60) } : {}),
      note: 'Link in the post',
    },
    ...(typeof crossfade === 'number' && Number.isInteger(crossfade) && crossfade >= 0 && crossfade <= 2000 ? { crossfadeMs: crossfade } : {}),
  });
  return { spec, creative: row.creative, campaign: row.campaign, productName: product?.name ?? '', missing };
}
