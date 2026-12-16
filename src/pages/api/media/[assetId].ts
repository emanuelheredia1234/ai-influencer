/**
 * GET/HEAD /api/media/<assetId>: stream a render, thumbnail or caption file, or download an
 * export package, for owners and editors of the asset's workspace, with HTTP Range support.
 *
 * A Pages Router API route on purpose: App Router route handlers in Next 16.5 drop the
 * Content-Length header, which some phone players and download managers need on 206 replies.
 * The logic (authorization, access logging, ranges) lives in the creative domain.
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import { SESSION_COOKIE } from '@/server/core';
import { ctxFromSessionToken, serveMedia } from '@/server/creative';

export const config = { api: { responseLimit: false, bodyParser: false } };

export default async function handler(req: NextApiRequest, res: NextApiResponse): Promise<void> {
  const ctx = await ctxFromSessionToken(req.cookies[SESSION_COOKIE]);
  if (!ctx) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(401).end('Sign in to continue.');
    return;
  }
  const assetId = typeof req.query.assetId === 'string' ? req.query.assetId : '';
  const range = typeof req.headers.range === 'string' ? req.headers.range : null;
  const reply = await serveMedia(ctx, assetId, { method: req.method ?? 'GET', range });
  for (const [name, value] of Object.entries(reply.headers)) res.setHeader(name, value);
  res.statusCode = reply.status;
  res.end(reply.body ?? undefined);
}
