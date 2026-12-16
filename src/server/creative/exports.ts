/**
 * Export package (REQUIREMENTS C3, D1, release 02): a zip with the vertical video, the editable
 * script, captions (SRT and VTT), the thumbnail, the caption copy, the approved source
 * references with page locators, the placement-specific call to action and link, and a posting
 * checklist. Built only from an approved render whose script approval still applies. Stored as
 * a private asset; owners and editors download it.
 */
import { and, eq } from 'drizzle-orm';
import { campaigns, creatives } from '@/db/schema';
import { BlockedError, NotFoundError } from '@/lib/errors';
import { appUrl } from '@/lib/env';
import { formatDateTime } from '@/lib/time';
import { assertNotHeld, assertNotPaused, createAsset, enqueueJob, getAsset, logActivity, readAsset, requireRole, type Asset, type Ctx } from '@/server/core';
import { describeLocator, getClaim, getProduct, getSource, getSourceVersion } from '@/server/evidence';
import { zipBuffer, type ZipEntry } from '@/server/media';
import { listLinks } from '@/server/traffic';
import { readExportAssets } from './external-reads';
import { getQualityReview } from './quality';
import { getRender, latestApprovedRender } from './renders';
import { getScriptRevision, latestApprovedRevision } from './scripts';
import { ANGLE_LABEL, assertCampaignOpen, SUBJECT } from './types';

export interface ExportManifest {
  creativeId: string;
  campaignId: string;
  renderId: string;
  scriptRevisionId: string;
  renderHash: string;
  simulated: boolean;
  entries: string[];
  links: { slug: string; url: string; channel: string | null; placement: string }[];
  builtAt: string;
}

export interface ExportPackage {
  asset: Asset;
  manifest: ExportManifest;
}

/**
 * Queue the export of a creative's approved render. Refused (`not_approved`) when there is no
 * approved render, or when the script it was made from is no longer approved.
 */
export async function buildExport(ctx: Ctx, creativeId: string, opts: { rebuild?: boolean } = {}): Promise<{ jobId: string; renderId: string; created: boolean }> {
  requireRole(ctx, 'editor');
  await assertNotPaused(ctx, 'marketing');
  const approved = await latestApprovedRender(ctx, creativeId);
  if (!approved) throw new BlockedError('not_approved', 'There is no approved render of this creative yet. Approve a render after its quality review.');
  const script = await latestApprovedRevision(ctx, creativeId);
  if (!script || script.id !== approved.render.scriptRevisionId) {
    throw new BlockedError('not_approved', 'The script of the approved render is no longer approved. Approve the current script and render it again.');
  }
  await assertNotHeld(ctx, SUBJECT.creative, creativeId);
  await assertNotHeld(ctx, SUBJECT.scriptRevision, script.id);
  const [row] = await ctx.db((tx) =>
    tx
      .select({ campaignId: creatives.campaignId, productId: campaigns.productId, code: campaigns.code, status: campaigns.status })
      .from(creatives)
      .innerJoin(campaigns, eq(campaigns.id, creatives.campaignId))
      .where(and(eq(creatives.workspaceId, ctx.workspaceId), eq(creatives.id, creativeId)))
      .limit(1),
  );
  if (row) assertCampaignOpen(row, 'build an export package');
  const { job, created } = await enqueueJob(ctx, {
    type: 'export.build',
    taskKey: opts.rebuild ? `export:${approved.render.id}:${ctx.now().getTime()}` : `export:${approved.render.id}`,
    payload: { creativeId, renderId: approved.render.id, campaignId: row?.campaignId ?? null, productId: row?.productId ?? null },
    subject: { type: SUBJECT.creative, id: creativeId },
  });
  return { jobId: job.id, renderId: approved.render.id, created };
}

function sanitizeLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').trim();
}

