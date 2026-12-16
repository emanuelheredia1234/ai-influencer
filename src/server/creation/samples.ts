/**
 * The private sample (REQUIREMENTS N3): one worksheet or template with checked examples and
 * instructions, stored as a private asset and shared through an unguessable `/s/<slug>` page
 * (noindex) with a voluntary sign-up form.
 *
 * The model proposes the content (purpose `creation.sample`); code recomputes every example
 * step, refuses content that carries contact details, records the sources-and-rights check,
 * renders the PDF and stores it. The asset is never `publicOk`: only someone holding the slug
 * can open it, and each download is written to the access log.
 */
import { and, eq } from 'drizzle-orm';
import { withSystem } from '@/db/client';
import { concepts } from '@/db/schema';
import { BlockedError, NotFoundError, ValidationError } from '@/lib/errors';
import { newSecretToken } from '@/lib/ids';
import { createAsset, deleteAsset, getAsset, listMemberships, getObject, logAccess, logActivity, publicCtx, requireRole, type Asset, type Ctx } from '@/server/core';
import { getProduct } from '@/server/evidence';
import { generateJson } from '@/server/providers/llm';
import { ensureCreationSimulators } from './simulators';
import { checkStep } from './arithmetic';
import { conceptRoute, getConcept, setConceptState } from './concepts';
import { recordDemandSignal, recordSignup, type SignupInput, type SignupOutcome } from './demand';
import { readProductName } from './external-reads';
import { renderSamplePdf } from './pdf';
import { rightsCheckedText, scanSourcesAndRights, sourcesCheckedText } from './rights';
import { redactText } from './redact';
import { SampleAnswerSchema, SIGNUP_CONSENT_TEXT, type Concept, type ConceptRoute, type SampleAnswer, type SampleChecklist, type SampleContent } from './types';

/** 32 base32 characters: 160 bits, the same strength as other public tokens. */
export const SAMPLE_SLUG_PATTERN = /^[a-z2-7]{32}$/;

const SAMPLE_SYSTEM = [
  'You write one small, practical sample for a product idea: a worksheet or template a person can fill in.',
  'Use plain, specific language. Every quantity the person fills in has a clear label and a unit.',
  'The worked example uses only numbers you state, and each step gives an arithmetic expression using digits,',
  '+ - * / and parentheses (ceil, floor and round are allowed) and the result to two decimals. The studio recomputes every step.',
  'Do not include names, contact details, links, brand names, quotes from customers or outcome promises.',
].join(' ');

function sampleInstruction(route: ConceptRoute): string {
  return route === 'software'
    ? 'Write the sample for the software route: a short walkthrough of an authorized demo project with sample data. ' +
        'Fields are the inputs of the demo project; the example shows one full run with sample data. Return title, intro, instructions, fields, example.'
    : 'Write the sample worksheet described in the concept: instructions, the labeled quantities to fill in, and one worked example. ' +
        'Return title, intro, instructions, fields, example.';
}

export interface StepProblem {
  step: string;
  problem: string;
}

/** Recompute each step; returns the steps that do not add up. Pure. */
export function verifySample(sample: SampleAnswer): StepProblem[] {
  const problems: StepProblem[] = [];
  for (const step of sample.example.steps) {
    const check = checkStep(step.expression, step.result);
    if (!check.ok) problems.push({ step: step.label, problem: check.problem ?? 'Does not add up.' });
  }
  return problems;
}

/** Every text of the sample: used for the personal-data check. */
function sampleTexts(sample: SampleAnswer): string[] {
  return [
    sample.title,
    sample.intro,
    ...sample.instructions,
    ...sample.fields.flatMap((f) => [f.label, f.unit, f.hint]),
    sample.example.description,
    ...sample.example.steps.flatMap((s) => [s.label, s.unit]),
  ];
}

export interface BuiltSample {
  concept: Concept;
  asset: Asset;
  slug: string;
  content: SampleContent;
  created: boolean;
}

function contentOf(asset: Asset): SampleContent | null {
  const raw = (asset.meta as { sample?: SampleContent }).sample;
  return raw && typeof raw === 'object' && Array.isArray(raw.instructions) ? raw : null;
}

/**
 * "Build a private sample". Returns the existing sample unless `rebuild` is set; a rebuilt
 * sample keeps its link, so people already invited still reach it.
 */
