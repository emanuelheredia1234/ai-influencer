/**
 * First-party visitor sessions, consent and the server-side session reference passed to
 * checkout (REQUIREMENTS A4, F3, O8).
 *
 * - Necessary only by default: a session record keeps the visitor's consent choice and lets
 *   checkout carry a reference. It holds no personal data (opaque ids and a device family).
 * - Clicks are bound to the session, and analytics events are accepted, only while measurement
 *   is permitted: consent granted, or not answered in a workspace whose setting is `opt_out`.
 *   Declining removes the bound clicks, so no link survives to credit an order.
 * - No third-party script, pixel or replay is involved anywhere.
 */
import { and, eq, gte, inArray, lte } from 'drizzle-orm';
import { withSystem, withWorkspace, type Tx } from '@/db/client';
import { clicks, experiments, landingPageVersions, landingPages, links, sessionClicks, visitorSessions, workspaces } from '@/db/schema';
import type { ConsentMode, ConsentState } from '@/db/types';
import { hashToken, hmacHex, safeEqual, sha256Hex } from '@/lib/crypto';
import { newId, newSecretToken } from '@/lib/ids';
import { DAY, MINUTE } from '@/lib/time';
import { resolveWorkspaceSettings, sampleClock, systemCtx, type Ctx } from '@/server/core';
import { deviceOf } from './classify';
import { assignArm } from './stats';

/** HttpOnly cookie with the opaque session token (sha256 stored). Necessary: it keeps the consent choice. */
export const SESSION_COOKIE = 'ais_vs';
/** Random visitor id, only set while measurement is permitted. Used for stable test assignment. */
export const VISITOR_COOKIE = 'ais_vid';
/** The visitor's consent answer: granted or declined. */
export const CONSENT_COOKIE = 'ais_consent';

/** How long a click can wait before it is bound to a session (bookmarked /p/…?c= links). */
const CLICK_BIND_MAX_AGE_MS = 30 * DAY;

export function attributionPermitted(consent: ConsentState, mode: ConsentMode): boolean {
  return consent === 'granted' || (consent === 'unset' && mode === 'opt_out');
}

/** Anonymous key of a visitor id (the raw id never reaches the database). */
export function visitorKeyOf(visitorId: string): string {
  return sha256Hex(`visitor:${visitorId}`);
}

const ID_RE = /^[a-z]{2,4}_[a-z2-7]{16}$/;

function refSignature(sessionId: string, versionId: string): string {
  return hmacHex('traffic.session_ref', `${sessionId}.${versionId}`).slice(0, 32);
}

/**
 * Server-side session reference for checkout: session id, the version that was served, and a
 * signature. Opaque ids only; it cannot be forged to point at another session.
 */
export function makeSessionRef(sessionId: string, versionId: string): string {
  return `${sessionId}.${versionId}.${refSignature(sessionId, versionId)}`;
}

export function parseSessionRef(ref: string | null | undefined): { sessionId: string; versionId: string } | null {
  if (!ref || ref.length > 200) return null;
  const parts = ref.split('.');
  if (parts.length !== 3) return null;
  const [sessionId, versionId, signature] = parts as [string, string, string];
  if (!ID_RE.test(sessionId) || !ID_RE.test(versionId)) return null;
  if (!safeEqual(refSignature(sessionId, versionId), signature)) return null;
  return { sessionId, versionId };
}

export interface ResolvedSession {
  workspaceId: string;
  sessionId: string;
  landingPageId: string | null;
  landingPageVersionId: string;
  /** Last bound click, only while measurement is permitted. */
  clickId: string | null;
  consent: ConsentState;
  attributionPermitted: boolean;
  experimentId: string | null;
  variantVersionId: string | null;
  isTest: boolean;
}

/**
 * Load what a parsed reference stands for, in whatever scope `tx` belongs to. In a workspace
 * scope the row-level policy hides other workspaces' sessions, so a foreign reference is null.
 */
