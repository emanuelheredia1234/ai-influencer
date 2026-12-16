/** Small view helpers shared by the product pages. */
import type { ProductHealth } from '@/db/types';

export const HEALTH_LABEL: Record<ProductHealth, string> = {
  current: 'Current',
  changed: 'Changed',
  failed: 'Check failed',
  overdue: 'Check overdue',
};

export const MODE_LABEL = { promotion: 'Promote a product', creation: 'Create a product' } as const;

export const KIND_LABEL = {
  document: 'PDF, document or course',
  software: 'Website or software',
  physical: 'Physical product',
  affiliate: 'Affiliate offer',
  concept: 'No finished product yet',
} as const;

/**
 * Where "Build campaign preview" lives: the campaign setup at /app/campaigns/new ends with that
 * button (REQUIREMENTS S1, S4; ARCHITECTURE §15). The product is preselected with `productId`.
 * Kept in one place so the link can follow that route.
 */
export function buildPreviewHref(productId: string): string {
  return `/app/campaigns/new?productId=${encodeURIComponent(productId)}`;
}

export const PRODUCT_TABS = ['record', 'sources', 'offer', 'claims', 'conflicts', 'rights'] as const;
export type ProductTab = (typeof PRODUCT_TABS)[number];

export function tabOf(value: string | string[] | undefined): ProductTab {
  const v = Array.isArray(value) ? value[0] : value;
  return (PRODUCT_TABS as readonly string[]).includes(v ?? '') ? (v as ProductTab) : 'record';
}
