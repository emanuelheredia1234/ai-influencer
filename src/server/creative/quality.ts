/**
 * Quality review of a render (REQUIREMENTS C4, W1 Quality): automated checks plus the human
 * items of C4. The owner can approve a render only once every item passed.
 *
 * Automated: duration, vertical resolution, an audio track, the disclosure on the first frame
 * (probed on a still of scene 1 drawn from the exact spec the video was made from), caption
 * timing within the video, text that fits the safe area, a reachable tracked destination, and
 * a real (not simulated) render.
 */
import { and, desc, eq } from 'drizzle-orm';
import { qualityReviews, renders } from '@/db/schema';
import type { ChecklistItem } from '@/db/types';
import { NotFoundError, ValidationError, errorMessage } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { actorLabel, logActivity, readAsset, requireRole, type Ctx } from '@/server/core';
import { probeVideo, splitCaptionLines, VIDEO_LIMITS } from '@/server/media';
import { renderStill, videoInputHash, type VideoSpec } from '@/server/providers/video';
import { getProduct } from '@/server/evidence';
import { listLinks } from '@/server/traffic';
import { PRESENTER_HUMAN_ITEMS, presenterQualityItems } from './presenter-media';
import { getScriptRevision } from './scripts';
import { specForRevision } from './spec';
import { disclosureProblems, SUBJECT, type QualityReview, type Render } from './types';

/** Human items of REQUIREMENTS C4, in the order a person works through them. */
export const HUMAN_ITEMS: readonly { key: string; label: string }[] = [
  { key: 'play_muted', label: 'Play it muted: the captions carry the whole message' },
  { key: 'play_sound', label: 'Play it with sound: no clipped or missing audio' },
  { key: 'spelling', label: 'Spelling and wording on screen and in the captions' },
  { key: 'voice', label: 'Voice and style match the approved character revision' },
  { key: 'page_details', label: 'Page details match the approved sample (no invented fields)' },
  { key: 'audio_rights', label: 'Music and audio rights are cleared' },
  { key: 'phone_destination', label: 'Open the destination on a phone: link, price and checkout' },
];

const AUTOMATED_LABELS: Record<string, string> = {
  duration: 'Length matches the storyboard and the platforms accept it',
  resolution: 'Vertical 1080×1920 video',
  audio_track: 'Audio track present',
  disclosure_frame0: 'Disclosure label on the first frame',
  caption_timing: 'Caption timing inside the video',
  safe_area: 'Text fits the margins (safe area)',
  soundtrack_fit: 'Spoken words end inside their scenes; no sound is cut or clipped',
  destination: 'Tracked destination link reachable',
  real_render: 'A real render of this storyboard, not a placeholder',
};

/** A note about the sound (a soundtrack, a clip's speech, voice lines), not about drawing. */
function isSoundNote(warning: string): boolean {
  return /\b(sounds?|soundtrack|speaks?|speech|audio)\b/i.test(warning);
}

function item(key: string, status: ChecklistItem['status'], note?: string): ChecklistItem {
  return { key, label: AUTOMATED_LABELS[key] ?? key, status, automated: true, ...(note ? { note } : {}) };
}