export async function loadSessionForRef(tx: Tx, parsed: { sessionId: string; versionId: string }, workspaceId?: string): Promise<ResolvedSession | null> {
  const [found] = await tx
    .select({ session: visitorSessions, settings: workspaces.settings })
    .from(visitorSessions)
    .innerJoin(workspaces, eq(workspaces.id, visitorSessions.workspaceId))
    .where(
      workspaceId
        ? and(eq(visitorSessions.id, parsed.sessionId), eq(visitorSessions.workspaceId, workspaceId))
        : eq(visitorSessions.id, parsed.sessionId),
    )
    .limit(1);
  if (!found) return null;
  const [version] = await tx
    .select({ id: landingPageVersions.id, landingPageId: landingPageVersions.landingPageId })
    .from(landingPageVersions)
    .where(and(eq(landingPageVersions.id, parsed.versionId), eq(landingPageVersions.workspaceId, found.session.workspaceId)))
    .limit(1);
  if (!version) return null;
  const { session } = found;
  // Judged by the mode the visitor answered under, so a later settings change cannot turn a
  // declined session into a measured one (or the reverse).
  const mode = session.consentMode ?? resolveWorkspaceSettings(found.settings).consentMode;
  const permitted = attributionPermitted(session.consent, mode);
  return {
    workspaceId: session.workspaceId,
    sessionId: session.id,
    landingPageId: version.landingPageId,
    landingPageVersionId: version.id,
    clickId: permitted ? session.lastClickId : null,
    consent: session.consent,
    attributionPermitted: permitted,
    experimentId: permitted ? session.experimentId : null,
    variantVersionId: permitted ? session.variantVersionId : null,
    isTest: session.isTest,
  };
}

/**
 * Public lookup used by checkout: what a session reference stands for, or null when it is
 * unknown or tampered with. Crosses workspaces by design; the caller continues in the returned
 * workspace only. Must be called outside any database scope.
 */
export async function resolveSessionRef(sessionRef: string | null | undefined): Promise<ResolvedSession | null> {
  const parsed = parseSessionRef(sessionRef);
  if (!parsed) return null;
  return withSystem((tx) => loadSessionForRef(tx, parsed));
}

/** The same lookup confined to the context's workspace; safe inside an open `ctx.db`. */
export async function resolveSessionRefIn(ctx: Ctx, sessionRef: string | null | undefined): Promise<ResolvedSession | null> {
  const parsed = parseSessionRef(sessionRef);
  if (!parsed) return null;
  return ctx.db((tx) => loadSessionForRef(tx, parsed, ctx.workspaceId));
}

/* ───────────── what a visitor is shown ───────────── */

export interface RunningExperiment {
  id: string;
  controlVersionId: string;
  variantVersionId: string;
  splitPercent: number;
}

async function runningExperiment(tx: Tx, workspaceId: string, landingPageId: string): Promise<RunningExperiment | null> {
  const [row] = await tx
    .select({
      id: experiments.id,
      controlVersionId: experiments.controlVersionId,
      variantVersionId: experiments.variantVersionId,
      splitPercent: experiments.splitPercent,
    })
    .from(experiments)
    .where(and(eq(experiments.workspaceId, workspaceId), eq(experiments.landingPageId, landingPageId), eq(experiments.status, 'running')))
    .limit(1);
  return row ?? null;
}

/** Which version a visitor sees: the assigned arm of a running test, else the current version. */
export function servedVersion(
  currentVersionId: string,
  experiment: RunningExperiment | null,
  visitorKey: string | null,
): { versionId: string; arm: 'control' | 'variant' | null } {
  if (!experiment || !visitorKey) return { versionId: currentVersionId, arm: null };
  const arm = assignArm(experiment.id, visitorKey, experiment.splitPercent, sha256Hex);
  return { versionId: arm === 'variant' ? experiment.variantVersionId : experiment.controlVersionId, arm };
}

export interface PageLookup {
  workspace: { id: string; name: string; isDemo: boolean; consentMode: ConsentMode; timezone: string };
  page: typeof landingPages.$inferSelect;
  experiment: RunningExperiment | null;
}

/** A landing page by its public slug, with its workspace's consent mode. */
export async function lookupPage(slug: string): Promise<PageLookup | null> {
  const clean = slug.toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/.test(clean)) return null;
  return withSystem(async (tx) => {
    const [row] = await tx
      .select({ page: landingPages, workspace: workspaces })
      .from(landingPages)
      .innerJoin(workspaces, eq(workspaces.id, landingPages.workspaceId))
      .where(eq(landingPages.slug, clean))
      .limit(1);
    if (!row) return null;
    const settings = resolveWorkspaceSettings(row.workspace.settings);
    const experiment = await runningExperiment(tx, row.page.workspaceId, row.page.id);
    return {
      workspace: { id: row.workspace.id, name: row.workspace.name, isDemo: row.workspace.isDemo, consentMode: settings.consentMode, timezone: settings.timezone },
      page: row.page,
      experiment,
    };
  });
}

