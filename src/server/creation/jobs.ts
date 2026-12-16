/**
 * Job handlers owned by the creation domain. Called once at boot by src/server/register.ts.
 *
 * The creation domain has no job type of its own in JOB_TYPES (ARCHITECTURE §10): grouping,
 * concept proposals and sample builds are short model calls made directly by the owner's
 * action (read, call the model outside any transaction, then write). Releasing an offer
 * reuses the evidence domain's `offer.extract` job, which evidence registers.
 */
export function registerCreationJobs(): void {
  // Nothing to register.
}
