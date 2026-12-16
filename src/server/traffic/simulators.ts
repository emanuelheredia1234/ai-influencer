/**
 * Deterministic model stand-ins owned by the traffic domain. Called once at boot by
 * src/server/register.ts.
 *
 * Traffic makes no model calls: links, attribution and test decisions are rules in code, and a
 * new landing page starts from the offer's own facts (`draftContentFromOffer`). If a model
 * purpose is added here later, its simulator must be registered in this function.
 */
export function registerTrafficSimulators(): void {
  // No model purposes in this domain.
}
