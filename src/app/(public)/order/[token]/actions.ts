'use server';

import { redirect } from 'next/navigation';
import { z } from 'zod';
import { runAction, type ActionResult } from '@/server/core';
import { issueBuyerDownloadLink } from '@/server/commerce';

const tokenSchema = z.string().regex(/^[a-z2-7]{32}$/, 'This order link is not valid.');

/**
 * The buyer's Download button: issue (or hand out again) a short-lived link for this order and
 * send the browser to it. The order token proves the purchase; no sign-in is involved.
 */
export async function downloadAction(token: string, _previous: ActionResult<never> | null, _formData: FormData): Promise<ActionResult<never>> {
  return runAction(async () => {
    const link = await issueBuyerDownloadLink(tokenSchema.parse(token));
    redirect(link.url);
  });
}