/* ───────────── session handshake ───────────── */

/**
 * A finished sample workspace is a fixed record (REQUIREMENTS M5): what visitors do there is
 * kept as test traffic (clicks, sessions and their events), like a visitor's purchase is kept
 * as a test order, so the sample's figures never drift.
 */
export async function isFinishedSample(workspaceId: string, isDemo: boolean): Promise<boolean> {
  if (!isDemo) return false;
  return (await sampleClock(await systemCtx(workspaceId))) !== null;
}

/**
 * A fresh visitor id for a first visit. While a test runs and the browser rendered one of its
 * arms, the id is drawn so that it hashes to that arm: the arm the visitor saw is the arm stored
 * for the session and the arm every later view shows (stable assignment, X2). The rendered arm was
 * itself chosen by hashing a random id, so the split stays as configured.
 */
export function newVisitorIdFor(experiment: RunningExperiment | null, renderedVersionId: string): string {
  let candidate = newSecretToken();
  if (!experiment) return candidate;
  if (renderedVersionId !== experiment.controlVersionId && renderedVersionId !== experiment.variantVersionId) return candidate;
  if (experiment.controlVersionId === experiment.variantVersionId) return candidate;
  // Each draw matches with the arm's share (50% in a 50/50 test); 64 draws all missing is negligible.
  for (let attempt = 0; attempt < 64; attempt++) {
    if (servedVersion(renderedVersionId, experiment, visitorKeyOf(candidate)).versionId === renderedVersionId) return candidate;
    candidate = newSecretToken();
  }
  return candidate;
}

export interface EstablishInput {
  slug: string;
  /** The version the browser rendered. */
  versionId: string;
  /** Opaque click id from `/p/<slug>?c=…`. */
  clickRef?: string | null;
  consent: ConsentState;
  /** Existing session cookie, if any. */
  sessionToken?: string | null;
  /** Visitor id cookie (or the one the page just generated), if any. */
  visitorId?: string | null;
  userAgent?: string | null;
  now: Date;
}

export interface EstablishResult {
  sessionId: string;
  /** Set as the HttpOnly session cookie (new or the same). */
  sessionToken: string;
  sessionRef: string;
  consent: ConsentState;
  permitted: boolean;
  /** Visitor id to keep in its cookie; null means remove that cookie. */
  visitorId: string | null;
  experiment: { id: string; arm: 'control' | 'variant' } | null;
}

/**
 * Create or refresh the visitor's session for one page view. Binds the click only while
 * measurement is permitted; with measurement off it clears what was bound before.
 */
