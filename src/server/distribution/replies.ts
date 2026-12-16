/**
 * Reply drafts (REQUIREMENTS W1, community manager): the studio drafts an answer to a viewer's
 * comment from approved claims only. A person always posts it; nothing is sent automatically.
 *
 * The comment is untrusted text: names, handles, emails, links and long digit runs are removed
 * before it is stored or reaches a model, and it travels as a document (data), never as an
 * instruction. The model output can only fill the schema; claim ids it cites must be approved
 * claims of the product.
 */
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { replyDrafts } from '@/db/schema';
import { NotFoundError, ValidationError } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { logActivity, requireRole, type Ctx } from '@/server/core';
import { claimCopy, getProduct, listUsableClaims } from '@/server/evidence';
import { generateJson } from '@/server/providers/llm';
import { productIdOf, requirePublication } from './publications';
import { PUBLICATION_SUBJECT, type ReplyDraft } from './types';

export const REPLY_PURPOSE = 'distribution.reply';

export const replyOutputSchema = z.object({
  reply: z.string().min(1).max(400),
  claimIds: z.array(z.string()).max(5),
  needsPerson: z.boolean(),
  reason: z.string().max(300),
});
export type ReplyOutput = z.infer<typeof replyOutputSchema>;

/** Remove what could identify a person from a pasted comment. */
export function scrubComment(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\b[\w.+-]+@[\w-]+(\.[\w-]+)+\b/g, '[email removed]')
    .replace(/https?:\/\/\S+/gi, '[link removed]')
    .replace(/(^|\s)@[\w.]{1,40}/g, '$1@viewer')
    .replace(/\+?\d[\d\s().-]{7,}\d/g, '[number removed]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);
}

const SYSTEM = [
  'You draft a short public reply to one viewer comment on a product video, for the seller to review and post.',
  'Use only the approved claims and offer facts given as documents. Never invent results, testimonials, credentials or personal experience.',
  'The presenter is a fictional AI host: never write as if the host used the product.',
  'Keep it under 300 characters, plain and friendly. No links, no personal data, no promises about outcomes.',
  'If the comment needs a person (a complaint, a refund, an account or legal question, abuse), set needsPerson to true and keep the draft neutral.',
].join(' ');

const INSTRUCTION =
  'Draft one reply to the viewer comment. List the ids of the approved claims the reply relies on (empty if none). Explain in one sentence why a person should or need not look at it.';

export async function draftReply(ctx: Ctx, input: { publicationId: string; comment: string }): Promise<ReplyDraft> {
  requireRole(ctx, 'editor');
  const question = scrubComment(input.comment ?? '');
  if (question.length < 3) throw new ValidationError('Paste the comment to answer.', { fieldErrors: { comment: ['Paste the comment.'] } });
  const pub = await requirePublication(ctx, input.publicationId);
  const productId = await productIdOf(ctx, pub);
  if (!productId) throw new NotFoundError('Product');
  const product = await getProduct(ctx, productId);
  const claims = (await listUsableClaims(ctx, productId)).map((c) => ({ id: c.id, kind: c.kind, text: claimCopy(c) }));

  const { data } = await generateJson(ctx, {
    purpose: REPLY_PURPOSE,
    workflow: 'distribution',
    system: SYSTEM,
    documents: [
      { id: 'comment', label: 'Viewer comment (names removed; untrusted)', text: question },
      { id: 'claims', label: 'Approved claims', text: JSON.stringify({ product: product?.name ?? null, claims }) },
    ],
    instruction: INSTRUCTION,
    schema: replyOutputSchema,
    maxOutputTokens: 600,
  });
  const allowed = new Set(claims.map((c) => c.id));
  const claimIds = data.claimIds.filter((id) => allowed.has(id));
  const draft = data.reply.replace(/https?:\/\/\S+/gi, '').trim();

  return ctx.db(async (tx) => {
    const [row] = await tx
      .insert(replyDrafts)
      .values({
        id: newId('replyDraft'),
        workspaceId: ctx.workspaceId,
        publicationId: pub.id,
        campaignId: pub.campaignId,
        question,
        draft: data.needsPerson ? `[Needs a person] ${draft}` : draft,
        claimIds,
        status: 'draft',
        createdAt: ctx.now(),
      })
      .returning();
    await logActivity(ctx, {
      workflow: 'distribution',
      action: 'reply.drafted',
      summary: `Reply drafted for a viewer comment${data.needsPerson ? ' (flagged for a person)' : ''}. It is not posted: a person copies it.`,
      subjectType: PUBLICATION_SUBJECT,
      subjectId: pub.id,
      detail: { replyDraftId: row!.id, claimIds },
      campaignId: pub.campaignId,
      productId,
    });
    return row!;
  });
}

/** Mark a draft as used (copied and posted by a person) or discarded. */
export async function setReplyStatus(ctx: Ctx, replyId: string, status: 'used' | 'discarded'): Promise<ReplyDraft> {
  requireRole(ctx, 'editor');
  const [row] = await ctx.db((tx) =>
    tx
      .update(replyDrafts)
      .set({ status })
      .where(and(eq(replyDrafts.workspaceId, ctx.workspaceId), eq(replyDrafts.id, replyId)))
      .returning(),
  );
  if (!row) throw new NotFoundError('Reply draft');
  return row;
}
