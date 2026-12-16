import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { enqueueJob, JOB_TYPES, registeredJobTypes } from '@/server/core/jobs';
import { pauseWorkspace } from '@/server/core/policy';
import { registerCommerceJobs } from '@/server/commerce/jobs';
import { registerCreationJobs } from '@/server/creation/jobs';
import { registerCreativeJobs } from '@/server/creative/jobs';
import { registerDistributionJobs } from '@/server/distribution/jobs';
import { registerEvidenceJobs } from '@/server/evidence/jobs';
import { registerMeasurementJobs } from '@/server/measurement/jobs';
import { registerOperationsJobs } from '@/server/operations/jobs';
import { registerTrafficJobs } from '@/server/traffic/jobs';
import { useTestDb } from '../helpers/db';
import { createTestWorkspace, fixedClock } from '../helpers/factories';

/* The job registry (core JOB_TYPES), the handlers the domains register and ARCHITECTURE §10 agree. */
describe('core: job type registry', () => {
  useTestDb();

  it('every handler a domain registers has a JOB_TYPES entry, and every entry a handler', () => {
    registerEvidenceJobs();
    registerCreativeJobs();
    registerDistributionJobs();
    registerTrafficJobs();
    registerCommerceJobs();
    registerMeasurementJobs();
    registerOperationsJobs();
    registerCreationJobs();
    const registered = registeredJobTypes();
    expect(registered.filter((t) => !Object.hasOwn(JOB_TYPES, t))).toEqual([]);
    expect(Object.keys(JOB_TYPES).filter((t) => !registered.includes(t))).toEqual([]);
  });

  it('ARCHITECTURE §10 lists every job type with its category and workflow', () => {
    const doc = readFileSync(path.join(process.cwd(), 'docs/ARCHITECTURE.md'), 'utf8');
    const section = doc.slice(doc.indexOf('## 10. Job types'), doc.indexOf('## 11.'));
    for (const [type, { category, workflow }] of Object.entries(JOB_TYPES)) {
      const row = section.split('\n').find((line) => line.includes(`\`${type}\``));
      expect(row, type).toBeDefined();
      expect(row!.split('|').map((c) => c.trim()).slice(-3, -1), type).toEqual([category, workflow]);
    }
  });

  it('publication.guard is essential distribution work and keeps running through a pause', async () => {
    expect(JOB_TYPES['publication.guard']).toEqual({ category: 'essential', workflow: 'distribution' });
    const clock = fixedClock('2026-12-10T18:00:00.000Z');
    const { ctx } = await createTestWorkspace({ now: clock.now });
    // Whoever queues it, the table decides the category.
    const { job } = await enqueueJob(ctx, { type: 'publication.guard', taskKey: 'publication.guard:pub_x:1', category: 'marketing' });
    expect({ category: job.category, workflow: job.workflow }).toEqual({ category: 'essential', workflow: 'distribution' });
    const paused = await pauseWorkspace(ctx, 'Rights dispute');
    expect(paused.cancelled).toBe(0);
  });
});
