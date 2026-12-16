'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { appUrl } from '@/lib/env';
import { getCtx, parseForm, requireRole, runAction, type ActionResult } from '@/server/core';
import { checkExternalDestination, createLink, setLinkEnabled } from '@/server/traffic';

export interface LinkCreated {
  slug: string;
  url: string;
  code: string;
}

const optionalId = z.string().max(64).optional();

const createSchema = z
  .object({
    placementCode: z.string({ error: 'Enter a placement code, for example P1.' }).trim().min(1, 'Enter a placement code, for example P1.'),
    kind: z.enum(['placement', 'profile_shared', 'test'], { error: 'Choose what the link is for.' }).default('placement'),
    campaignId: optionalId,
    creativeId: optionalId,
    landingPageId: optionalId,
    externalUrl: z.string().trim().max(2000).optional(),
    channel: z.enum(['tiktok', 'instagram', 'youtube', 'owned_web', 'email']).optional(),
    slug: z.string().trim().max(48).optional(),
  })
  .refine((v) => Boolean(v.landingPageId) !== Boolean(v.externalUrl), {
    message: 'Choose a landing page or enter a seller address, not both.',
    path: ['externalUrl'],
  });

/** Create a tracked link. External destinations are opened once (safely) before the link exists. */
export async function createLinkAction(_previous: ActionResult<LinkCreated> | null, formData: FormData): Promise<ActionResult<LinkCreated>> {
  return runAction(async () => {
    const input = parseForm(createSchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    // Network check outside any transaction; the demo workspace never leaves the building.
    const destinationCheck =
      input.externalUrl && !ctx.workspace.isDemo
        ? await checkExternalDestination(input.externalUrl, { now: ctx.now(), allowHosts: ctx.workspace.settings.allowedImportHosts })
        : null;
    const link = await createLink(ctx, {
      placementCode: input.placementCode,
      kind: input.kind,
      campaignId: input.campaignId ?? null,
      creativeId: input.creativeId ?? null,
      channel: input.channel ?? null,
      slug: input.slug ?? null,
      destination: input.externalUrl ? { kind: 'external', url: input.externalUrl } : { kind: 'landing_page', landingPageId: input.landingPageId! },
      destinationCheck,
    });
    revalidatePath('/app/links');
    return { slug: link.slug, code: link.code, url: `${appUrl()}/go/${link.slug}` };
  });
}

/** Stop or restart a link. */
export async function setLinkEnabledAction(linkId: string, enabled: boolean): Promise<ActionResult<{ status: string }>> {
  return runAction(async () => {
    const id = z.string().min(1).max(64).parse(linkId);
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const link = await setLinkEnabled(ctx, id, enabled);
    revalidatePath('/app/links');
    return { status: link.status };
  });
}