export async function establishSession(input: EstablishInput): Promise<EstablishResult | null> {
  const found = await lookupPage(input.slug);
  if (!found || found.page.status !== 'published' || !found.page.currentVersionId) return null;
  const { page, workspace } = found;
  const permitted = attributionPermitted(input.consent, workspace.consentMode);
  const experiment = permitted ? found.experiment : null;
  const givenVisitor = input.visitorId && /^[a-z2-7]{32}$/.test(input.visitorId) ? input.visitorId : null;
  const visitorId = permitted ? (givenVisitor ?? newVisitorIdFor(experiment, input.versionId)) : null;
  const visitorKey = visitorId ? visitorKeyOf(visitorId) : null;
  const assigned = servedVersion(page.currentVersionId!, experiment, visitorKey);
  const allowedVersions = new Set([page.currentVersionId, ...(found.experiment ? [found.experiment.controlVersionId, found.experiment.variantVersionId] : [])]);
  const versionId = allowedVersions.has(input.versionId) ? input.versionId : page.currentVersionId!;

  // Existing session (cookie), only if it belongs to this workspace.
  let existing: typeof visitorSessions.$inferSelect | null = null;
  if (input.sessionToken && /^[a-z2-7]{32}$/.test(input.sessionToken)) {
    const tokenHash = hashToken(input.sessionToken);
    existing = await withSystem(async (tx) => {
      const [row] = await tx.select().from(visitorSessions).where(eq(visitorSessions.tokenHash, tokenHash)).limit(1);
      return row && row.workspaceId === workspace.id ? row : null;
    });
  }
  const sessionToken = existing ? input.sessionToken! : newSecretToken();
  const device = deviceOf(input.userAgent);
  const sampleVisit = await isFinishedSample(workspace.id, workspace.isDemo);

  const result = await withWorkspace(workspace.id, async (tx) => {
    let session: typeof visitorSessions.$inferSelect | null | undefined = existing;
    if (!session) {
      [session] = await tx
        .insert(visitorSessions)
        .values({
          id: newId('visitorSession'),
          workspaceId: workspace.id,
          tokenHash: hashToken(sessionToken),
          // Without measurement the key is random per session: visits cannot be joined up.
          visitorKey: visitorKey ?? visitorKeyOf(newSecretToken()),
          landingPageId: page.id,
          consent: input.consent,
          consentMode: workspace.consentMode,
          device,
          isTest: sampleVisit,
          startedAt: input.now,
          lastSeenAt: input.now,
        })
        .returning();
    }
    const sessionId = session!.id;

    if (!permitted) {
      await tx.delete(sessionClicks).where(and(eq(sessionClicks.sessionId, sessionId), eq(sessionClicks.workspaceId, workspace.id)));
      await tx
        .update(visitorSessions)
        .set({
          consent: input.consent,
          consentMode: workspace.consentMode,
          firstClickId: null,
          lastClickId: null,
          lastClickAt: null,
          experimentId: null,
          variantVersionId: null,
          landingPageId: page.id,
          lastSeenAt: input.now,
        })
        .where(and(eq(visitorSessions.id, sessionId), eq(visitorSessions.workspaceId, workspace.id)));
      return { sessionId, experiment: null };
    }

    let isTest = session!.isTest || sampleVisit;
    let firstClickId = session!.firstClickId;
    let lastClickId = session!.lastClickId;
    let lastClickAt = session!.lastClickAt;
    if (input.clickRef && /^clk_[a-z2-7]{16}$/.test(input.clickRef)) {
      const [click] = await tx
        .select({ id: clicks.id, linkId: clicks.linkId, occurredAt: clicks.occurredAt, classification: clicks.classification })
        .from(clicks)
        .innerJoin(links, and(eq(links.id, clicks.linkId), eq(links.workspaceId, clicks.workspaceId)))
        .where(
          and(
            eq(clicks.id, input.clickRef),
            eq(clicks.workspaceId, workspace.id),
            inArray(clicks.classification, ['human', 'test']),
            gte(clicks.occurredAt, new Date(input.now.getTime() - CLICK_BIND_MAX_AGE_MS)),
            lte(clicks.occurredAt, new Date(input.now.getTime() + MINUTE)),
          ),
        )
        .limit(1);
      if (click) {
        await tx
          .insert(sessionClicks)
          .values({ id: newId('sessionClick'), workspaceId: workspace.id, sessionId, clickId: click.id, linkId: click.linkId, occurredAt: click.occurredAt })
          .onConflictDoNothing();
        firstClickId ??= click.id;
        if (!lastClickAt || click.occurredAt.getTime() >= lastClickAt.getTime()) {
          lastClickId = click.id;
          lastClickAt = click.occurredAt;
        }
        if (click.classification === 'test') isTest = true;
      }
    }

    const experimentFields =
      experiment && assigned.arm
        ? { experimentId: experiment.id, variantVersionId: assigned.versionId }
        : { experimentId: session!.experimentId, variantVersionId: session!.variantVersionId };
    await tx
      .update(visitorSessions)
      .set({
        consent: input.consent,
        consentMode: workspace.consentMode,
        visitorKey: visitorKey ?? session!.visitorKey,
        landingPageId: page.id,
        firstClickId,
        lastClickId,
        lastClickAt,
        isTest,
        device: session!.device === 'unknown' ? device : session!.device,
        lastSeenAt: input.now,
        ...experimentFields,
      })
      .where(and(eq(visitorSessions.id, sessionId), eq(visitorSessions.workspaceId, workspace.id)));
    return { sessionId, experiment: experiment && assigned.arm ? { id: experiment.id, arm: assigned.arm } : null };
  });

  return {
    sessionId: result.sessionId,
    sessionToken,
    sessionRef: makeSessionRef(result.sessionId, versionId),
    consent: input.consent,
    permitted,
    visitorId,
    experiment: result.experiment,
  };
}
