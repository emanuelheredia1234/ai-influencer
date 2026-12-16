import { eq } from 'drizzle-orm';
import { withSystem } from '@/db/client';
import { users } from '@/db/schema';
import { env } from '@/lib/env';

export interface SignupState {
  /** True when the registration form can succeed. */
  open: boolean;
  /** True when nobody has registered yet: the next account becomes the first owner. */
  firstAccount: boolean;
}

/**
 * Whether registration is open, so the pages can say so before anyone fills in a form.
 * `registerAccount` in core remains the authority and applies the same rule on submit: the
 * first real account may always register; later ones only with ALLOW_SIGNUP=true.
 */
export async function signupState(): Promise<SignupState> {
  const rows = await withSystem((tx) => tx.select({ id: users.id }).from(users).where(eq(users.isDemo, false)).limit(1));
  const firstAccount = rows.length === 0;
  return { open: firstAccount || env.allowSignup, firstAccount };
}
