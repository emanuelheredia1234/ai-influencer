'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { appUrl } from '@/lib/env';
import { getCtx, parseForm, requireRole, runAction, type ActionResult } from '@/server/core';
import { createConnectUrl, createPublishingProfile, runAccessTest, syncAccounts } from '@/server/distribution';

function refresh(): void {
  revalidatePath('/app/publish/accounts');
  revalidatePath('/app/publish');
}

/** Read profiles and connected accounts from Upload-Post (or the simulator). Editors. */
export async function syncAccountsAction(): Promise<ActionResult<{ detail: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const result = await syncAccounts(ctx);
    refresh();
    return { detail: result.detail };
  });
}

const profileSchema = z.object({ username: z.string({ error: 'Enter a profile name.' }) });

export async function createProfileAction(_previous: ActionResult<{ username: string }> | null, formData: FormData): Promise<ActionResult<{ username: string }>> {
  return runAction(async () => {
    const input = parseForm(profileSchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    await createPublishingProfile(ctx, input.username);
    refresh();
    return { username: input.username };
  });
}

export interface ConnectLinkCreated {
  url: string;
  expiresAt: string;
  simulated: boolean;
}

const connectSchema = z.object({
  profile: z.string({ error: 'Choose a profile.' }),
  platforms: z.array(z.enum(['tiktok', 'instagram', 'youtube'])).min(1, 'Choose at least one platform.'),
});

/** A fresh 48-hour link to Upload-Post's page for connecting accounts. Owner only. */
export async function connectLinkAction(_previous: ActionResult<ConnectLinkCreated> | null, formData: FormData): Promise<ActionResult<ConnectLinkCreated>> {
  return runAction(async () => {
    const input = parseForm(connectSchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const link = await createConnectUrl(ctx, { ...input, redirectUrl: `${appUrl()}/app/publish/accounts?connected=1` });
    // The simulator connects at once; a real profile is read again after the owner returns.
    if (link.simulated) await syncAccounts(ctx);
    refresh();
    return { url: link.url, expiresAt: link.expiresAt.toISOString(), simulated: link.simulated };
  });
}

const testSchema = z.object({
  accountId: z.string().regex(/^acct_[a-z2-7]{16}$/, 'Choose an account.'),
  renderId: z.string({ error: 'Choose an approved video.' }).min(1, 'Choose an approved video.'),
  mode: z.enum(['private', 'draft']).optional(),
});

/** Start the private access test of one account. Owner only. */
export async function accessTestAction(_previous: ActionResult<{ publicationId: string }> | null, formData: FormData): Promise<ActionResult<{ publicationId: string }>> {
  return runAction(async () => {
    const input = parseForm(testSchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const started = await runAccessTest(ctx, input.accountId, { renderId: input.renderId, mode: input.mode });
    refresh();
    return { publicationId: started.publication.id };
  });
}