/** Job `export.build`. */
export async function runExportBuild(ctx: Ctx, payload: { creativeId: string; renderId: string }): Promise<ExportPackage> {
  const render = await getRender(ctx, payload.renderId);
  if (!render || render.creativeId !== payload.creativeId) throw new NotFoundError('Render');
  const approved = await latestApprovedRender(ctx, payload.creativeId);
  if (!approved || approved.render.id !== render.id) {
    throw new BlockedError('not_approved', 'This render is no longer the approved one. Export the current approved render.');
  }
  const revision = await getScriptRevision(ctx, render.scriptRevisionId);
  if (!revision) throw new NotFoundError('Script revision');
  const [row] = await ctx.db((tx) =>
    tx
      .select({ creative: creatives, campaign: campaigns })
      .from(creatives)
      .innerJoin(campaigns, eq(campaigns.id, creatives.campaignId))
      .where(and(eq(creatives.workspaceId, ctx.workspaceId), eq(creatives.id, payload.creativeId)))
      .limit(1),
  );
  if (!row) throw new NotFoundError('Creative');
  const { creative, campaign } = row;
  const product = await getProduct(ctx, campaign.productId);
  const tz = ctx.workspace.settings.timezone;
  const base = `${campaign.code}-${creative.code}`;

  const read = async (id: string | null) => (id ? (await readAsset(ctx, id, { purpose: 'export' })).bytes : null);
  const video = await read(render.videoAssetId);
  const thumb = await read(render.thumbnailAssetId);
  const srt = await read(render.captionsSrtAssetId);
  const vtt = await read(render.captionsVttAssetId);
  if (!video) throw new NotFoundError('Rendered video');

  // Approved source references with page locators.
  const refs: string[] = [];
  for (const claimId of revision.evidenceClaimIds) {
    const claim = await getClaim(ctx, claimId);
    if (!claim) continue;
    refs.push(`- "${sanitizeLine(claim.disposition === 'rewrite' && claim.rewriteText ? claim.rewriteText : claim.statement)}" (${claim.reviewStatus}, ${claim.disposition})`);
    for (const ev of claim.evidence) {
      const version = await getSourceVersion(ctx, ev.sourceVersionId);
      const source = version ? await getSource(ctx, version.sourceId) : null;
      refs.push(`    ${source?.label ?? 'Source'}${version ? ` (version ${version.versionNo})` : ''}, ${describeLocator(ev.locator)}: "${sanitizeLine(ev.excerpt).slice(0, 200)}"`);
    }
  }
  const samples: string[] = [];
  for (const scene of revision.storyboard) {
    if (!scene.visual.assetId) continue;
    const asset = await getAsset(ctx, scene.visual.assetId);
    samples.push(`- Scene ${scene.id}: ${asset?.label ?? 'sample image'}${asset?.pageNo ? `, page ${asset.pageNo}` : ''} (approved sample)`);
  }

  const links = (await listLinks(ctx, { creativeId: creative.id })).filter((l) => l.status === 'active');
  const origin = appUrl();
  const linkRows = links.map((l) => ({ slug: l.slug, url: `${origin}/go/${l.slug}`, channel: l.channel, placement: l.placement }));
  const cta = [
    `Call to action: ${revision.ctaText || '—'}`,
    '',
    linkRows.length
      ? 'Use one link per placement. Each one is tracked separately:'
      : 'No tracked link exists for this creative yet. Create one under Links before posting, one per clickable placement.',
    ...linkRows.map((l) => `- ${l.channel ?? 'any channel'} / ${l.placement}: ${l.url}`),
  ].join('\n');

  const review = await getQualityReview(ctx, { renderId: render.id });
  const simulated = render.settings.simulated === true;
  const checklist = [
    `# Posting checklist: ${product?.name ?? ''} ${campaign.code} ${creative.code}`,
    '',
    ...(simulated ? ['**SIMULATED PLACEHOLDER CLIP. Do not post this video.**', ''] : []),
    `Disclosure on screen from the first frame: "${revision.disclosureText}"`,
    'Also turn on the platform\'s own disclosure settings: AI-generated content, and branded or promotional content.',
    product?.commercialRelationship === 'affiliate' ? 'Explain the commission in plain language in the caption as well.' : '',
    '',
    '1. Upload video.mp4 as a vertical (9:16) post.',
    '2. Upload captions.srt (or captions.vtt) where the platform accepts caption files.',
    '3. Use thumbnail.png as the cover.',
    '4. Paste caption-copy.txt as the post text.',
    '5. Put the tracked link for this placement where it is clickable (see call-to-action.txt). Shorts descriptions and comments are not clickable: use the channel profile link.',
    '6. Open the link on a phone after posting: price, checkout and download.',
    '7. Record the post ID on the Publish page. Until then this export counts as exported, not published.',
    '',
    'Quality review:',
    ...(review?.checklist ?? []).map((c) => `- [${c.status === 'pass' ? 'x' : c.status === 'na' ? '-' : ' '}] ${c.label}${c.note ? ` (${sanitizeLine(c.note)})` : ''}`),
  ]
    .filter((l, i, all) => l !== '' || all[i - 1] !== '')
    .join('\n');

  const entries: ZipEntry[] = [
    { name: 'video.mp4', bytes: video },
    { name: 'script.txt', bytes: `${ANGLE_LABEL[creative.angle]} ${creative.code}, revision ${revision.revisionNo}\n\n${revision.scriptText}\n` },
    ...(srt ? [{ name: 'captions.srt', bytes: srt }] : []),
    ...(vtt ? [{ name: 'captions.vtt', bytes: vtt }] : []),
    ...(thumb ? [{ name: 'thumbnail.png', bytes: thumb }] : []),
    { name: 'caption-copy.txt', bytes: `${revision.captionCopy}\n` },
    {
      name: 'sources.txt',
      bytes: ['Approved claims and where they come from:', ...(refs.length ? refs : ['- (no claims are stated)']), '', 'Sample material shown:', ...(samples.length ? samples : ['- (none)'])].join('\n') + '\n',
    },
    { name: 'call-to-action.txt', bytes: `${cta}\n` },
    { name: 'posting-checklist.md', bytes: `${checklist}\n` },
  ];
  const manifest: ExportManifest = {
    creativeId: creative.id,
    campaignId: campaign.id,
    renderId: render.id,
    scriptRevisionId: revision.id,
    renderHash: render.renderHash ?? '',
    simulated,
    entries: [...entries.map((e) => e.name), 'manifest.json'],
    links: linkRows,
    builtAt: ctx.now().toISOString(),
  };
  entries.push({
    name: 'manifest.json',
    bytes: JSON.stringify({ ...manifest, product: product?.name ?? null, campaign: campaign.code, creative: creative.code, revision: revision.revisionNo, builtAt: formatDateTime(ctx.now(), tz) }, null, 2),
  });
  const zip = await zipBuffer(entries, { mtime: ctx.now() });
  const asset = await createAsset(ctx, {
    kind: 'export',
    label: `${base}-export.zip`,
    bytes: zip,
    mime: 'application/zip',
    productId: campaign.productId,
    meta: { ...manifest },
  });
  await ctx.db(async (tx) => {
    await tx
      .update(creatives)
      .set({ status: 'exported', updatedAt: ctx.now() })
      .where(and(eq(creatives.workspaceId, ctx.workspaceId), eq(creatives.id, creative.id), eq(creatives.status, 'rendered')));
    await logActivity(ctx, {
      workflow: 'creative',
      action: 'export.built',
      subjectType: SUBJECT.creative,
      subjectId: creative.id,
      campaignId: campaign.id,
      productId: campaign.productId,
      summary: `Built the export package for ${campaign.code} ${creative.code} (${manifest.entries.length} files).`,
      detail: { assetId: asset.id, renderId: render.id, renderHash: render.renderHash },
    });
  });
  return { asset, manifest };
}

