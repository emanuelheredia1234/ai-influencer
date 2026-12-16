'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { ValidationError } from '@/lib/errors';
import { getCtx, requireRole, runAction, type ActionResult } from '@/server/core';
import { importSellerFeed, parseSellerFeedCsv } from '@/server/commerce';

export interface FeedUploadResult {
  created: number;
  updated: number;
  unchanged: number;
  skipped: { line: number; message: string }[];
}

const MAX_BYTES = 1024 * 1024;

/** Owner upload of a seller or affiliate CSV report (REQUIREMENTS O9). */
export async function uploadSellerReportAction(_previous: ActionResult<FeedUploadResult> | null, formData: FormData): Promise<ActionResult<FeedUploadResult>> {
  return runAction(async () => {
    const productId = z.string({ error: 'Choose the product.' }).regex(/^prod_[a-z2-7]{16}$/, 'Choose the product.').safeParse(formData.get('productId'));
    if (!productId.success) throw new ValidationError('Choose the product the report is about.', { fieldErrors: { productId: ['Choose the product.'] } });
    const file = formData.get('report');
    if (!(file instanceof File) || file.size === 0) throw new ValidationError('Choose a CSV file.', { fieldErrors: { report: ['Choose a CSV file.'] } });
    if (file.size > MAX_BYTES) throw new ValidationError('The report is larger than 1 MB. Split it by month.', { fieldErrors: { report: ['At most 1 MB.'] } });
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const parsed = parseSellerFeedCsv(await file.text(), ctx.workspace.settings.currency);
    if (parsed.records.length === 0) {
      throw new ValidationError(parsed.errors[0] ? `No row could be read. Line ${parsed.errors[0].line}: ${parsed.errors[0].message}` : 'The report has no rows.', {
        fieldErrors: { report: ['No readable rows.'] },
      });
    }
    const result = await importSellerFeed(ctx, { productId: productId.data, records: parsed.records, source: 'upload' });
    revalidatePath('/app/orders/feed');
    revalidatePath('/app', 'layout');
    return { created: result.created, updated: result.updated, unchanged: result.unchanged, skipped: parsed.errors.slice(0, 20) };
  });
}
