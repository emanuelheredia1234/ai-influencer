/**
 * POST /api/uploads: multipart upload of a product file (PDF, DOCX or plain text) into a
 * product's sources. Server Actions cap request bodies at 2 MB, so files come here.
 *
 * Owner or editor session required. The body is capped before it is parsed; the bytes are
 * checked by magic number and extension (`importFileSource` → `assertUploadAllowed`), stored
 * privately and read later in the `source.import` job.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { appUrl } from '@/lib/env';
import { isAppError } from '@/lib/errors';
import { getOptionalCtx, requireRole } from '@/server/core';
import { importFileSource } from '@/server/evidence';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Largest file accepted, plus room for the multipart envelope. */
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_BODY_BYTES = MAX_FILE_BYTES + 64 * 1024;

const fieldsSchema = z.object({
  productId: z.string().min(1).max(64),
  role: z.enum(['file', 'supporting']).default('file'),
});

function fail(status: number, code: string, message: string) {
  return NextResponse.json({ ok: false, code, message }, { status, headers: { 'cache-control': 'no-store' } });
}

/** Same-origin check for a cookie-authenticated POST (Server Actions get this from Next). */
function sameOrigin(request: NextRequest): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return request.headers.get('sec-fetch-site') !== 'cross-site';
  let host: string;
  try {
    host = new URL(origin).host;
  } catch {
    return false;
  }
  const allowed = new Set<string>([request.headers.get('x-forwarded-host') ?? '', request.headers.get('host') ?? ''].filter(Boolean));
  try {
    allowed.add(new URL(appUrl()).host);
  } catch {
    // no configured URL
  }
  for (const extra of (process.env.APP_ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean)) allowed.add(extra.replace(/^https?:\/\//, ''));
  return allowed.has(host);
}

export async function POST(request: NextRequest) {
  if (!sameOrigin(request)) return fail(403, 'forbidden', 'This upload must come from the studio itself.');
  const ctx = await getOptionalCtx();
  if (!ctx) return fail(401, 'unauthenticated', 'Sign in to upload files.');
  try {
    requireRole(ctx, 'editor');
  } catch {
    return fail(403, 'forbidden', 'Your role is read-only in this workspace.');
  }

  const declared = Number(request.headers.get('content-length') ?? NaN);
  // A body of unknown length could be any size; browsers always send the length for a form.
  if (!Number.isFinite(declared)) return fail(411, 'invalid', 'The upload must state its size.');
  if (declared > MAX_BODY_BYTES) {
    return fail(413, 'too_large', `The file is larger than the upload limit of ${MAX_FILE_BYTES / (1024 * 1024)} MB.`);
  }
  if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('multipart/form-data')) {
    return fail(415, 'invalid', 'Send the file as a multipart form.');
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return fail(400, 'invalid', 'The upload could not be read. Try again.');
  }
  const fields = fieldsSchema.safeParse({ productId: form.get('productId'), role: form.get('role') ?? undefined });
  if (!fields.success) return fail(400, 'invalid', 'Say which product the file belongs to.');
  const file = form.get('file');
  if (!(file instanceof File) || file.size === 0) return fail(400, 'invalid', 'Choose a file to upload.');
  if (file.size > MAX_FILE_BYTES) return fail(413, 'too_large', `The file is larger than the upload limit of ${MAX_FILE_BYTES / (1024 * 1024)} MB.`);

  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const result = await importFileSource(ctx, fields.data.productId, { filename: file.name || 'upload', bytes, role: fields.data.role });
    return NextResponse.json(
      { ok: true, sourceId: result.source.id, sourceVersionId: result.version.id, created: result.created },
      { status: result.created ? 201 : 200, headers: { 'cache-control': 'no-store' } },
    );
  } catch (error) {
    if (isAppError(error)) return fail(error.status, error.code, error.message);
    throw error;
  }
}