/** VTT timestamps → cues. */
export function parseVtt(vtt: string): { startMs: number; endMs: number; text: string }[] {
  const toMs = (t: string): number => {
    const m = /^(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{3})$/.exec(t.trim());
    if (!m) return Number.NaN;
    return ((Number(m[1] ?? 0) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + Number(m[4]);
  };
  const cues: { startMs: number; endMs: number; text: string }[] = [];
  const blocks = vtt.replace(/\r\n?/g, '\n').split(/\n\n+/);
  for (const block of blocks) {
    const lines = block.split('\n');
    const at = lines.findIndex((l) => l.includes('-->'));
    if (at < 0) continue;
    const [a, b] = lines[at]!.split('-->');
    cues.push({ startMs: toMs(a ?? ''), endMs: toMs((b ?? '').trim().split(/\s+/)[0] ?? ''), text: lines.slice(at + 1).join('\n') });
  }
  return cues;
}

/** Pixels that differ between two PNGs in the top band of the frame, and below it. */
async function topBandDifference(a: Buffer, b: Buffer): Promise<{ top: number; rest: number }> {
  const { createCanvas, loadImage } = await import('@napi-rs/canvas');
  const [ia, ib] = await Promise.all([loadImage(a), loadImage(b)]);
  const w = Math.min(ia.width, ib.width);
  const h = Math.min(ia.height, ib.height);
  const read = (img: typeof ia) => {
    const canvas = createCanvas(w, h);
    const g = canvas.getContext('2d');
    g.drawImage(img, 0, 0, w, h);
    return g.getImageData(0, 0, w, h).data;
  };
  const da = read(ia);
  const db = read(ib);
  const band = Math.round(h * 0.15);
  let top = 0;
  let rest = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const diff = Math.abs(da[i]! - db[i]!) + Math.abs(da[i + 1]! - db[i + 1]!) + Math.abs(da[i + 2]! - db[i + 2]!);
      if (diff > 60) {
        if (y < band) top++;
        else rest++;
      }
    }
  }
  return { top, rest };
}

/**
 * Probe the first frame for the disclosure: draw scene 1 from the render's spec, and again with
 * a one-character label. The label is on the frame when the two differ in the top band only.
 */
async function disclosureOnFirstFrame(spec: VideoSpec, renderInputHash: unknown): Promise<ChecklistItem> {
  if (typeof renderInputHash === 'string' && renderInputHash !== videoInputHash(spec)) {
    return item('disclosure_frame0', 'fail', 'The video was not made from the current storyboard and disclosure. Render it again.');
  }
  const real = await renderStill(spec, 0, { width: 360 });
  const bare = await renderStill({ ...spec, disclosure: { label: '·' } }, 0, { width: 360 });
  const { top, rest } = await topBandDifference(real, bare);
  if (top >= 40 && rest <= top / 4) return item('disclosure_frame0', 'pass', `"${spec.disclosure.label}" is drawn at the top of the first frame.`);
  return item('disclosure_frame0', 'fail', 'The disclosure label could not be found at the top of the first frame.');
}

function statusOf(checklist: ChecklistItem[]): { status: QualityReview['status']; blockingIssue: string | null } {
  const failed = checklist.find((c) => c.status === 'fail');
  if (failed) return { status: 'blocked', blockingIssue: `${failed.label}: ${failed.note ?? 'failed.'}` };
  if (checklist.some((c) => c.status === 'pending')) return { status: 'pending', blockingIssue: null };
  return { status: 'passed', blockingIssue: null };
}

