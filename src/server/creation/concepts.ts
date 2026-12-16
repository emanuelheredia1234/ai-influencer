/**
 * Concept cards (REQUIREMENTS N2, N6, N7). A concept is proposed from one request theme by the
 * model (purpose `creation.concept`) and stays UNVALIDATED until demand is tested. Public
 * alternatives are entered by a person, never by the model. Each concept is backed by a draft
 * product in creation mode (evidence's `createProduct`), so a released concept reuses the
 * product, offer and campaign workflow unchanged (L1, N5).
 */
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { concepts, requestEvidence, requestThemes } from '@/db/schema';
import { NotFoundError, ValidationError } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { listActivity, logActivity, requireRole, type Ctx } from '@/server/core';
import { createProduct, getProduct, type Product } from '@/server/evidence';
import { generateJson } from '@/server/providers/llm';
import { ensureCreationSimulators } from './simulators';
import { redactText } from './redact';
import { getTheme } from './themes';
import { ConceptAnswerSchema, SOFTWARE_MEASUREMENT, type Concept, type ConceptRoute } from './types';

const CONCEPT_SYSTEM = [
  'You help a small business owner turn repeated customer requests into one small product idea to test.',
  'Propose one concept: a worksheet or working template (or, for the software route, a demo project with sample data).',
  'Be concrete and modest. Do not promise outcomes, savings or results. Do not name competitors or invent public alternatives:',
  'the owner enters those. The sample question is hypothetical: it asks whether people would use the sample, it is not evidence.',
  'The decision rule states, before testing, what demand would justify building the full product and what would drop it.',
].join(' ');

function conceptInstruction(route: ConceptRoute): string {
  return [
    'From the request theme and the requests above, propose one concept.',
    route === 'software'
      ? 'Route: software. The planned sample is an authorized demo project with sample data; trial activation is measured separately from subscriptions.'
      : 'Route: worksheet. The planned sample is one worksheet or template with clearly labeled quantities and one worked example.',
    'Return: title (a short product name), problem, missingFeature (one missing feature or clearer explanation a presenter can show),',
    'sampleQuestion, plannedSample, decisionRule.',
  ].join(' ');
}

const proposeSchema = z.object({
  themeId: z.string().min(1).max(64),
  route: z.enum(['worksheet', 'software']).default('worksheet'),
});

/**
 * Propose a concept for a theme. Proposing again for the same theme returns the concept it
 * already has. Editors may propose; nothing is public or for sale until the owner releases it.
 */
export async function proposeConcept(ctx: Ctx, input: z.input<typeof proposeSchema>): Promise<Concept> {
  requireRole(ctx, 'editor');
  const { themeId, route } = proposeSchema.parse(input);
  const { theme, evidence } = await getTheme(ctx, themeId);
  if (theme.status === 'dismissed') throw new ValidationError('This theme was set aside. Choose an open theme.');
  const existing = await conceptForTheme(ctx, theme.productId);
  if (existing) return existing;
  if (evidence.length === 0) throw new ValidationError('This theme has no permitted requests yet.');

  ensureCreationSimulators();
  const { data } = await generateJson(ctx, {
    purpose: 'creation.concept',
    workflow: 'product_research',
    system: CONCEPT_SYSTEM,
    documents: [
      { id: theme.id, label: 'Request theme', text: `Task: ${theme.task}\nSummary: ${theme.summary}\nRepeated requests: ${evidence.length}` },
      ...evidence.slice(0, 60).map((e) => ({ id: e.id, label: e.sourceLabel || e.kind, text: e.text })),
    ],
    instruction: conceptInstruction(route),
    schema: ConceptAnswerSchema,
  });

  // Model text is untrusted: strip anything that looks like personal data before storing it.
  const clean = (s: string, max: number) => redactText(s).text.trim().slice(0, max);
  return ctx.db(async (tx) => {
    const [locked] = await tx
      .select()
      .from(requestThemes)
      .where(and(eq(requestThemes.id, theme.id), eq(requestThemes.workspaceId, ctx.workspaceId)))
      .limit(1)
      .for('update');
    if (!locked) throw new NotFoundError('Theme');
    const raced = await conceptForTheme(ctx, locked.productId);
    if (raced) return raced;

    const product = await createProduct(ctx, {
      name: clean(data.title, 120) || theme.task.slice(0, 120),
      mode: 'creation',
      kind: route === 'software' ? 'software' : 'concept',
      ownerNote: `Concept from the request theme "${theme.task}".`,
    });
    const [concept] = await tx
      .insert(concepts)
      .values({
        id: newId('concept'),
        workspaceId: ctx.workspaceId,
        productId: product.id,
        problem: clean(data.problem, 800),
        sampleQuestion: clean(data.sampleQuestion, 400),
        sampleQuestionIsHypothetical: true,
        sampleDescription: clean(data.plannedSample, 600),
        decisionRule: clean(data.decisionRule, 600),
        missingFeature: clean(data.missingFeature, 600),
        alternatives: [],
        validation: 'unvalidated',
        stage: 'choose',
        createdAt: ctx.now(),
        updatedAt: ctx.now(),
      })
      .returning();
    await tx.update(requestThemes).set({ productId: product.id, status: 'chosen' }).where(eq(requestThemes.id, theme.id));
    await logActivity(ctx, {
      workflow: 'product_research',
      action: 'concept.proposed',
      subjectType: 'concept',
      subjectId: concept!.id,
      productId: product.id,
      summary: `Proposed the concept "${product.name}" from ${evidence.length} request${evidence.length === 1 ? '' : 's'}. It is unvalidated until demand is tested.`,
      detail: { themeId: theme.id, route, repeatedRequests: evidence.length },
    });
    return concept!;
  });
}

