'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import type { Role } from '@/db/types';
import { appUrl } from '@/lib/env';
import { formatDate } from '@/lib/time';
import { createInvite, getCtx, parseForm, requireRole, revokeInvite, runAction, type ActionResult } from '@/server/core';

export interface InviteCreated {
  email: string;
  role: Role;
  /** The one-time invitation link. It is returned once and never stored in readable form. */
  link: string;
  /** Expiry date in the workspace time zone, e.g. "Dec 23, 2026". */
  expiresOn: string;
}

const inviteSchema = z.object({
  email: z.string({ error: 'Enter an email address.' }),
  role: z.enum(['owner', 'editor', 'viewer'], { error: 'Choose a role.' }),
});

/** Create an invitation and hand back its link for the owner to send. Owner only. */
export async function inviteMemberAction(
  _previous: ActionResult<InviteCreated> | null,
  formData: FormData,
): Promise<ActionResult<InviteCreated>> {
  return runAction(async () => {
    const input = parseForm(inviteSchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const { invite, token } = await createInvite(ctx, input);
    revalidatePath('/app/settings/members');
    return {
      email: invite.email,
      role: invite.role,
      link: `${appUrl()}/invite/${token}`,
      expiresOn: formatDate(invite.expiresAt, ctx.workspace.settings.timezone),
    };
  });
}

/** Withdraw an unanswered invitation. Owner only. */
export async function revokeInviteAction(inviteId: string): Promise<ActionResult<{ revoked: boolean }>> {
  return runAction(async () => {
    const id = z.string().min(1).max(64).parse(inviteId);
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const revoked = await revokeInvite(ctx, id);
    revalidatePath('/app/settings/members');
    return { revoked };
  });
}
