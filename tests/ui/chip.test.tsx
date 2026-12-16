import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Chip, STATUS_TONES, StatusChip, statusChip } from '@/ui';
import { html } from './render';

/**
 * Every literal of every status-like column in src/db/schema: columns named `status`,
 * `*_status` or `health`, read from their `.$type<'a' | 'b'>()` unions.
 */
function schemaStatuses(): Map<string, string[]> {
  const dir = path.resolve(import.meta.dirname, '../../src/db/schema');
  const found = new Map<string, string[]>();
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.ts'))) {
    const source = readFileSync(path.join(dir, file), 'utf8');
    const pattern = /text\('([a-z_]*status|health)'\)\s*\.\$type<([^>]+)>/g;
    for (const match of source.matchAll(pattern)) {
      const values = [...match[2]!.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
      for (const value of values) found.set(value, [...(found.get(value) ?? []), `${file}:${match[1]}`]);
    }
  }
  return found;
}

describe('statusChip', () => {
  it('maps the blueprint queue kinds to their chips', () => {
    expect(statusChip('held')).toEqual({ tone: 'held', label: 'Held' });
    expect(statusChip('review')).toEqual({ tone: 'review', label: 'Review' });
    expect(statusChip('done')).toEqual({ tone: 'done', label: 'Done' });
    expect(statusChip('info')).toEqual({ tone: 'neutral', label: 'Info' });
  });

  it('shows stops in red, pending decisions in amber, completion in mint', () => {
    for (const status of ['on_hold', 'blocked', 'failed', 'unclear', 'rejected', 'revoked', 'needs_reauth']) {
      expect(statusChip(status).tone, status).toBe('held');
    }
    for (const status of ['in_review', 'awaiting_approval', 'requested', 'proposed', 'needs_review', 'stale', 'changed', 'ready_to_decide']) {
      expect(statusChip(status).tone, status).toBe('review');
    }
    for (const status of ['approved', 'paid', 'published', 'verified', 'succeeded', 'passed', 'active', 'connected']) {
      expect(statusChip(status).tone, status).toBe('done');
    }
    for (const status of ['draft', 'queued', 'running', 'pending', 'awaiting_payment', 'cancelled', 'archived', 'superseded']) {
      expect(statusChip(status).tone, status).toBe('neutral');
    }
  });

  it('does not call an exported file published', () => {
    // REQUIREMENTS D3: an export stays "exported" until someone verifies the post.
    expect(statusChip('exported').tone).toBe('neutral');
    expect(statusChip('verified').tone).toBe('done');
  });

  it('writes labels in plain words', () => {
    expect(statusChip('on_hold').label).toBe('On hold');
    expect(statusChip('awaiting_approval').label).toBe('Awaiting approval');
    expect(statusChip('needs_reauth').label).toBe('Reconnect');
    expect(statusChip('canceled').label).toBe('Cancelled');
  });

  it('gives an unknown status a neutral chip with its own name, and a missing one "Unknown"', () => {
    expect(statusChip('brand_new_state')).toEqual({ tone: 'neutral', label: 'Brand new state' });
    expect(statusChip(null)).toEqual({ tone: 'neutral', label: 'Unknown' });
    expect(statusChip(undefined)).toEqual({ tone: 'neutral', label: 'Unknown' });
    expect(statusChip('')).toEqual({ tone: 'neutral', label: 'Unknown' });
    expect(statusChip('  PAID ')).toEqual({ tone: 'done', label: 'Paid' });
  });

  it('has an explicit tone for every status value used in src/db/schema', () => {
    const statuses = schemaStatuses();
    // The reader must actually find the schema: a refactor that hides the unions should fail here.
    expect(statuses.size).toBeGreaterThan(50);
    for (const expected of ['on_hold', 'awaiting_payment', 'unclear', 'needs_reauth', 'ready_to_decide', 'unreadable_scan']) {
      expect(statuses.has(expected), expected).toBe(true);
    }
    const unmapped = [...statuses.entries()].filter(([value]) => !(value in STATUS_TONES)).map(([value, where]) => `${value} (${where.join(', ')})`);
    expect(unmapped).toEqual([]);
  });
});

describe('Chip', () => {
  it('renders the tone as data and the label as text', () => {
    const out = html(<Chip tone="held">Held</Chip>);
    expect(out).toContain('data-tone="held"');
    expect(out).toContain('>Held</span>');
    expect(out).toContain('text-held');
  });

  it('StatusChip follows the status and accepts an override', () => {
    expect(html(<StatusChip status="on_hold" />)).toMatch(/data-tone="held"[^>]*>On hold</);
    expect(html(<StatusChip status="active" tone="held" label="Hold active" />)).toMatch(/data-tone="held"[^>]*>Hold active</);
  });
});