/** Run the automated checks of one render and keep the human items' answers. Job `quality.check`. */
export async function runQualityCheck(ctx: Ctx, renderId: string): Promise<QualityReview> {
  const [render] = await ctx.db((tx) => tx.select().from(renders).where(and(eq(renders.workspaceId, ctx.workspaceId), eq(renders.id, renderId))).limit(1));
  if (!render) throw new NotFoundError('Render');
  if (render.status !== 'succeeded' || !render.videoAssetId) throw new ValidationError('Only a finished render can be checked.');
  const revision = await getScriptRevision(ctx, render.scriptRevisionId);
  if (!revision) throw new NotFoundError('Script revision');

  const automated: ChecklistItem[] = [];
  const expectedMs = revision.storyboard.at(-1)?.endMs ?? 0;
  const { bytes } = await readAsset(ctx, render.videoAssetId, { purpose: 'quality_check' });
  let probe: ReturnType<typeof probeVideo> | null = null;
  try {
    probe = probeVideo(bytes);
  } catch (error) {
    automated.push(item('duration', 'fail', `The video file could not be read: ${errorMessage(error)}`));
  }
  const simulated = render.settings.simulated === true;
  if (probe) {
    const d = probe.durationMs;
    const tolerance = simulated ? Number.POSITIVE_INFINITY : 600;
    if (d < VIDEO_LIMITS.publishableMinMs || d > VIDEO_LIMITS.publishableMaxMs) {
      automated.push(item('duration', 'fail', `${(d / 1000).toFixed(1)} s is outside the 3–90 s the platforms accept.`));
    } else if (Math.abs(d - expectedMs) > tolerance) {
      automated.push(item('duration', 'fail', `${(d / 1000).toFixed(1)} s, but the storyboard is ${(expectedMs / 1000).toFixed(1)} s.`));
    } else {
      automated.push(item('duration', 'pass', `${(d / 1000).toFixed(1)} s.`));
    }
    const w = probe.video?.width ?? 0;
    const h = probe.video?.height ?? 0;
    automated.push(w === 1080 && h === 1920 ? item('resolution', 'pass', '1080×1920, 9:16.') : item('resolution', 'fail', `${w}×${h}; the platforms expect 1080×1920.`));
    automated.push(probe.audio ? item('audio_track', 'pass', `${probe.audio.codec}, ${probe.audio.sampleRate} Hz.`) : item('audio_track', 'fail', 'The video has no audio track. Some uploaders refuse silent files.'));
  }

  // Disclosure on the first frame, from the exact spec (with the render's presenter clips and sound).
  let spec: VideoSpec | null = null;
  let presenterVersion: Awaited<ReturnType<typeof specForRevision>>['presenterVersion'] = null;
  try {
    const built = await specForRevision(ctx, revision, { purpose: 'quality_check', render });
    spec = built.spec;
    presenterVersion = built.presenterVersion;
    const relationship = (await getProduct(ctx, built.campaign.productId))?.commercialRelationship ?? 'seller_owned';
    const problems = disclosureProblems(revision.disclosureText, ctx.workspace.settings, relationship);
    automated.push(problems.length ? item('disclosure_frame0', 'fail', problems.join(' ')) : await disclosureOnFirstFrame(spec, render.settings.inputHash));
  } catch (error) {
    automated.push(item('disclosure_frame0', 'fail', `The first frame could not be drawn: ${errorMessage(error)}`));
  }

  // Caption timing.
  const durationMs = probe?.durationMs ?? render.durationMs ?? expectedMs;
  if (render.captionsVttAssetId) {
    const vtt = (await readAsset(ctx, render.captionsVttAssetId, { purpose: 'quality_check' })).bytes.toString('utf8');
    const cues = parseVtt(vtt);
    const bad = cues.find((c, i) => !(c.startMs >= 0 && c.endMs > c.startMs && c.endMs <= Math.max(durationMs, expectedMs) + 100 && (i === 0 || c.startMs >= cues[i - 1]!.endMs)));
    if (cues.length === 0) automated.push(item('caption_timing', 'fail', 'The caption file has no cues.'));
    else if (bad) automated.push(item('caption_timing', 'fail', `The caption "${bad.text.slice(0, 40)}" runs outside the video or overlaps another.`));
    else automated.push(item('caption_timing', 'pass', `${cues.length} cues, all inside ${(durationMs / 1000).toFixed(1)} s.`));
  } else {
    automated.push(item('caption_timing', 'fail', 'The render has no caption file.'));
  }

  // Safe area: caption lines that wrap within the frame margins, labels drawn in full. Notes about
  // the sound are reported apart (older renders kept both in one list).
  const warnings = Array.isArray(render.settings.warnings) ? (render.settings.warnings as unknown[]).map(String) : [];
  const soundWarnings = [...(Array.isArray(render.settings.soundWarnings) ? (render.settings.soundWarnings as unknown[]).map(String) : []), ...warnings.filter(isSoundNote)];
  const drawWarnings = warnings.filter((w) => !isSoundNote(w) && /could not be drawn|cannot draw|cut|too long/i.test(w));
  const longWord = revision.storyboard.flatMap((s) => splitCaptionLines(s.line, 32)).find((l) => l.length > 32);
  if (drawWarnings.length) automated.push(item('safe_area', 'fail', drawWarnings[0]));
  else if (longWord) automated.push(item('safe_area', 'fail', `"${longWord.slice(0, 40)}" is too long for one caption line.`));
  else automated.push(item('safe_area', 'pass', 'Captions wrap inside the margins; the disclosure and name plate are drawn in full.'));

  // The soundtrack (presenter speech, voice lines): words cut at a scene's end, clipping, overlaps.
  if (render.settings.soundtrack === true || soundWarnings.length > 0) {
    automated.push(
      soundWarnings.length
        ? item('soundtrack_fit', 'fail', soundWarnings.slice(0, 3).join(' '))
        : item('soundtrack_fit', 'pass', 'Every spoken line ends inside its scene; nothing is cut or clipped.'),
    );
  }

  // Destination: a tracked link of this creative that is active and was checked.
  const links = await listLinks(ctx, { creativeId: render.creativeId });
  const usable = links.find((l) => l.status === 'active' && (l.destinationKind === 'landing_page' || l.destinationCheck?.ok === true));
  if (usable) {
    automated.push(item('destination', 'pass', `/go/${usable.slug} → ${usable.destinationKind === 'landing_page' ? 'landing page' : (usable.destinationCheck?.finalUrl ?? usable.destinationUrl ?? 'destination')}.`));
  } else if (links.some((l) => l.status === 'active')) {
    automated.push(item('destination', 'fail', 'The tracked link was not reachable when it was last checked. Check the destination.'));
  } else {
    automated.push(item('destination', 'fail', 'There is no active tracked link for this creative. Create one under Links.'));
  }

  const presenterSimulated = render.settings.presenterSimulated === true;
  automated.push(
    simulated
      ? ctx.workspace.isDemo
        ? item('real_render', 'na', 'Sample workspace: the video is a simulated placeholder clip and is never published.')
        : presenterSimulated
          ? item('real_render', 'fail', 'The presenter clips are simulated (no Higgsfield or xAI key was used), so this video is never published. Make the look with a live service to publish.')
          : item('real_render', 'fail', 'The video is a simulated placeholder clip because FFmpeg is not available. Render it on a server with FFmpeg.')
      : item('real_render', 'pass'),
  );

  // Presenter clips (presenter-video design §8): settings continuity, then the human checks.
  const [previous] = await ctx.db((tx) =>
    tx
      .select({ checklist: qualityReviews.checklist })
      .from(qualityReviews)
      .where(and(eq(qualityReviews.workspaceId, ctx.workspaceId), eq(qualityReviews.renderId, render.id)))
      .orderBy(desc(qualityReviews.createdAt))
      .limit(1),
  );
  const presenter = await presenterQualityItems(ctx, render, revision, presenterVersion, previous?.checklist ?? []);
  automated.push(...presenter.automated);

  return ctx.db(async (tx) => {
    const [existing] = await tx
      .select()
      .from(qualityReviews)
      .where(and(eq(qualityReviews.workspaceId, ctx.workspaceId), eq(qualityReviews.renderId, render.id)))
      .orderBy(desc(qualityReviews.createdAt))
      .limit(1)
      .for('update');
    const human: ChecklistItem[] = HUMAN_ITEMS.map((h) => {
      const before = existing?.checklist.find((c) => c.key === h.key && !c.automated);
      return before ?? { key: h.key, label: h.label, status: 'pending' as const, automated: false };
    });
    const checklist = [...automated, ...human, ...presenter.human];
    const { status, blockingIssue } = statusOf(checklist);
    let review: QualityReview;
    if (existing) {
      [review] = (await tx
        .update(qualityReviews)
        .set({ checklist, status, blockingIssue })
        .where(eq(qualityReviews.id, existing.id))
        .returning()) as [QualityReview];
    } else {
      [review] = (await tx
        .insert(qualityReviews)
        .values({
          id: newId('qualityReview'),
          workspaceId: ctx.workspaceId,
          creativeId: render.creativeId,
          renderId: render.id,
          scriptRevisionId: revision.id,
          checklist,
          status,
          blockingIssue,
          createdAt: ctx.now(),
        })
        .returning()) as [QualityReview];
    }
    const failed = automated.filter((c) => c.status === 'fail');
    await logActivity(ctx, {
      workflow: 'quality',
      action: 'quality.checked',
      subjectType: SUBJECT.render,
      subjectId: render.id,
      summary: failed.length
        ? `Quality check found ${failed.length} blocking ${failed.length === 1 ? 'issue' : 'issues'}: ${failed.map((f) => f.label).join('; ')}.`
        : 'Automated quality checks passed. The human checklist is waiting for a person.',
      detail: { reviewId: review.id, status, failed: failed.map((f) => f.key) },
    });
    return review;
  });
}