export async function buildSample(ctx: Ctx, conceptId: string, opts: { rebuild?: boolean } = {}): Promise<BuiltSample> {
  requireRole(ctx, 'editor');
  const concept = await getConcept(ctx, conceptId);
  if (concept.stage === 'released') throw new ValidationError('This concept was already released as a product.');
  if (concept.sampleAssetId && concept.sampleSlug && !opts.rebuild) {
    const asset = await getAsset(ctx, concept.sampleAssetId);
    const content = asset ? contentOf(asset) : null;
    if (asset && content) return { concept, asset, slug: concept.sampleSlug, content, created: false };
  }
  const product = await getProduct(ctx, concept.productId);
  if (!product) throw new NotFoundError('Product');
  const route = await conceptRoute(ctx, concept, product);

  ensureCreationSimulators();
  const { data } = await generateJson(ctx, {
    purpose: 'creation.sample',
    workflow: 'product_research',
    system: SAMPLE_SYSTEM,
    documents: [
      {
        id: concept.id,
        label: 'Concept card',
        // Redacted again here: cards stored before typed text was redacted must not leak either.
        text: redactText(
          [
            `Product idea: ${product.name}`,
            `Problem: ${concept.problem}`,
            `Missing feature or clearer explanation: ${concept.missingFeature}`,
            `Planned sample: ${concept.sampleDescription}`,
          ].join('\n'),
        ).text,
      },
    ],
    instruction: sampleInstruction(route),
    schema: SampleAnswerSchema,
  });

  const problems = verifySample(data);
  const personal = sampleTexts(data).some((t) => redactText(t).changed);
  const rights = scanSourcesAndRights(sampleTexts(data));
  if (problems.length > 0 || personal || rights.length > 0) {
    const reason =
      problems.length > 0
        ? `The draft sample was not stored: ${problems.length} example step${problems.length === 1 ? '' : 's'} did not add up.`
        : personal
          ? 'The draft sample was not stored: it contained what looks like a name or contact details.'
          : `The draft sample was not stored: it contained third-party material (${[...new Set(rights.map((f) => f.kind))].join(', ')}).`;
    await ctx.db(() =>
      logActivity(ctx, {
        workflow: 'product_research',
        action: 'sample.blocked',
        subjectType: 'concept',
        subjectId: concept.id,
        productId: concept.productId,
        summary: reason,
        // Excerpts only for rights findings: a personal-data finding is never copied into the log.
        detail: { problems, personalData: personal, rights: personal ? rights.map((f) => ({ kind: f.kind })) : rights },
      }),
    );
    if (problems.length > 0) {
      throw new BlockedError('sample_unverified', `The worked example does not add up (${problems.map((p) => p.step).join(', ')}). Build the sample again.`, { problems });
    }
    if (personal) throw new BlockedError('sample_personal_data', 'The draft sample contained what looks like a name or contact details. Build the sample again.');
    throw new BlockedError(
      'missing_rights',
      'The draft sample quoted or named third-party material (a brand, a quote, a testimonial or copied text). Only original material can be shared. Build the sample again.',
      { findings: rights.map((f) => f.kind) },
    );
  }

  const content: SampleContent = { ...data, route, verifiedSteps: data.example.steps.length };
  const checklist: SampleChecklist = {
    examplesVerified: true,
    personalData: 'none_found',
    thirdPartyMaterial: 'none_found',
    sources: sourcesCheckedText(),
    rights: rightsCheckedText(ctx.workspace.name),
    checkedAt: ctx.now().toISOString(),
  };
  const bytes = await renderSamplePdf(content, { productName: product.name, sellerName: ctx.workspace.name, sampleData: ctx.workspace.isDemo });
  const asset = await createAsset(ctx, {
    kind: 'sample_doc',
    label: `${product.name}: private sample`,
    bytes,
    mime: 'application/pdf',
    productId: product.id,
    meta: { purpose: 'creation.sample', conceptId: concept.id, sample: content, checklist },
  });

  // The model call and the PDF ran outside any transaction, so another build of this concept may
  // have finished meanwhile (a double click, two editors). Lock the concept row and decide from
  // what is stored now: the first stored sample wins and keeps its link; this build's file is
  // removed again, so there is one sample and one working link.
  const outcome = await ctx.db(async (tx) => {
    const [locked] = await tx
      .select()
      .from(concepts)
      .where(and(eq(concepts.id, concept.id), eq(concepts.workspaceId, ctx.workspaceId)))
      .limit(1)
      .for('update');
    if (!locked) throw new NotFoundError('Concept');
    if (locked.sampleAssetId !== concept.sampleAssetId && locked.sampleAssetId && locked.sampleSlug) {
      const winner = await getAsset(ctx, locked.sampleAssetId);
      const winnerContent = winner ? contentOf(winner) : null;
      if (winner && winnerContent) {
        await deleteAsset(ctx, asset.id);
        return { concept: locked, asset: winner, slug: locked.sampleSlug, content: winnerContent, created: false };
      }
    }
    if (locked.stage === 'released') throw new ValidationError('This concept was already released as a product.');
    const slug = locked.sampleSlug ?? newSecretToken();
    const row = await setConceptState(ctx, concept.id, {
      sampleAssetId: asset.id,
      sampleSlug: slug,
      stage: locked.stage === 'release' ? 'release' : 'test',
      validation: locked.validation === 'unvalidated' ? 'testing' : locked.validation,
    });
    await logActivity(ctx, {
      workflow: 'product_research',
      action: locked.sampleAssetId ? 'sample.rebuilt' : 'sample.built',
      subjectType: 'concept',
      subjectId: concept.id,
      productId: concept.productId,
      summary: `Built a private sample for "${product.name}": ${content.verifiedSteps} example step${content.verifiedSteps === 1 ? '' : 's'} checked, sources and rights scanned. Shared only through its private link.`,
      detail: { assetId: asset.id, checklist },
    });
    return { concept: row, asset, slug, content, created: true };
  });
  return outcome;
}

