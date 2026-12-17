/**
 * Higgsfield Standard Webhooks verification (presenter-video design §6.5, §14): a valid
 * signature, a wrong one, a stale timestamp, duplicate deliveries, rotation, unsigned hints
 * when no secret is configured, and a body that is never trusted beyond the request id.
 */
import { describe, expect, it } from 'vitest';
import { createHiggsfieldPresenterProvider, signHiggsfieldWebhook, verifyHiggsfieldWebhook } from '@/server/providers/presenter-video';

const NOW = new Date('2026-12-16T12:00:00.000Z');
const NOW_S = Math.floor(NOW.getTime() / 1000);
const SECRET = `whsec_${Buffer.from('higgsfield-test-signing-key-32by').toString('base64')}`;
const OLD_SECRET = `whsec_${Buffer.from('higgsfield-old-signing-key-32byt').toString('base64')}`;
const RID = '9417a243-e457-4075-895b-b68f3cda5303';
const BODY = JSON.stringify({ request_id: RID, status: 'completed', error: null, payload: { video: { url: 'https://cdn.example.com/generated-video.mp4', content_type: 'video/mp4' } } });

function headers(body = BODY, opts: { id?: string; ts?: number; secret?: string; signature?: string } = {}): Headers {
  const id = opts.id ?? 'msg_2KWPBgLlAfxdpx2AI54pPJ85f4W';
  const ts = opts.ts ?? NOW_S;
  return new Headers({
    'webhook-id': id,
    'webhook-timestamp': String(ts),
    'webhook-signature': opts.signature ?? signHiggsfieldWebhook(body, opts.secret ?? SECRET, id, ts),
    'content-type': 'application/json',
  });
}

describe('Higgsfield webhook verification', () => {
  it('accepts a valid signature and returns only which request to poll', () => {
    const verdict = verifyHiggsfieldWebhook(BODY, headers(), SECRET, NOW);
    expect(verdict).toEqual({ ok: true, providerRequestId: RID, status: 'completed', signed: true, eventId: 'msg_2KWPBgLlAfxdpx2AI54pPJ85f4W' });
    expect(JSON.stringify(verdict)).not.toContain('cdn.example.com');
  });

  it('a wrong signature, a changed body or a signature from another secret is refused with 401', () => {
    expect(verifyHiggsfieldWebhook(BODY, headers(BODY, { signature: 'v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' }), SECRET, NOW)).toEqual({ ok: false, reason: 'bad_signature', httpStatus: 401 });
    expect(verifyHiggsfieldWebhook(BODY.replace('completed', 'failed'), headers(), SECRET, NOW)).toMatchObject({ ok: false, reason: 'bad_signature' });
    expect(verifyHiggsfieldWebhook(BODY, headers(BODY, { secret: OLD_SECRET }), SECRET, NOW)).toMatchObject({ ok: false, reason: 'bad_signature' });
    expect(verifyHiggsfieldWebhook(BODY, headers(BODY, { signature: 'v2,whatever' }), SECRET, NOW)).toMatchObject({ ok: false, reason: 'bad_signature' });
  });

  it('a timestamp more than five minutes away is refused', () => {
    expect(verifyHiggsfieldWebhook(BODY, headers(BODY, { ts: NOW_S - 301 }), SECRET, NOW)).toEqual({ ok: false, reason: 'stale_timestamp', httpStatus: 401 });
    expect(verifyHiggsfieldWebhook(BODY, headers(BODY, { ts: NOW_S + 301 }), SECRET, NOW)).toMatchObject({ reason: 'stale_timestamp' });
    expect(verifyHiggsfieldWebhook(BODY, headers(BODY, { ts: NOW_S - 299 }), SECRET, NOW)).toMatchObject({ ok: true });
  });

  it('during a rotation one of several signatures may match', () => {
    const id = 'msg_rotation';
    const both = `${signHiggsfieldWebhook(BODY, OLD_SECRET, id, NOW_S)} ${signHiggsfieldWebhook(BODY, SECRET, id, NOW_S)}`;
    expect(verifyHiggsfieldWebhook(BODY, headers(BODY, { id, signature: both }), SECRET, NOW)).toMatchObject({ ok: true, signed: true, eventId: id });
  });

  it('a duplicate delivery keeps its webhook-id, so the job wake-up deduplicates on it', () => {
    const first = verifyHiggsfieldWebhook(BODY, headers(BODY, { id: 'msg_dup', ts: NOW_S - 60 }), SECRET, NOW);
    const retry = verifyHiggsfieldWebhook(BODY, headers(BODY, { id: 'msg_dup', ts: NOW_S }), SECRET, NOW);
    expect(first.ok && retry.ok && first.eventId === retry.eventId).toBe(true);
  });

  it('with a secret configured, a delivery without signature headers is refused', () => {
    expect(verifyHiggsfieldWebhook(BODY, new Headers({ 'content-type': 'application/json' }), SECRET, NOW)).toEqual({ ok: false, reason: 'missing_signature', httpStatus: 401 });
  });

  it('without a secret, a delivery is an unsigned hint deduplicated by request and status', () => {
    const verdict = verifyHiggsfieldWebhook(BODY, new Headers(), null, NOW);
    expect(verdict).toEqual({ ok: true, providerRequestId: RID, status: 'completed', signed: false, eventId: `${RID}:completed` });
    expect(verifyHiggsfieldWebhook(BODY, { 'webhook-id': 'x' }, '  ', NOW)).toMatchObject({ ok: true, signed: false });
  });

  it('a malformed body is 400; a misconfigured secret is 503 (Higgsfield retries 5xx while it is fixed)', () => {
    expect(verifyHiggsfieldWebhook('not json', new Headers(), null, NOW)).toEqual({ ok: false, reason: 'bad_body', httpStatus: 400 });
    const noId = JSON.stringify({ status: 'completed' });
    expect(verifyHiggsfieldWebhook(noId, headers(noId), SECRET, NOW)).toMatchObject({ ok: false, reason: 'bad_body', httpStatus: 400 });
    const badId = JSON.stringify({ request_id: '../../admin', status: 'completed' });
    expect(verifyHiggsfieldWebhook(badId, new Headers(), null, NOW)).toMatchObject({ ok: false, reason: 'bad_body' });
    expect(verifyHiggsfieldWebhook(BODY, headers(), 'not-a-whsec', NOW)).toEqual({ ok: false, reason: 'bad_secret', httpStatus: 503 });
  });

  it('the provider exposes the same check as a hint or null', () => {
    const provider = createHiggsfieldPresenterProvider({ apiKey: 'key-id:key-secret', now: () => NOW, cost: { currency: 'USD' } });
    expect(provider.verifyWebhook!(BODY, headers(), SECRET)).toEqual({ providerRequestId: RID, eventId: 'msg_2KWPBgLlAfxdpx2AI54pPJ85f4W', signed: true, status: 'completed' });
    expect(provider.verifyWebhook!(BODY, headers(BODY, { ts: NOW_S - 3_600 }), SECRET)).toBeNull();
  });
});
