/**
 * The model simulator: no network, no key, deterministic. Each domain registers one handler
 * per `purpose`; the handler gets the same input a real model would and returns a value that
 * must pass the caller's schema. There is no generic guess: a purpose without a handler fails
 * with LlmError('no_simulator').
 *
 * Handlers are code, not state, so a process-wide registry is fine (nothing the simulator
 * returns depends on earlier calls).
 */
import type { WorkflowName } from '@/db/types';
import type { LlmDocument } from './prompt';

export const SIMULATOR_MODEL = 'simulator-1';

export interface SimulatorInput {
  purpose: string;
  workflow: WorkflowName;
  system: string;
  documents: readonly LlmDocument[];
  instruction: string;
  /** The context clock at the time of the call. Use it instead of the wall clock. */
  now: Date;
  workspaceId: string;
}

/** Returns a candidate value; `generateJson` validates it against the caller's schema. */
export type SimulatorHandler = (input: SimulatorInput) => unknown | Promise<unknown>;

const handlers = new Map<string, SimulatorHandler>();

/**
 * Register the deterministic stand-in for one purpose. Registering again replaces the handler
 * (module reloads in dev). Returns a function that removes it (tests).
 */
export function registerSimulator(purpose: string, handler: SimulatorHandler): () => void {
  if (!/^[a-z][a-z0-9_.:-]{0,79}$/.test(purpose)) {
    throw new Error(`registerSimulator: "${purpose}" is not a valid purpose (lowercase, digits, _ . : -).`);
  }
  handlers.set(purpose, handler);
  return () => {
    if (handlers.get(purpose) === handler) handlers.delete(purpose);
  };
}

export function getSimulatorHandler(purpose: string): SimulatorHandler | null {
  return handlers.get(purpose) ?? null;
}

/** Purposes that have a simulator handler, sorted (diagnostics). */
export function listSimulatedPurposes(): string[] {
  return [...handlers.keys()].sort();
}
