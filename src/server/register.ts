/**
 * Boot-time registration of every domain's job handlers and model simulators.
 * Idempotent: safe to call from the web process, the worker script, tests and the seed.
 *
 * Domains never edit this file; each one fills in its own `jobs.ts` and `simulators.ts`.
 */
import { registerCommerceJobs } from './commerce/jobs';
import { registerCommerceSimulators } from './commerce/simulators';
import { registerCreationJobs } from './creation/jobs';
import { registerCreationSimulators } from './creation/simulators';
import { registerCreativeJobs } from './creative/jobs';
import { registerCreativeSimulators } from './creative/simulators';
import { registerDistributionJobs } from './distribution/jobs';
import { registerDistributionSimulators } from './distribution/simulators';
import { registerEvidenceJobs } from './evidence/jobs';
import { registerEvidenceSimulators } from './evidence/simulators';
import { registerMeasurementJobs } from './measurement/jobs';
import { registerMeasurementSimulators } from './measurement/simulators';
import { registerOperationsJobs } from './operations/jobs';
import { registerOperationsSimulators } from './operations/simulators';
import { registerTrafficJobs } from './traffic/jobs';
import { registerTrafficSimulators } from './traffic/simulators';

const state = globalThis as unknown as { __studioRegistered?: boolean };

export function registerAll(): void {
  if (state.__studioRegistered) return;
  state.__studioRegistered = true;

  registerEvidenceJobs();
  registerCreativeJobs();
  registerDistributionJobs();
  registerTrafficJobs();
  registerCommerceJobs();
  registerMeasurementJobs();
  registerOperationsJobs();
  registerCreationJobs();

  registerEvidenceSimulators();
  registerCreativeSimulators();
  registerDistributionSimulators();
  registerTrafficSimulators();
  registerCommerceSimulators();
  registerMeasurementSimulators();
  registerOperationsSimulators();
  registerCreationSimulators();
}
