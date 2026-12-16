/** Job handlers owned by the evidence domain. Called once at boot by src/server/register.ts. */
import { z } from 'zod';
import { errorMessage, isAppError } from '@/lib/errors';
import { registerJobHandler, type JobOutcome } from '@/server/core';
import { isLlmError } from '@/server/providers/llm';
import { isMediaError } from '@/server/media';
import { runOfferExtraction } from './offers';
import { expireRightsGrants } from './rights';
import { runSourceImport } from './sources';
import { refreshSource } from './watch';

const importPayload = z.object({ sourceVersionId: z.string().min(1), assetId: z.string().min(1) });
const extractPayload = z.object({ productId: z.string().min(1) });
const refreshPayload = z.object({ sourceId: z.string().min(1) });

function bad(error: z.ZodError): JobOutcome {
  return { status: 'failed', error: `Invalid job payload: ${error.issues[0]?.message ?? 'unknown'}` };
}

export function registerEvidenceJobs(): void {
  // Read an uploaded file into located segments (outside any transaction).
  registerJobHandler('source.import', async (job, run) => {
    const payload = importPayload.safeParse(job.payload);
    if (!payload.success) return bad(payload.error);
    try {
      const result = await runSourceImport(run.ctx, payload.data, run.signal);
      return { status: 'succeeded', result };
    } catch (error) {
      // A file that cannot be read will not become readable by retrying.
      if (isMediaError(error) && error.code !== 'timeout') return { status: 'failed', error: error.message };
      if (isAppError(error) && error.code !== 'timeout') return { status: 'failed', error: error.message };
      return { status: 'retry', error: errorMessage(error) };
    }
  });

  // Build a draft offer and propose claims from the product's sources.
  registerJobHandler('offer.extract', async (job, run) => {
    const payload = extractPayload.safeParse(job.payload);
    if (!payload.success) return bad(payload.error);
    try {
      const result = await runOfferExtraction(run.ctx, payload.data.productId, { jobId: job.id, signal: run.signal });
      return {
        status: 'succeeded',
        result: { offerVersionId: result.offer?.id ?? null, created: result.created, claimsCreated: result.claimsCreated, ...(result.skipped ? { skipped: result.skipped } : {}) },
      };
    } catch (error) {
      if (isLlmError(error) && ['auth', 'invalid_output', 'no_simulator', 'refused', 'bad_request', 'no_credit'].includes(error.code)) {
        return { status: 'failed', error: error.message };
      }
      if (isAppError(error) && !isLlmError(error)) return { status: 'failed', error: error.message };
      return { status: 'retry', error: errorMessage(error) };
    }
  });

  // Re-fetch one web source; a failure is recorded on the source, not retried blindly.
  registerJobHandler('source.refresh', async (job, run) => {
    const payload = refreshPayload.safeParse(job.payload);
    if (!payload.success) return bad(payload.error);
    const outcome = await refreshSource(run.ctx, payload.data.sourceId, { signal: run.signal });
    // The periodic check is also when expired rights stop counting.
    await expireRightsGrants(run.ctx);
    return { status: 'succeeded', result: { ...outcome } };
  });
}
