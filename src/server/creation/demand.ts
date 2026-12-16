/**
 * Demand signals (REQUIREMENTS N4): sample opens, voluntary sign-ups and requests for the full
 * product are tracked separately, never added together and never counted as sales. Interview
 * notes (including someone who stopped halfway) are stored with names and contact details
 * removed. Sign-up emails live only in `signups`; no signal, log line or activity holds one.
 */
import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { concepts, demandSignals, signups } from '@/db/schema';
import type { EvidenceLabel } from '@/db/types';
import { ForbiddenError, NotFoundError, ValidationError } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { hasRole, logActivity, requireRole, type Ctx } from '@/server/core';
import { redactText } from './redact';
import { DEMAND_KIND_LABEL, WAITLIST_REVENUE_NOTE, type DemandKind, type DemandSignal } from './types';

const PUBLIC_KINDS: readonly DemandKind[] = ['sample_open', 'full_request'];
const NOTE_KINDS: readonly DemandKind[] = ['interview', 'stopped_halfway'];

const signalSchema = z.object({
  productId: z.string().min(1).max(64),
  kind: z.enum(['sample_open', 'signup', 'full_request', 'interview', 'stopped_halfway']),
  note: z.string().trim().max(1000, 'Keep the note under 1,000 characters.').optional(),
  isTest: z.boolean().default(false),
});

export type DemandSignalInput = z.input<typeof signalSchema>;

/** The concept's product must belong to this workspace (and be a concept). */
async function assertConceptProduct(ctx: Ctx, productId: string): Promise<void> {
  const rows = await ctx.db((tx) =>
    tx
      .select({ id: concepts.id })
      .from(concepts)
      .where(and(eq(concepts.workspaceId, ctx.workspaceId), eq(concepts.productId, productId)))
      .limit(1),
  );
  if (!rows[0]) throw new NotFoundError('Concept');
}

/**
 * Record one demand signal. Anonymous visitors may record only a sample open or a request for
 * the full product; interview notes need an editor; a sign-up is recorded only by the sign-up
 * itself (`signUpForSample`), so every counted sign-up has a consented email behind it.
 */
export async function recordDemandSignal(ctx: Ctx, input: DemandSignalInput, opts: { fromSignup?: boolean } = {}): Promise<DemandSignal> {
  const data = signalSchema.parse(input);
  if (data.kind === 'signup' && !opts.fromSignup) {
    throw new ValidationError('A sign-up is recorded when someone signs up on the sample page.');
  }
  if (NOTE_KINDS.includes(data.kind)) {
    requireRole(ctx, 'editor');
    if (!data.note) throw new ValidationError('Write down what you learned.', { fieldErrors: { note: ['Write down what you learned.'] } });
  } else if (!PUBLIC_KINDS.includes(data.kind) && !opts.fromSignup && !hasRole(ctx, 'editor')) {
    throw new ForbiddenError();
  }
  const note = data.note ? redactText(data.note).text : null;
  return ctx.db(async () => {
    await assertConceptProduct(ctx, data.productId);
    return insertSignal(ctx, { productId: data.productId, kind: data.kind, note, isTest: data.isTest });
  });
}

async function insertSignal(ctx: Ctx, input: { productId: string; kind: DemandKind; note: string | null; isTest: boolean }): Promise<DemandSignal> {
  return ctx.db(async (tx) => {
    const [row] = await tx
      .insert(demandSignals)
      .values({
        id: newId('demandSignal'),
        workspaceId: ctx.workspaceId,
        productId: input.productId,
        kind: input.kind,
        note: input.note,
        isTest: input.isTest,
        occurredAt: ctx.now(),
      })
      .returning();
    // Opens are counted, not narrated; everything else leaves a trace.
    if (input.kind !== 'sample_open') {
      await logActivity(ctx, {
        workflow: 'product_research',
        action: `demand.${input.kind}`,
        subjectType: 'demand_signal',
        subjectId: row!.id,
        productId: input.productId,
        summary:
          input.kind === 'signup'
            ? 'Someone joined the waitlist from the private sample page.'
            : input.kind === 'full_request'
              ? 'Someone asked for the full product.'
              : input.kind === 'stopped_halfway'
                ? 'Added an interview note from someone who stopped halfway.'
                : 'Added an interview note.',
        detail: { kind: input.kind, isTest: input.isTest },
      });
    }
    return row!;
  });
}

const signupSchema = z.object({
  email: z
    .string({ error: 'Enter your email address.' })
    .trim()
    .toLowerCase()
    .max(254, 'That email address is too long.')
    .pipe(z.email({ error: 'Enter a valid email address.' })),
  consent: z.literal(true, { error: 'Tick the box to agree to be emailed about this product.' }),
  wantsFullProduct: z.boolean().default(false),
});

