/**
 * O4 / F6: short-lived download links, expiry, and cross-workspace denial with an access log.
 */
import { describe, expect, it } from 'vitest';
import { issueBuyerDownloadLink, issueDownloadLink, payMockCheckout, redeemDownloadToken } from '@/server/commerce';
import { listAccessLog } from '@/server/core';
import { MINUTE } from '@/lib/time';
import { useTestDb as attachTestDb } from '../helpers/db';
import { asPublic, fixedClock } from '../helpers/factories';
import { checkout, drain, setupShop } from './helpers';

attachTestDb();

async function paidOrder() {
  const clock = fixedClock('2026-12-02T10:00:00.000Z');
  const shop = await setupShop(clock, { settings: { downloadLinkTtlMinutes: 30 } });
  const { orderId } = await checkout(shop, null);
  const { redirectUrl } = await payMockCheckout(orderId, { email: 'buyer@example.test' }, { now: clock.now });
  await drain(shop);
  const publicToken = redirectUrl.split('/order/')[1]!;
  return { clock, shop, orderId, publicToken };
}

describe('download links', () => {
  it('issues a short-lived link that downloads the private file and expires', async () => {
    const { clock, shop, orderId, publicToken } = await paidOrder();
    const link = await issueBuyerDownloadLink(publicToken, { baseUrl: 'https://studio.example.test', now: clock.now });
    expect(link.url).toBe(`https://studio.example.test/d/${link.token}`);
    // The initial delivery is handed out again while it is valid.
    expect(link.reused).toBe(true);
    expect(link.expiresAt.getTime() - clock.now().getTime()).toBe(30 * MINUTE);

    const file = await redeemDownloadToken(link.token, { now: clock.now });
    expect(file).toMatchObject({ mime: 'application/pdf', filename: 'Monday Map.pdf', orderNumber: 'MM-001' });
    expect(file.bytes.toString()).toContain('Monday Map edition 2');

    clock.advance(31 * MINUTE);
    await expect(redeemDownloadToken(link.token, { now: clock.now })).rejects.toMatchObject({ code: 'link_expired' });
    // A tampered token is refused.
    const tampered = link.token.replace(/.$/, (c) => (c === 'a' ? 'b' : 'a'));
    await expect(redeemDownloadToken(tampered, { now: clock.now })).rejects.toMatchObject({ code: 'not_found' });

    // After expiry the order page issues a fresh link: a reissue, not a new sale.
    const fresh = await issueBuyerDownloadLink(publicToken, { now: clock.now });
    expect(fresh.reused).toBe(false);
    expect(fresh.deliveryId).not.toBe(link.deliveryId);
    await expect(redeemDownloadToken(fresh.token, { now: clock.now })).resolves.toMatchObject({ orderNumber: 'MM-001' });

    const owner = await issueDownloadLink(shop.ctx, orderId);
    expect(owner.deliveryId).toBe(fresh.deliveryId);
    await expect(issueDownloadLink(asPublic(shop.ctx), orderId)).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('F6: another workspace is denied, no link is issued, and the decision is logged', async () => {
    const { clock, orderId } = await paidOrder();
    const other = await setupShop(clock, { name: 'Other shop' });

    await expect(issueDownloadLink(other.ctx, orderId)).rejects.toMatchObject({ code: 'forbidden' });
    const log = await listAccessLog(other.ctx, { decision: 'deny' });
    expect(log.find((e) => e.resourceId === orderId)).toMatchObject({ reason: 'cross_workspace', action: 'download_link', resourceType: 'order' });

    await expect(issueBuyerDownloadLink('a'.repeat(32), { now: clock.now })).rejects.toMatchObject({ code: 'not_found' });
    await expect(redeemDownloadToken('garbage', { now: clock.now })).rejects.toMatchObject({ code: 'not_found' });
  });
});
