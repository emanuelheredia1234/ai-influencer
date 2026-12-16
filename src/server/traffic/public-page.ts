/**
 * What the public page /p/<slug> shows (REQUIREMENTS A2, E3, X2). The server decides the
 * version, the price line and whether checkout is offered; the browser only renders it.
 */
import { and, eq } from 'drizzle-orm';
import { withSystem } from '@/db/client';
import { holds, landingPageVersions } from '@/db/schema';
import type { ConsentMode, ConsentState, LandingContent } from '@/db/types';
import { readAssets, readOfferVersion } from './external-reads';
import { attributionPermitted, lookupPage, servedVersion, visitorKeyOf } from './sessions';

export interface PublicLanding {
  workspace: { id: string; name: string; isDemo: boolean; consentMode: ConsentMode };
  page: { id: string; slug: string; productId: string };
  /** `updating`: the page, its version or its offer is held; show the neutral notice. */
  state: 'live' | 'updating';
  version: { id: string; label: string; content: LandingContent } | null;
  /** Set when this visitor is in a running test (exposure is logged by the browser after render). */
  experiment: { id: string; arm: 'control' | 'variant' } | null;
  offerTitle: string | null;
  /** Price to show, or null with `priceNote` saying why not. */
  price: { minor: number; currency: string } | null;
  priceNote: string | null;
  checkoutEnabled: boolean;
  /** Sample images that are approved for the public, in order. */
  sampleAssetIds: string[];
  /** Visitor id that the browser should keep (null: do not keep one). */
  visitorId: string | null;
}

/**
 * Resolve the page a visitor sees. `visitorId` is the visitor cookie (or a fresh id generated
 * by the page); it is only used while measurement is permitted.
 */
export async function loadPublicLanding(slug: string, visitor: { visitorId: string | null; consent: ConsentState }): Promise<PublicLanding | null> {
  const found = await lookupPage(slug);
  if (!found) return null;
  const { page, workspace } = found;
  if (page.status === 'archived' || page.status === 'draft' || !page.currentVersionId) return null;

  const permitted = attributionPermitted(visitor.consent, workspace.consentMode);
  const visitorId = permitted ? visitor.visitorId : null;
  const assigned = servedVersion(page.currentVersionId, permitted ? found.experiment : null, visitorId ? visitorKeyOf(visitorId) : null);

  return withSystem(async (tx) => {
    const [version] = await tx
      .select()
      .from(landingPageVersions)
      .where(and(eq(landingPageVersions.id, assigned.versionId), eq(landingPageVersions.workspaceId, page.workspaceId)))
      .limit(1);
    // The offer of the version served (a page moves to a new offer by publishing a version).
    const offer = await readOfferVersion(tx, page.workspaceId, version?.offerVersionId ?? page.offerVersionId);
    const pageHeld = await tx
      .select({ id: holds.id })
      .from(holds)
      .where(and(eq(holds.workspaceId, page.workspaceId), eq(holds.subjectType, 'landing_page'), eq(holds.subjectId, page.id), eq(holds.status, 'active')))
      .limit(1);

    const updating = page.status === 'on_hold' || pageHeld.length > 0 || !version || version.status === 'on_hold' || version.status === 'retired';
    const base = {
      workspace: { id: workspace.id, name: workspace.name, isDemo: workspace.isDemo, consentMode: workspace.consentMode },
      page: { id: page.id, slug: page.slug, productId: page.productId },
      visitorId,
    };
    if (updating || !version) {
      return {
        ...base,
        state: 'updating' as const,
        version: null,
        experiment: null,
        offerTitle: offer?.title ?? null,
        price: null,
        priceNote: null,
        checkoutEnabled: false,
        sampleAssetIds: [],
      };
    }

    // Price copy: never while suppressed (REQUIREMENTS E3), never while unknown, and only for an
    // approved offer version (commerce sells nothing else: a draft, superseded or held offer
    // would show a stale price and a checkout that is always refused).
    let price: PublicLanding['price'] = null;
    let priceNote: string | null = null;
    const suppressed = !offer || offer.status !== 'approved' || offer.priceCopySuppressed || offer.priceMinor === null;
    if (suppressed) priceNote = 'Price being confirmed';
    else if (version.content.showPrice) price = { minor: offer.priceMinor!, currency: offer.currency };

    const assets = await readAssets(tx, page.workspaceId, version.content.sampleAssetIds);
    const publicIds = new Set(assets.filter((a) => a.publicOk).map((a) => a.id));

    return {
      ...base,
      state: 'live' as const,
      version: { id: version.id, label: version.label, content: version.content },
      experiment: assigned.arm && found.experiment ? { id: found.experiment.id, arm: assigned.arm } : null,
      offerTitle: offer?.title ?? null,
      price,
      priceNote,
      checkoutEnabled: !suppressed,
      sampleAssetIds: version.content.sampleAssetIds.filter((id) => publicIds.has(id)),
    };
  });
}

/** Whether a public sample image may be served for this page (approved and shown on a version of it). */
export async function pageMayShowAsset(slug: string, assetId: string): Promise<{ workspaceId: string } | null> {
  const found = await lookupPage(slug);
  if (!found) return null;
  return withSystem(async (tx) => {
    const versions = await tx
      .select({ content: landingPageVersions.content })
      .from(landingPageVersions)
      .where(and(eq(landingPageVersions.landingPageId, found.page.id), eq(landingPageVersions.workspaceId, found.page.workspaceId)));
    if (!versions.some((v) => v.content.sampleAssetIds.includes(assetId))) return null;
    const [asset] = await readAssets(tx, found.page.workspaceId, [assetId]);
    return asset?.publicOk ? { workspaceId: found.page.workspaceId } : null;
  });
}
