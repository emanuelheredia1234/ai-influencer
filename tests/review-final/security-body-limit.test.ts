/**
 * Review (security): anonymous POST endpoints read the whole request body into memory before
 * comparing it with their size limit. A body sent with `Transfer-Encoding: chunked` (no
 * Content-Length) passes the declared-length check, so `request.text()` buffers whatever the
 * caller sends. Against the production server, a 400 MB chunked body to /api/t was read to the
 * end before the 413 came back, and the server's RSS grew by ~400 MB.
 *
 * Expected: each route stops reading once the body passes its limit (a bounded reader), so the
 * bytes pulled from the stream stay close to the limit.
 */
import { describe, expect, it } from 'vitest';
import { useTestDb as attachTestDb } from '../helpers/db';

attachTestDb();

const MB = 1024 * 1024;

/** A request whose body is a stream of 1 MB chunks, counting how many bytes were pulled. */
function chunkedRequest(url: string, totalBytes: number, headers: Record<string, string> = {}) {
  const counter = { pulled: 0 };
  const chunk = new Uint8Array(MB).fill(0x61);
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (counter.pulled >= totalBytes) {
        controller.close();
        return;
      }
      counter.pulled += chunk.length;
      controller.enqueue(chunk);
    },
  });
  const request = new Request(url, {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', ...headers },
    duplex: 'half',
  } as RequestInit & { duplex: 'half' });
  return { request, counter };
}

const TOTAL = 64 * MB;

describe('review security: bounded request bodies on anonymous endpoints', () => {
  it('/api/t stops reading a chunked body past its 4 KB limit', async () => {
    const { POST } = await import('@/app/api/t/route');
    const { request, counter } = chunkedRequest('http://studio.test/api/t', TOTAL);
    const response = await POST(request);
    expect(response.status).toBe(413);
    expect(counter.pulled).toBeLessThanOrEqual(2 * MB);
  });

  it('/api/webhooks/stripe stops reading a chunked body past its 512 KB limit', async () => {
    const { POST } = await import('@/app/api/webhooks/stripe/route');
    const { request, counter } = chunkedRequest('http://studio.test/api/webhooks/stripe', TOTAL, { 'stripe-signature': 't=1,v1=00' });
    const response = await POST(request);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(counter.pulled).toBeLessThanOrEqual(2 * MB);
  });

  it('/api/webhooks/mock stops reading a chunked body past its 512 KB limit', async () => {
    const { POST } = await import('@/app/api/webhooks/mock/route');
    const { request, counter } = chunkedRequest('http://studio.test/api/webhooks/mock', TOTAL);
    const response = await POST(request);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(counter.pulled).toBeLessThanOrEqual(2 * MB);
  });

  it('/api/webhooks/upload-post stops reading a chunked body past its 256 KB limit', async () => {
    const { POST } = await import('@/app/api/webhooks/upload-post/route');
    const { request, counter } = chunkedRequest('http://studio.test/api/webhooks/upload-post', TOTAL);
    const response = await POST(request);
    expect(response.status).toBe(413);
    expect(counter.pulled).toBeLessThanOrEqual(2 * MB);
  });

  it('/api/checkout stops reading a chunked body past its 8 KB limit', async () => {
    const { POST } = await import('@/app/api/checkout/route');
    const { request, counter } = chunkedRequest('http://studio.test/api/checkout', TOTAL, { accept: 'application/json' });
    const response = await POST(request);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(counter.pulled).toBeLessThanOrEqual(2 * MB);
  });
});