export type SignupInput = z.input<typeof signupSchema>;

export interface SignupOutcome {
  status: 'joined' | 'already_joined';
  fullRequestRecorded: boolean;
}

/**
 * A voluntary sign-up on the private sample page. The email is stored in `signups` only (one
 * row per product and address); the demand signal and the activity entry hold no email. A
 * second sign-up with the same address adds nothing, except a first request for the full
 * product.
 */
export async function recordSignup(ctx: Ctx, productId: string, input: SignupInput): Promise<SignupOutcome> {
  const parsed = signupSchema.safeParse(input);
  if (!parsed.success) {
    throw new ValidationError(parsed.error.issues[0]?.message ?? 'Check the form.', { fieldErrors: z.flattenError(parsed.error).fieldErrors });
  }
  const { email, wantsFullProduct } = parsed.data;
  return ctx.db(async (tx) => {
    await assertConceptProduct(ctx, productId);
    const inserted = await tx
      .insert(signups)
      .values({ id: newId('signup'), workspaceId: ctx.workspaceId, productId, email, wantsFullProduct, createdAt: ctx.now() })
      .onConflictDoNothing({ target: [signups.productId, signups.email] })
      .returning({ id: signups.id });
    if (inserted.length > 0) {
      await insertSignal(ctx, { productId, kind: 'signup', note: null, isTest: false });
      if (wantsFullProduct) await insertSignal(ctx, { productId, kind: 'full_request', note: null, isTest: false });
      return { status: 'joined', fullRequestRecorded: wantsFullProduct };
    }
    if (wantsFullProduct) {
      const upgraded = await tx
        .update(signups)
        .set({ wantsFullProduct: true })
        .where(and(eq(signups.productId, productId), eq(signups.email, email), eq(signups.workspaceId, ctx.workspaceId), eq(signups.wantsFullProduct, false)))
        .returning({ id: signups.id });
      if (upgraded.length > 0) {
        await insertSignal(ctx, { productId, kind: 'full_request', note: null, isTest: false });
        return { status: 'already_joined', fullRequestRecorded: true };
      }
    }
    return { status: 'already_joined', fullRequestRecorded: false };
  });
}

export interface DemandCount {
  kind: DemandKind;
  label: string;
  count: number;
  evidence: EvidenceLabel;
}

export interface DemandSummary {
  productId: string;
  /** One line per kind, never summed into one number. */
  counts: DemandCount[];
  /** People on the waitlist now (unsubscribed excluded). Emails are not returned. */
  waitlist: number;
  /** Always null: a waitlist earns nothing (REQUIREMENTS N4). */
  revenueMinor: null;
  revenueNote: string;
  notes: Pick<DemandSignal, 'id' | 'kind' | 'note' | 'occurredAt'>[];
}

/** Demand for one concept product, each kind on its own. Test signals are left out. */
export async function demandSummary(ctx: Ctx, productId: string): Promise<DemandSummary> {
  requireRole(ctx, 'viewer');
  return ctx.db(async (tx) => {
    const rows = await tx
      .select({ kind: demandSignals.kind, n: sql<number>`count(*)::int` })
      .from(demandSignals)
      .where(and(eq(demandSignals.workspaceId, ctx.workspaceId), eq(demandSignals.productId, productId), eq(demandSignals.isTest, false)))
      .groupBy(demandSignals.kind);
    const [waitlist] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(signups)
      .where(and(eq(signups.workspaceId, ctx.workspaceId), eq(signups.productId, productId), isNull(signups.unsubscribedAt)));
    const notes = await tx
      .select({ id: demandSignals.id, kind: demandSignals.kind, note: demandSignals.note, occurredAt: demandSignals.occurredAt })
      .from(demandSignals)
      .where(
        and(
          eq(demandSignals.workspaceId, ctx.workspaceId),
          eq(demandSignals.productId, productId),
          sql`${demandSignals.kind} in ('interview', 'stopped_halfway')`,
        ),
      )
      .orderBy(sql`${demandSignals.occurredAt} desc`)
      .limit(20);
    const count = (kind: DemandKind) => Number(rows.find((r) => r.kind === kind)?.n ?? 0);
    const kinds: DemandKind[] = ['sample_open', 'signup', 'full_request', 'interview', 'stopped_halfway'];
    return {
      productId,
      counts: kinds.map((kind) => ({ kind, label: DEMAND_KIND_LABEL[kind], count: count(kind), evidence: 'observed' as const })),
      waitlist: Number(waitlist?.n ?? 0),
      revenueMinor: null,
      revenueNote: WAITLIST_REVENUE_NOTE,
      notes,
    };
  });
}
