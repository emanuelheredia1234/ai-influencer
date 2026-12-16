/**
 * GET /api/media/still/<scriptRevisionId>?scene=<n>&w=<px>: a PNG still of one storyboard
 * scene, drawn on demand from the revision (free: no render, no budget). Members of the
 * revision's workspace only; scenes whose sample image is missing show a placeholder.
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import { SESSION_COOKIE } from '@/server/core';
import { ctxFromSessionToken, serveSceneStill } from '@/server/creative';

export const config = { api: { responseLimit: false, bodyParser: false } };

export default async function handler(req: NextApiRequest, res: NextApiResponse): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    res.status(405).end();
    return;
  }
  const ctx = await ctxFromSessionToken(req.cookies[SESSION_COOKIE]);
  if (!ctx) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(401).end('Sign in to continue.');
    return;
  }
  const revisionId = typeof req.query.revisionId === 'string' ? req.query.revisionId : '';
  const scene = Number(typeof req.query.scene === 'string' ? req.query.scene : '0');
  const width = Number(typeof req.query.w === 'string' ? req.query.w : '360');
  const reply = await serveSceneStill(ctx, revisionId, Number.isInteger(scene) ? scene : -1, Number.isFinite(width) ? width : 360);
  for (const [name, value] of Object.entries(reply.headers)) res.setHeader(name, value);
  res.statusCode = reply.status;
  res.end(req.method === 'HEAD' ? undefined : (reply.body ?? undefined));
}
