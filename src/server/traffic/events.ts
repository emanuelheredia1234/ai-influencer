/**
 * Page events (REQUIREMENTS A2, A6, X2): page views, scroll milestones, sample and button
 * clicks, test exposure, checkout starts and page errors. Anonymous, first-party, deduplicated
 * by a client event id, and accepted only while the visitor's measurement is permitted.
 */
import { and, count, eq, gte } from 'drizzle-orm';
import { z } from 'zod';
import { withWorkspace, type Tx } from '@/db/client';
import { clicks, events, experiments, visitorSessions } from '@/db/schema';
import { newId, randomToken } from '@/lib/ids';
import { MINUTE } from '@/lib/time';
import type { Ctx } from '@/server/core';
import { resolveSessionRef, resolveSessionRefIn, type ResolvedSession } from './sessions';
import { looksPersonal } from './utm';

export type EventType = (typeof events.$inferSelect)['type'];

/** Names the browser sends. `page_view` is stored as `pageview`. */
export const BEACON_EVENT_TYPES = [
  'page_view',
  'exposure',
  'scroll_25',
  'scroll_50',
  'scroll_75',
  'scroll_100',
  'sample_click',
  'cta_click',
  'checkout_start',
  'page_error',
] as const;
export type BeaconEventType = (typeof BEACON_EVENT_TYPES)[number];

export function storedType(type: BeaconEventType | EventType): EventType {
  return type === 'page_view' ? 'pageview' : type;
}

/** Largest request body /api/t accepts. */
export const MAX_BEACON_BYTES = 4096;
/** Events accepted per session per minute; the rest are dropped. */
export const EVENTS_PER_SESSION_PER_MINUTE = 60;

const safeText = z
  .string()
  .max(80)
  .regex(/^[A-Za-z0-9 _.:/-]*$/, 'plain text only')
  .refine((v) => !looksPersonal(v.replace(/ /g, '_')), 'no personal data');

/** A fixed set of small descriptive fields; anything else is refused. */
export const eventMetaSchema = z
  .object({
    section: safeText.optional(),
    asset: safeText.optional(),
    label: safeText.optional(),
    code: safeText.optional(),
    viewport: z.enum(['narrow', 'medium', 'wide']).optional(),
    ms: z.number().int().min(0).max(3_600_000).optional(),
  })
  .strict();

export const clientEventIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, 'clientEventId must be 8 to 64 letters, digits, - or _');

export const beaconEventSchema = z.object({
  type: z.enum(BEACON_EVENT_TYPES),
  clientEventId: clientEventIdSchema,
  meta: eventMetaSchema.optional(),
});

export const beaconSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('session'),
    slug: z.string().min(1).max(48),
    versionId: z.string().min(1).max(64),
    clickRef: z.string().max(64).nullish(),
    consent: z.enum(['granted', 'declined', 'unset']),
  }),
  z.object({
    kind: z.literal('events'),
    sessionRef: z.string().min(1).max(200),
    events: z.array(beaconEventSchema).min(1).max(10),
  }),
]);

export type BeaconInput = z.infer<typeof beaconSchema>;

export interface RecordEventsResult {
  accepted: number;
  duplicates: number;
  /** Why nothing was stored, when nothing was. */
  dropped: null | 'unknown_session' | 'consent' | 'rate_limited';
}

interface EventToStore {
  type: EventType;
  clientEventId: string;
  meta: Record<string, string | number | boolean>;
}

async function experimentFieldsFor(tx: Tx, session: ResolvedSession): Promise<{ experimentId: string | null }> {
  // The event belongs to the test only when the session is in it and saw its assigned arm.
  if (!session.experimentId || session.variantVersionId !== session.landingPageVersionId) return { experimentId: null };
  const [exp] = await tx
    .select({ status: experiments.status })
    .from(experiments)
    .where(and(eq(experiments.id, session.experimentId), eq(experiments.workspaceId, session.workspaceId)))
    .limit(1);
  return { experimentId: exp && exp.status === 'running' ? session.experimentId : null };
}

