'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { ValidationError } from '@/lib/errors';
import { parseMoney } from '@/lib/money';
import { isPeriod } from '@/lib/time';
import { approveBudget, getCtx, parseForm, requireRole, runAction, type ActionResult } from '@/server/core';

const schema = z.object({
  period: z.string({ error: 'The month is missing.' }).refine(isPeriod, { message: 'Use a month like 2027-01.' }),
  cap: z.string({ error: 'Enter the monthly limit.' }).max(20),
  fixed: z.string({ error: 'Enter the fixed tools amount.' }).max(20),
});

/** Amount typed in the workspace currency → integer minor units, or a field error. */
function minorOf(text: string, currency: string, field: 'cap' | 'fixed'): number {
  const minor = parseMoney(text, currency);
  if (minor === null || minor < 0) {
    const message = 'Enter an amount, for example 99.00.';
    throw new ValidationError(message, { fieldErrors: { [field]: [message] } });
  }
  return minor;
}

/** Approve a month's operating limit (owner only). A future month requires its own budget (Q4). */
export async function approveBudgetAction(_previous: ActionResult<{ period: string }> | null, formData: FormData): Promise<ActionResult<{ period: string }>> {
  return runAction(async () => {
    const input = parseForm(schema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const currency = ctx.workspace.settings.currency;
    const budget = await approveBudget(ctx, {
      period: input.period,
      capMinor: minorOf(input.cap, currency, 'cap'),
      fixedMinor: minorOf(input.fixed, currency, 'fixed'),
    });
    revalidatePath('/app/budget');
    revalidatePath('/app', 'layout');
    return { period: budget.period };
  });
}