/** A person records a human checklist item. Editors and owners. */
export async function setChecklistItem(
  ctx: Ctx,
  reviewId: string,
  input: { key: string; status: 'pass' | 'fail' | 'na' | 'pending'; note?: string },
): Promise<QualityReview> {
  requireRole(ctx, 'editor');
  const label = [...HUMAN_ITEMS, ...PRESENTER_HUMAN_ITEMS].find((h) => h.key === input.key)?.label;
  if (!label) throw new ValidationError('That item is checked automatically and cannot be set by hand.');
  if (input.status === 'na' && input.key !== 'audio_rights') throw new ValidationError('Only the audio rights item can be marked not applicable.');
  const note = input.note?.trim().slice(0, 300);
  return ctx.db(async (tx) => {
    const [review] = await tx
      .select()
      .from(qualityReviews)
      .where(and(eq(qualityReviews.workspaceId, ctx.workspaceId), eq(qualityReviews.id, reviewId)))
      .limit(1)
      .for('update');
    if (!review) throw new NotFoundError('Quality review');
    if (!review.checklist.some((c) => c.key === input.key && !c.automated)) throw new ValidationError('This review has no such item to check by hand.');
    const checklist = review.checklist.map((c) =>
      c.key === input.key && !c.automated ? { ...c, status: input.status, ...(note ? { note } : {}) } : c,
    );
    const { status, blockingIssue } = statusOf(checklist);
    const [updated] = await tx
      .update(qualityReviews)
      .set({ checklist, status, blockingIssue, reviewedBy: actorLabel(ctx), reviewedAt: ctx.now() })
      .where(eq(qualityReviews.id, review.id))
      .returning();
    await logActivity(ctx, {
      workflow: 'quality',
      action: 'quality.item_set',
      subjectType: SUBJECT.render,
      subjectId: review.renderId,
      summary: `Marked "${label}" as ${input.status}.`,
      detail: { reviewId: review.id, key: input.key, status: input.status },
    });
    return updated!;
  });
}

/** The newest quality review of a render (or of a creative's renders). */
export async function getQualityReview(ctx: Ctx, by: { renderId?: string; reviewId?: string }): Promise<QualityReview | null> {
  requireRole(ctx, 'viewer');
  if (!by.renderId && !by.reviewId) return null;
  const [row] = await ctx.db((tx) =>
    tx
      .select()
      .from(qualityReviews)
      .where(
        and(
          eq(qualityReviews.workspaceId, ctx.workspaceId),
          ...(by.renderId ? [eq(qualityReviews.renderId, by.renderId)] : []),
          ...(by.reviewId ? [eq(qualityReviews.id, by.reviewId)] : []),
        ),
      )
      .orderBy(desc(qualityReviews.createdAt))
      .limit(1),
  );
  return row ?? null;
}

export type { Render };