async function storeEvents(tx: Tx, session: ResolvedSession, list: EventToStore[], now: Date): Promise<{ accepted: number; duplicates: number }> {
  let linkId: string | null = null;
  if (session.clickId) {
    const [click] = await tx
      .select({ linkId: clicks.linkId })
      .from(clicks)
      .where(and(eq(clicks.id, session.clickId), eq(clicks.workspaceId, session.workspaceId)))
      .limit(1);
    linkId = click?.linkId ?? null;
  }
  const { experimentId } = await experimentFieldsFor(tx, session);
  let accepted = 0;
  let duplicates = 0;
  for (const item of list) {
    // Exposure only counts for a session that is in a running test and saw its arm.
    if (item.type === 'exposure' && !experimentId) continue;
    const [row] = await tx
      .insert(events)
      .values({
        id: newId('event'),
        workspaceId: session.workspaceId,
        sessionId: session.sessionId,
        landingPageId: session.landingPageId,
        variantVersionId: session.landingPageVersionId,
        experimentId,
        linkId,
        type: item.type,
        // Namespaced by session, so one visitor cannot pre-empt another's ids.
        clientEventId: `${session.sessionId}:${item.clientEventId}`,
        meta: item.meta,
        occurredAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: events.id });
    if (row) accepted++;
    else duplicates++;
  }
  if (accepted > 0) {
    await tx
      .update(visitorSessions)
      .set({ lastSeenAt: now })
      .where(and(eq(visitorSessions.id, session.sessionId), eq(visitorSessions.workspaceId, session.workspaceId)));
  }
  return { accepted, duplicates };
}

/** Events from the browser beacon (/api/t). Anonymous; validated by the caller with `beaconSchema`. */
export async function recordBeaconEvents(input: { sessionRef: string; events: z.infer<typeof beaconEventSchema>[]; now: Date }): Promise<RecordEventsResult> {
  const session = await resolveSessionRef(input.sessionRef);
  if (!session) return { accepted: 0, duplicates: 0, dropped: 'unknown_session' };
  // Declined (or not yet given where consent is required): no analytics events at all.
  if (!session.attributionPermitted) return { accepted: 0, duplicates: 0, dropped: 'consent' };
  return withWorkspace(session.workspaceId, async (tx) => {
    const [{ n } = { n: 0 }] = await tx
      .select({ n: count() })
      .from(events)
      .where(
        and(
          eq(events.workspaceId, session.workspaceId),
          eq(events.sessionId, session.sessionId),
          gte(events.occurredAt, new Date(input.now.getTime() - MINUTE)),
        ),
      );
    const room = EVENTS_PER_SESSION_PER_MINUTE - Number(n);
    if (room <= 0) return { accepted: 0, duplicates: 0, dropped: 'rate_limited' as const };
    const list = input.events.slice(0, room).map((e) => ({ type: storedType(e.type), clientEventId: e.clientEventId, meta: e.meta ?? {} }));
    const stored = await storeEvents(tx, session, list, input.now);
    return { ...stored, dropped: null };
  });
}

/**
 * Record an event on the server (commerce records `checkout_start` through it). Not recorded
 * when the reference is unknown, belongs to another workspace, or measurement is not permitted.
 * Safe to call inside the caller's open `ctx.db`.
 */
export async function recordServerEvent(
  ctx: Ctx,
  input: { sessionRef: string | null | undefined; type: BeaconEventType | EventType; clientEventId?: string; meta?: z.input<typeof eventMetaSchema> },
): Promise<{ recorded: boolean; duplicate: boolean }> {
  // Confined to this workspace: a reference from another workspace is simply not found.
  const session = await resolveSessionRefIn(ctx, input.sessionRef);
  if (!session) return { recorded: false, duplicate: false };
  if (!session.attributionPermitted) return { recorded: false, duplicate: false };
  const clientEventId = clientEventIdSchema.parse(input.clientEventId ?? `srv-${randomToken(20)}`);
  const meta = eventMetaSchema.parse(input.meta ?? {});
  const result = await ctx.db((tx) =>
    storeEvents(tx, session, [{ type: storedType(input.type), clientEventId: `srv-${clientEventId}`.slice(0, 64), meta }], ctx.now()),
  );
  return { recorded: result.accepted > 0, duplicate: result.duplicates > 0 };
}
