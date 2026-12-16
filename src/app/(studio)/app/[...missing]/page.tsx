import { notFound } from 'next/navigation';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';

/**
 * Catches every address under /app that no other route matches, so a mistyped or outdated
 * console link shows the console's own "not found" page, with the navigation still around
 * it, instead of the bare site-wide one. Real routes always win over this one.
 */
export default async function MissingConsolePage() {
  await getPageCtx();
  notFound();
}
