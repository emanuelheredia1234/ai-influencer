import { sql } from 'drizzle-orm';
import { rowsOf, withSystem } from '@/db/client';
import { ensureDemoWorkspace, type EnsureDemoResult } from '@/server/demo';

/** Seeding the sample takes about half a minute on the embedded database. */
export const SEED_TIMEOUT_MS = 240_000;

let seeded: Promise<EnsureDemoResult> | null = null;

/** Seed the demo once per test file (each file has its own database). */
export function seedDemoOnce(): Promise<EnsureDemoResult> {
  seeded ??= ensureDemoWorkspace();
  return seeded;
}

const TABLES = [
  'workspaces',
  'users',
  'memberships',
  'products',
  'source_versions',
  'offer_versions',
  'claims',
  'presenters',
  'presenter_versions',
  'campaigns',
  'creatives',
  'script_revisions',
  'renders',
  'publications',
  'platform_metrics',
  'links',
  'landing_pages',
  'landing_page_versions',
  'clicks',
  'visitor_sessions',
  'events',
  'orders',
  'payment_events',
  'entitlements',
  'deliveries',
  'refunds',
  'ledger_entries',
  'cost_reservations',
  'budgets',
  'attention_items',
  'activity_log',
  'jobs',
  'assets',
] as const;

/** Row counts of every table the seed writes, across all workspaces. */
export async function rowCounts(): Promise<Record<string, number>> {
  return withSystem(async (tx) => {
    const out: Record<string, number> = {};
    for (const table of TABLES) {
      const rows = rowsOf<{ n: number }>(await tx.execute(sql.raw(`select count(*)::int as n from ${table}`)));
      out[table] = Number(rows[0]?.n ?? 0);
    }
    return out;
  });
}
