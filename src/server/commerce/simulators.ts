/**
 * Deterministic model stand-ins owned by the commerce domain. Called once at boot by
 * src/server/register.ts.
 *
 * Commerce makes no model calls: prices, payments, refunds, deliveries and the ledger are
 * application code (ARCHITECTURE §1), so there is no purpose to simulate.
 */
export function registerCommerceSimulators(): void {
  // Intentionally empty: no generateJson purpose is used by commerce.
}