async function conceptForTheme(ctx: Ctx, productId: string | null): Promise<Concept | null> {
  if (!productId) return null;
  const rows = await ctx.db((tx) =>
    tx
      .select()
      .from(concepts)
      .where(and(eq(concepts.workspaceId, ctx.workspaceId), eq(concepts.productId, productId)))
      .limit(1),
  );
  return rows[0] ?? null;
}

/** One concept of this workspace, or NotFoundError. */
export async function getConcept(ctx: Ctx, conceptId: string): Promise<Concept> {
  requireRole(ctx, 'viewer');
  const rows = await ctx.db((tx) =>
    tx
      .select()
      .from(concepts)
      .where(and(eq(concepts.id, conceptId), eq(concepts.workspaceId, ctx.workspaceId)))
      .limit(1),
  );
  if (!rows[0]) throw new NotFoundError('Concept');
  return rows[0];
}

export async function listConcepts(ctx: Ctx): Promise<Concept[]> {
  requireRole(ctx, 'viewer');
  return ctx.db((tx) =>
    tx
      .select()
      .from(concepts)
      .where(eq(concepts.workspaceId, ctx.workspaceId))
      .orderBy(desc(concepts.createdAt), desc(concepts.id)),
  );
}

const alternativeSchema = z.object({
  name: z.string().trim().min(1, 'Name the alternative.').max(120),
  note: z.string().trim().max(400).default(''),
  url: z
    .string()
    .trim()
    .max(500)
    .refine((u) => /^https?:\/\/[^\s]+$/i.test(u), 'A link starts with http:// or https://.')
    .optional(),
});

const updateSchema = z.object({
  problem: z.string().trim().min(3).max(800).optional(),
  missingFeature: z.string().trim().max(600).optional(),
  sampleQuestion: z.string().trim().min(3).max(400).optional(),
  plannedSample: z.string().trim().min(3).max(600).optional(),
  decisionRule: z.string().trim().min(3).max(600).optional(),
  alternatives: z.array(alternativeSchema).max(12).optional(),
});

export type ConceptUpdate = z.input<typeof updateSchema>;

/** A person edits the card: public alternatives (owner-entered), wording, the decision rule. */
export async function updateConcept(ctx: Ctx, conceptId: string, patch: ConceptUpdate): Promise<Concept> {
  requireRole(ctx, 'editor');
  const parsed = updateSchema.safeParse(patch);
  if (!parsed.success) {
    throw new ValidationError(parsed.error.issues[0]?.message ?? 'Check the concept and try again.', {
      fieldErrors: z.flattenError(parsed.error).fieldErrors,
    });
  }
  // Typed text goes into model prompts (sample, offer terms): names and contact details are
  // removed before it is stored, as for imported requests.
  const clean = (s: string | undefined) => (s === undefined ? undefined : redactText(s).text.trim());
  const data = {
    ...parsed.data,
    problem: clean(parsed.data.problem),
    missingFeature: clean(parsed.data.missingFeature),
    sampleQuestion: clean(parsed.data.sampleQuestion),
    plannedSample: clean(parsed.data.plannedSample),
    decisionRule: clean(parsed.data.decisionRule),
    alternatives: parsed.data.alternatives?.map((a) => ({ ...a, note: redactText(a.note).text.trim() })),
  };
  const fields = Object.keys(parsed.data);
  const concept = await getConcept(ctx, conceptId);
  if (concept.stage === 'released') throw new ValidationError('This concept was released. Edit the product record instead.');
  return ctx.db(async (tx) => {
    const [row] = await tx
      .update(concepts)
      .set({
        ...(data.problem !== undefined ? { problem: data.problem } : {}),
        ...(data.missingFeature !== undefined ? { missingFeature: data.missingFeature } : {}),
        ...(data.sampleQuestion !== undefined ? { sampleQuestion: data.sampleQuestion, sampleQuestionIsHypothetical: true } : {}),
        ...(data.plannedSample !== undefined ? { sampleDescription: data.plannedSample } : {}),
        ...(data.decisionRule !== undefined ? { decisionRule: data.decisionRule } : {}),
        ...(data.alternatives !== undefined
          ? { alternatives: data.alternatives.map((a) => ({ name: a.name, note: a.note, ...(a.url ? { url: a.url } : {}) })) }
          : {}),
        updatedAt: ctx.now(),
      })
      .where(and(eq(concepts.id, concept.id), eq(concepts.workspaceId, ctx.workspaceId)))
      .returning();
    await logActivity(ctx, {
      workflow: 'product_research',
      action: 'concept.updated',
      subjectType: 'concept',
      subjectId: concept.id,
      productId: concept.productId,
      summary: `Updated the concept card (${fields.join(', ') || 'no fields'}).`,
      detail: { fields },
    });
    return row!;
  });
}