function manifestOf(asset: Asset): ExportManifest {
  const m = asset.meta as Partial<ExportManifest>;
  return {
    creativeId: String(m.creativeId ?? ''),
    campaignId: String(m.campaignId ?? ''),
    renderId: String(m.renderId ?? ''),
    scriptRevisionId: String(m.scriptRevisionId ?? ''),
    renderHash: String(m.renderHash ?? ''),
    simulated: m.simulated === true,
    entries: Array.isArray(m.entries) ? m.entries.map(String) : [],
    links: Array.isArray(m.links) ? (m.links as ExportManifest['links']) : [],
    builtAt: String(m.builtAt ?? asset.createdAt.toISOString()),
  };
}

/** One export package by its asset id, or null. Owners and editors only. */
export async function getExport(ctx: Ctx, exportId: string): Promise<ExportPackage | null> {
  requireRole(ctx, 'editor');
  const asset = await getAsset(ctx, exportId);
  if (!asset || asset.kind !== 'export') return null;
  return { asset, manifest: manifestOf(asset) };
}

/** Export packages of a creative, newest first. Owners and editors only. */
export async function listExports(ctx: Ctx, creativeId: string): Promise<ExportPackage[]> {
  requireRole(ctx, 'editor');
  const rows = await readExportAssets(ctx, creativeId);
  return rows.map((asset) => ({ asset, manifest: manifestOf(asset) }));
}
