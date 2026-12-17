/**
 * Shared shapes for provider adapters (ARCHITECTURE §7). Every provider directory exports a
 * `describe<Provider>Connection(ctx)` that returns one `ConnectionStatus`; the Connections page
 * and the "still using test credentials" check (REQUIREMENTS I3) read the list in
 * `connections.ts`.
 */

/**
 * - `live`: real credentials that move real money or post publicly.
 * - `test`: real provider, test-mode credentials (Stripe test key, an unproven publishing key).
 * - `simulated`: no credentials, or a demo workspace; the built-in simulator answers.
 * - `error`: credentials are present but the provider rejected them or could not be reached.
 */
export type ConnectionMode = 'live' | 'test' | 'simulated' | 'error';

export type ConnectionKey = 'database' | 'storage' | 'llm' | 'video' | 'presenter_video' | 'payments' | 'publishing' | 'email';

export interface ConnectionStatus {
  key: ConnectionKey;
  /** Product name shown to the owner: "Stripe", "Upload-Post", "Simulator". */
  label: string;
  mode: ConnectionMode;
  /** One plain sentence: what is connected and what that means for the owner. */
  detail: string;
  /** Where the credential came from. `none` when the simulator is in use. */
  source: 'workspace' | 'environment' | 'none';
  /** Masked credential for recognition (never the secret itself). */
  masked?: string;
  /** What the owner should do next, if anything. */
  action?: string;
}