/** Add one public alternative to the card. */
export async function addAlternative(ctx: Ctx, conceptId: string, alternative: z.input<typeof alternativeSchema>): Promise<Concept> {
  const concept = await getConcept(ctx, conceptId);
  const next = [...concept.alternatives, alternativeSchema.parse(alternative)];
  return updateConcept(ctx, conceptId, { alternatives: next });
}

/**
 * Mark a concept as the software route (REQUIREMENTS N7): an existing software product with an
 * authorized demo project, measured by trial activation separately from subscriptions. Data
 * only. A concept proposed with route "software" already is one.
 */
export async function markSoftwareRoute(ctx: Ctx, conceptId: string): Promise<{ route: ConceptRoute; measurement: typeof SOFTWARE_MEASUREMENT }> {
  requireRole(ctx, 'editor');
  const concept = await getConcept(ctx, conceptId);
  if ((await conceptRoute(ctx, concept)) === 'software') return { route: 'software', measurement: SOFTWARE_MEASUREMENT };
  await ctx.db(async () => {
    await logActivity(ctx, {
      workflow: 'product_research',
      action: 'concept.software_route',
      subjectType: 'concept',
      subjectId: concept.id,
      productId: concept.productId,
      summary: 'Marked the concept as software: trial activation is measured separately from subscriptions.',
      detail: { ...SOFTWARE_MEASUREMENT },
    });
  });
  return { route: 'software', measurement: SOFTWARE_MEASUREMENT };
}

/** Worksheet or software: the product kind, or a later software-route mark. */
export async function conceptRoute(ctx: Ctx, concept: Concept, product?: Pick<Product, 'kind'> | null): Promise<ConceptRoute> {
  const p = product ?? (await getProduct(ctx, concept.productId));
  if (p?.kind === 'software') return 'software';
  const entries = await listActivity(ctx, { subject: { type: 'concept', id: concept.id }, limit: 100 });
  return entries.some((e) => e.action === 'concept.software_route') ? 'software' : 'worksheet';
}

/** Concepts whose product is one of these ids (for joining themes to cards). */
export async function conceptsByProduct(ctx: Ctx): Promise<Map<string, Concept>> {
  const rows = await listConcepts(ctx);
  return new Map(rows.map((c) => [c.productId, c]));
}

/** Set stage/validation (internal; callers log their own activity in the same transaction). */
export async function setConceptState(
  ctx: Ctx,
  conceptId: string,
  patch: Partial<Pick<Concept, 'stage' | 'validation' | 'sampleAssetId' | 'sampleSlug' | 'termsReviewed' | 'deliveryReviewed'>>,
): Promise<Concept> {
  return ctx.db(async (tx) => {
    const [row] = await tx
      .update(concepts)
      .set({ ...patch, updatedAt: ctx.now() })
      .where(and(eq(concepts.id, conceptId), eq(concepts.workspaceId, ctx.workspaceId)))
      .returning();
    if (!row) throw new NotFoundError('Concept');
    return row;
  });
}

/** Count of requests linked to the theme(s) that led to this concept: "repeated requests". */
export async function repeatedRequests(ctx: Ctx, productId: string): Promise<number> {
  const [row] = await ctx.db((tx) =>
    tx
      .select({ n: sql<number>`count(*)::int` })
      .from(requestEvidence)
      .innerJoin(requestThemes, eq(requestThemes.id, requestEvidence.themeId))
      .where(
        and(
          eq(requestEvidence.workspaceId, ctx.workspaceId),
          eq(requestThemes.workspaceId, ctx.workspaceId),
          eq(requestThemes.productId, productId),
          eq(requestEvidence.permitted, true),
        ),
      ),
  );
  return Number(row?.n ?? 0);
}
