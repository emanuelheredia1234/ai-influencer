/** Small helpers shared by the commerce modules. */
import { currentScope } from '@/db/client';
import { orders } from '@/db/schema';
import { appUrl } from '@/lib/env';
import { BlockedError } from '@/lib/errors';
import type { Ctx } from '@/server/core';
import { createMockPaymentProvider, getPaymentProvider, type PaymentProvider } from '@/server/providers/payments';

export type Order = typeof orders.$inferSelect;
export type OrderStatus = Order['status'];

export const ORDER_STATUSES: readonly OrderStatus[] = ['pending', 'awaiting_payment', 'paid', 'failed', 'expired', 'cancelled'];

/**
 * Whether a paid order is revenue. A test-mode payment (the mock provider, or a Stripe test
 * key) moves no money, so outside the sample workspace it is never posted to the ledger or
 * counted as an observed sale (REQUIREMENTS A6). In the sample workspace every figure is
 * simulated and labelled as sample data, so its test payments are its sales.
 */
export function countsAsRevenue(order: Pick<Order, 'isTest' | 'isDemo'>): boolean {
  return !order.isTest || order.isDemo;
}

/** Public base URL without a trailing slash. */
export function baseUrlOf(explicit?: string | null): string {
  const raw = explicit?.trim();
  return (raw ? raw : appUrl()).replace(/\/+$/, '');
}

/**
 * Order number prefix from the product: the initials of its name ("Monday Map" → "MM"),
 * two to four letters, so numbers read like "MM-001".
 */
export function orderNumberPrefix(productName: string): string {
  const words = productName
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  let prefix = words.map((w) => w[0]!.toUpperCase()).join('').replace(/[^A-Z]/g, '');
  if (prefix.length < 2 && words[0]) prefix = words[0].replace(/[^A-Za-z]/g, '').slice(0, 2).toUpperCase();
  prefix = prefix.slice(0, 4);
  return prefix.length >= 2 ? prefix : 'ORD';
}

export function formatOrderNumber(prefix: string, sequence: number): string {
  return `${prefix}-${String(sequence).padStart(3, '0')}`;
}

/** `jane.doe@example.com` → `j•••@e•••.com`. The full address is never shown or logged. */
export function maskCustomerEmail(address: string | null | undefined): string | null {
  if (!address) return null;
  const at = address.lastIndexOf('@');
  if (at <= 0) return '•••';
  const domain = address.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  const host = dot > 0 ? domain.slice(0, dot) : domain;
  const tld = dot > 0 ? domain.slice(dot) : '';
  return `${address.slice(0, 1)}•••@${host.slice(0, 1)}•••${tld}`;
}

/**
 * The provider that took this order's payment. An order paid through Stripe must be read from
 * Stripe even if the key was removed since; a mock order always reads the mock.
 */
export async function providerForOrder(ctx: Ctx, order: Pick<Order, 'provider'>): Promise<PaymentProvider> {
  if (order.provider === 'mock') return createMockPaymentProvider(ctx);
  const provider = await getPaymentProvider(ctx);
  if (provider.id !== 'stripe') {
    throw new BlockedError('provider_unavailable', 'This order was paid through Stripe, but no Stripe key is configured any more.');
  }
  return provider;
}

export function assertOutsideScope(what: string): void {
  if (currentScope()) throw new Error(`${what} must be called outside any database scope: it talks to the payment provider.`);
}

/** Text that may be shown from an error: our own messages only, never a provider body. */
export function safeErrorText(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error && typeof (error as { code: unknown }).code === 'string') {
    const message = (error as { message?: unknown }).message;
    return typeof message === 'string' ? message.slice(0, 300) : String((error as { code: string }).code);
  }
  return 'Unexpected error.';
}
