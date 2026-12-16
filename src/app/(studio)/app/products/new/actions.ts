'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { isAppError } from '@/lib/errors';
import { getCtx, parseForm, requireRole, runAction, type ActionResult } from '@/server/core';
import { createProduct, importUrlSource } from '@/server/evidence';

export interface ProductCreated {
  productId: string;
  /** Set when the product was created but its page could not be imported. */
  urlMessage: string | null;
}

const schema = z.object({
  name: z.string({ error: 'Enter the product name.' }).trim().min(1, 'Enter the product name.').max(120, 'Keep the name under 120 characters.'),
  mode: z.enum(['promotion', 'creation'], { error: 'Choose what you want to do.' }),
  kind: z.enum(['document', 'software', 'physical', 'affiliate', 'concept'], { error: 'Choose what kind of product it is.' }),
  url: z.string().trim().max(2000, 'That address is too long.').optional(),
  urlRole: z.enum(['page', 'checkout']).default('page'),
  ownerNote: z.string().trim().max(1000).optional(),
});

/**
 * Step one of "Promote a product" (REQUIREMENTS S1): create the product and import its page.
 * The file, when there is one, is uploaded to /api/uploads by the form afterwards.
 */
export async function createProductAction(_previous: ActionResult<ProductCreated> | null, formData: FormData): Promise<ActionResult<ProductCreated>> {
  return runAction(async () => {
    const input = parseForm(schema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const product = await createProduct(ctx, { name: input.name, mode: input.mode, kind: input.kind, ownerNote: input.ownerNote });
    let urlMessage: string | null = null;
    if (input.url) {
      try {
        await importUrlSource(ctx, product.id, input.url, { role: input.urlRole });
      } catch (error) {
        if (!isAppError(error)) throw error;
        urlMessage = `The product was created, but the page could not be imported: ${error.message}`;
      }
    }
    revalidatePath('/app/products');
    return { productId: product.id, urlMessage };
  });
}
