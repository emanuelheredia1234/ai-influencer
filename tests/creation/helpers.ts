import { runPendingJobs, type Ctx } from '@/server/core';
import { registerCreationSimulators } from '@/server/creation/simulators';
import { registerEvidenceJobs } from '@/server/evidence/jobs';
import { registerEvidenceSimulators } from '@/server/evidence/simulators';
import { createTestWorkspace, fixedClock } from '../helpers/factories';
import type { RequestItemInput } from '@/server/creation';

export async function setupCreation(opts: { name?: string; isDemo?: boolean } = {}) {
  registerCreationSimulators();
  registerEvidenceJobs();
  registerEvidenceSimulators();
  const clock = fixedClock('2026-12-10T17:00:00.000Z');
  const ws = await createTestWorkspace({ now: clock.now, name: opts.name ?? 'Brush & Roller', isDemo: opts.isDemo });
  const drain = () => runPendingJobs({ now: clock.now, workspaceId: ws.ctx.workspaceId });
  return { ...ws, clock, drain };
}

/** Requests about painting, with the kind of personal data real exports contain. */
export const PAINT_REQUESTS: RequestItemInput[] = [
  {
    kind: 'comment',
    sourceLabel: 'Instagram comment',
    permitted: true,
    name: 'Maria Lopez',
    text: "Hi, I'm Maria Lopez. How many gallons do I need for a 12 x 14 bedroom? I always run out halfway. Write me at maria.lopez@example.com",
  },
  {
    kind: 'support',
    sourceLabel: 'Support inbox',
    permitted: true,
    text: 'Customer asked how much paint to buy for walls with two windows and a door. Call back at (555) 201-3344.',
  },
  {
    kind: 'survey',
    sourceLabel: 'November survey',
    permitted: true,
    text: 'I bought 4 gallons and had 2 left over. Is there a way to estimate paint before going to the store? - Tom',
  },
  {
    kind: 'comment',
    sourceLabel: 'YouTube comment',
    permitted: true,
    text: 'How do I quote a client for painting a living room? I never know what to charge per hour.',
  },
  {
    kind: 'survey',
    sourceLabel: 'November survey',
    permitted: true,
    text: 'How many coats of paint should I plan for when going from dark blue to white, and how much paint is that?',
  },
  {
    kind: 'comment',
    sourceLabel: 'Instagram comment',
    permitted: false,
    name: 'Priya Shah',
    text: 'Priya here, +44 20 7946 0958, I need to estimate paint for my whole flat.',
  },
];

export async function importPaint(ctx: Ctx, extra: { keepOriginals?: boolean } = {}) {
  const { importRequests } = await import('@/server/creation');
  return importRequests(ctx, { items: PAINT_REQUESTS, ...extra });
}
