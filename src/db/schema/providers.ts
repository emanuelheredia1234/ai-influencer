/**
 * Tables owned by provider adapters (`src/server/providers`): durable state for the built-in
 * simulators, so a simulated payment or post survives a restart and behaves the same in every
 * process. Real providers keep their state on the provider's side.
 */
import { index, jsonb, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core';
import { createdAt, pk, updatedAt, workspaceId } from './core';

/**
 * One record of simulator state: a mock checkout session, a simulated upload, a simulated
 * social profile. `kind` + `key` identify it inside a provider; `data` is the provider's own
 * shape, validated by the adapter when read.
 */
export const simulatorRecords = pgTable(
  'simulator_records',
  {
    id: pk(),
    workspaceId: workspaceId(),
    provider: text('provider').notNull(),
    kind: text('kind').notNull(),
    key: text('key').notNull(),
    data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('simulator_records_key_uq').on(t.workspaceId, t.provider, t.kind, t.key),
    index('simulator_records_kind_idx').on(t.workspaceId, t.provider, t.kind),
  ],
);
