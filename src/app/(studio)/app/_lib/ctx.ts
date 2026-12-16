import { cache } from 'react';
import { getCtx, type Ctx } from '@/server/core';

/**
 * The signed-in user and their active workspace, for console pages and layouts.
 *
 * Redirects to /login when there is no valid session. Wrapped in React `cache()`, so the
 * layout and every component of one request share a single session lookup. Call it in every
 * page that reads data: layouts are not re-run on each navigation, pages are.
 *
 * Server Actions call `getCtx()` from `@/server/core` directly; they are separate requests.
 */
export const getPageCtx: () => Promise<Ctx> = cache(async () => getCtx());
