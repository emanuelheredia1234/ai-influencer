'use server';

import { z } from 'zod';
import { formDataToObject, runAction, type ActionResult } from '@/server/core';
import { SAMPLE_SLUG_PATTERN, signUpForSample, type SignupOutcome } from '@/server/creation';
import { ValidationError } from '@/lib/errors';

const formSchema = z.object({
  email: z.string({ error: 'Enter your email address.' }).max(254),
  consent: z.literal('on', { error: 'Tick the box to agree to be emailed about this product.' }),
  wantsFullProduct: z.literal('on').optional(),
});

/**
 * The voluntary sign-up on a private sample page. Anonymous: the slug is the only key. The
 * email is stored in the waitlist and nowhere else (no event, no log line).
 */
export async function signUpAction(slug: string, _previous: ActionResult<SignupOutcome> | null, formData: FormData): Promise<ActionResult<SignupOutcome>> {
  return runAction(async () => {
    if (!SAMPLE_SLUG_PATTERN.test(slug)) throw new ValidationError('This sample link is not valid.');
    const parsed = formSchema.safeParse(formDataToObject(formData));
    if (!parsed.success) {
      throw new ValidationError(parsed.error.issues[0]?.message ?? 'Check the form.', { fieldErrors: z.flattenError(parsed.error).fieldErrors });
    }
    return signUpForSample(slug, { email: parsed.data.email, consent: true, wantsFullProduct: parsed.data.wantsFullProduct === 'on' });
  });
}
