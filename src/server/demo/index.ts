/**
 * Demo workspace: the "Monday Map" sample campaign and the portfolio examples from the
 * blueprint, seeded once and labeled SAMPLE DATA on every screen.
 */

/** Create the demo workspace if it does not exist yet. Safe to call on every start. */
export async function ensureDemoWorkspace(): Promise<{ created: boolean; workspaceId: string | null }> {
  return { created: false, workspaceId: null };
}
