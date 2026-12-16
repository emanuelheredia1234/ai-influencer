/**
 * Bounded request-body reading for anonymous endpoints. `request.text()` buffers the whole body
 * whatever its size, and a chunked request declares no Content-Length, so a size check after the
 * read comes too late. `readBodyText` stops pulling from the stream, and cancels it, as soon as
 * the body passes the limit.
 */

/** The body as UTF-8 text, or `null` when it is larger than `maxBytes` (declared or actual). */
export async function readBodyText(request: Request, maxBytes: number): Promise<string | null> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!request.body) return '';

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}
