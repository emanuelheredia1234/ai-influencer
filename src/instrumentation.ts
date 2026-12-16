/*
 * Server startup hook. Next calls `register()` once per server process, before it serves
 * requests (`next dev`, `next start`), and not at all during `next build`.
 *
 * This file is compiled for both the Node.js and the Edge runtime, so it must not import
 * anything statically: the Node-only startup code is loaded on demand, behind the runtime check.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  // Belt and braces: a build must never open the database, seed it or start the worker.
  if (process.env.NEXT_PHASE === 'phase-production-build') return;

  const { boot } = await import('@/server/boot');
  // Not awaited on purpose. The server starts answering at once (the front page and the
  // plain health check need no database) while the database is migrated and the worker
  // starts; requests that do need the database wait for the same connection promise.
  // `boot()` runs once per process however often it is called, and logs its own failures.
  void boot().catch((error: unknown) => {
    console.error('[boot] startup failed:', error instanceof Error ? error.message : error);
  });
}
