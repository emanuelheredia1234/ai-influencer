import { notFound } from 'next/navigation';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';

/**
 * Catches every address under /app that no other route matches, so a mistyped or outdated
 * console link shows the console's own "not found" page, with the navigation still around
 * it, instead of the bare site-wide one. Real routes always win over this one.
 *
 * It lives in the (unmatched) route group, outside the console's loading.tsx, so the
 * response status is 404 and not a streamed 200 (see ../layout.tsx).
 */
export default async function MissingConsolePage() {
  await getPageCtx();
  notFound();
}