/* ───────────── the public page ───────────── */

interface SlugHit {
  workspaceId: string;
  conceptId: string;
  productId: string;
  sampleAssetId: string | null;
  stage: Concept['stage'];
}

async function resolveSlug(slug: string): Promise<SlugHit | null> {
  if (!SAMPLE_SLUG_PATTERN.test(slug)) return null;
  const rows = await withSystem((tx) =>
    tx
      .select({ workspaceId: concepts.workspaceId, conceptId: concepts.id, productId: concepts.productId, sampleAssetId: concepts.sampleAssetId, stage: concepts.stage })
      .from(concepts)
      .where(eq(concepts.sampleSlug, slug))
      .limit(1),
  );
  return rows[0] ?? null;
}

export interface PublicSample {
  slug: string;
  sellerName: string;
  isDemo: boolean;
  productName: string;
  content: SampleContent;
  consentText: string;
  /** True once the full product has been released. */
  released: boolean;
}

/**
 * The private sample behind a slug, for the anonymous `/s/[slug]` page; null for anything
 * unknown. Holds no ids, no counts and no personal data.
 */
export async function getSampleBySlug(slug: string, opts: { now?: () => Date } = {}): Promise<PublicSample | null> {
  const hit = await resolveSlug(slug);
  if (!hit?.sampleAssetId) return null;
  const ctx = await publicCtx(hit.workspaceId, opts);
  const asset = await getAsset(ctx, hit.sampleAssetId);
  const content = asset ? contentOf(asset) : null;
  if (!asset || !content) return null;
  const productName = (await readProductName(ctx, hit.productId)) ?? content.title;
  return {
    slug,
    sellerName: ctx.workspace.name,
    isDemo: ctx.workspace.isDemo,
    productName,
    content,
    consentText: SIGNUP_CONSENT_TEXT,
    released: hit.stage === 'released',
  };
}

/** The sample PDF behind a slug. Each download is recorded in the access log. Outside any scope. */
export async function readSamplePdfBySlug(slug: string, opts: { now?: () => Date } = {}): Promise<{ bytes: Buffer; fileName: string } | null> {
  const hit = await resolveSlug(slug);
  if (!hit?.sampleAssetId) return null;
  const ctx = await publicCtx(hit.workspaceId, opts);
  const asset = await getAsset(ctx, hit.sampleAssetId);
  if (!asset || asset.kind !== 'sample_doc' || asset.mime !== 'application/pdf') return null;
  const bytes = await getObject(hit.workspaceId, asset.storageKey);
  if (!bytes) return null;
  await logAccess(
    {
      workspaceId: hit.workspaceId,
      actorType: 'public',
      actorId: null,
      resourceType: 'asset',
      resourceId: asset.id,
      action: 'sample_download',
      decision: 'allow',
      reason: 'private_sample_link',
    },
    { now: ctx.now() },
  );
  const name = ((await readProductName(ctx, hit.productId)) ?? 'sample').replace(/[^A-Za-z0-9 _-]+/g, '').trim().slice(0, 60) || 'sample';
  return { bytes, fileName: `${name} - sample.pdf` };
}

/**
 * Count one open of the sample page by a person outside the workspace. The page sends this
 * once per browser per day (a client-side marker that never leaves the browser), so reloads
 * and back/forward visits are not counted again. A visitor signed in to the studio as a member
 * of this workspace (the owner checking the link) is not counted. Returns whether it counted.
 */
export async function recordSampleOpen(slug: string, opts: { now?: () => Date; viewerUserId?: string | null } = {}): Promise<boolean> {
  const hit = await resolveSlug(slug);
  if (!hit?.sampleAssetId) return false;
  if (opts.viewerUserId) {
    const memberships = await listMemberships(opts.viewerUserId);
    if (memberships.some((m) => m.workspace.id === hit.workspaceId)) return false;
  }
  const ctx = await publicCtx(hit.workspaceId, opts);
  await recordDemandSignal(ctx, { productId: hit.productId, kind: 'sample_open' });
  return true;
}

/** The voluntary sign-up on the sample page. The email goes to `signups` and nowhere else. */
export async function signUpForSample(slug: string, input: SignupInput, opts: { now?: () => Date } = {}): Promise<SignupOutcome> {
  const hit = await resolveSlug(slug);
  if (!hit?.sampleAssetId) throw new NotFoundError('Sample');
  const ctx = await publicCtx(hit.workspaceId, opts);
  return recordSignup(ctx, hit.productId, input);
}
