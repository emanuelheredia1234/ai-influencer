/**
 * Whether this server process has finished preparing the sample workspaces (the demo seed).
 * `boot()` sets it once `ensureDemoWorkspace()` succeeds; the landing page reads it to link the
 * samples' public pages only once they exist, without asking the database.
 *
 * The flag lives on `globalThis`: Next can load one module more than once in a process (the
 * startup hook and the app routes are separate bundles), and both must see the same value.
 */
const state = globalThis as unknown as { __studioDemoReady?: boolean };

export function markDemoReady(): void {
  state.__studioDemoReady = true;
}

export function isDemoReady(): boolean {
  return state.__studioDemoReady === true;
}
