/**
 * Publishing simulator: the default with no Upload-Post key and always in demo workspaces.
 *
 * Durable state in `simulator_records` (provider `upload_post_sim`); progress is a pure
 * function of `now()`, so the same calls at the same clock give the same answers in every
 * process. It honours the request id like Upload-Post's Idempotency-Key: the same id returns
 * the same upload and never makes a second post.
 *
 * Test controls (`scriptPublishingSimulator`, `setSimulatedReauth`) script the outcomes the
 * distribution domain must handle: a timeout after the provider accepted the upload, a failure
 * before it accepted, a platform failure, TikTok falling back to the inbox, and an account that
 * needs reconnecting. Scripts apply to the next accepted upload and are then cleared.
 */
import { z } from 'zod';
import { sha256Hex } from '@/lib/crypto';
import { logActivity, type Ctx } from '@/server/core';
import { insertSimIfAbsent, listSim, readSim, updateSim } from '../payments/sim-store';
import { buildUploadPlan, checkUploadRequest } from './form';
import { mergeOutcomes, retryAdviceFor } from './normalize';
import {
  PUBLISH_PLATFORMS,
  PublishingError,
  type PlatformOutcome,
  type PostMetrics,
  type Profile,
  type PublishingProvider,
  type UploadAccepted,
  type UploadStatus,
  type UploadVideoRequest,
} from './types';
import { verifyUploadPostWebhook } from './webhook';

export const PUBLISHING_SIMULATOR = 'upload_post_sim';
/** Seconds from start until each platform reports its result. */
const PLATFORM_DELAY_S: Record<string, number> = { youtube: 60, instagram: 45, tiktok: 90 };
const CANCEL_CUTOFF_MS = 60_000;

const accountSchema = z.object({
  accountId: z.string(),
  handle: z.string(),
  displayName: z.string(),
  reauthRequired: z.boolean(),
  connectedAt: z.string(),
});
const profileSchema = z.object({
  username: z.string(),
  displayName: z.string().nullable(),
  createdAt: z.string(),
  accounts: z.record(z.string(), accountSchema),
});
type SimProfile = z.infer<typeof profileSchema>;

const planEntry = z.object({ outcome: z.enum(['publish', 'fail', 'inbox']), errorCode: z.string().optional(), errorMessage: z.string().optional() });
const uploadSchema = z.object({
  requestId: z.string(),
  jobId: z.string().nullable(),
  externalId: z.string(),
  profile: z.string(),
  platforms: z.array(z.string()),
  title: z.string(),
  createdAt: z.string(),
  scheduledAt: z.string().nullable(),
  cancelledAt: z.string().nullable(),
  accessTest: z.boolean(),
  fields: z.array(z.tuple([z.string(), z.string()])),
  plan: z.record(z.string(), planEntry),
  retryOf: z.string().nullable(),
  retriedBy: z.string().nullable(),
});
type SimUpload = z.infer<typeof uploadSchema>;

const scriptSchema = z.object({
  nextUpload: z.enum(['timeout_after_accept', 'fail_before_accept']).optional(),
  failPlatform: z.record(z.string(), z.string()).optional(),
  tiktokToInbox: z.boolean().optional(),
});
export type SimulatorScript = z.infer<typeof scriptSchema>;

function hashNumber(input: string): number {
  return parseInt(sha256Hex(input).slice(0, 8), 16);
}

function key(username: string): string {
  return username.toLowerCase();
}

function simAccount(username: string, platform: string, now: Date) {
  const h = sha256Hex(`${username}:${platform}`).slice(0, 10);
  return { accountId: `sim-${platform}-${h}`, handle: `${username}_${platform}`.slice(0, 30), displayName: `${username} (simulated ${platform})`, reauthRequired: false, connectedAt: now.toISOString() };
}

function platformOrder(platform: string): number {
  const i = (PUBLISH_PLATFORMS as readonly string[]).indexOf(platform);
  return i === -1 ? PUBLISH_PLATFORMS.length : i;
}

function toProfile(p: SimProfile): Profile {
  return {
    username: p.username,
    displayName: p.displayName,
    createdAt: new Date(p.createdAt),
    // jsonb does not keep key order: list accounts in a fixed order.
    accounts: Object.entries(p.accounts)
      .sort(([a], [b]) => platformOrder(a) - platformOrder(b) || a.localeCompare(b))
      .map(([platform, a]) => ({
      platform,
      accountId: a.accountId,
      handle: a.handle,
      displayName: a.displayName,
      avatarUrl: null,
      reauthRequired: a.reauthRequired,
      capabilities: platform === 'tiktok' ? ['video_privacy', 'draft'] : [],
    })),
  };
}

function parseUpload(data: unknown): SimUpload {
  return uploadSchema.parse(data);
}

/* ───────────── status as a function of time ───────────── */

function postIdFor(upload: SimUpload, platform: string, inbox: boolean): string {
  const h = sha256Hex(`${upload.requestId}:${platform}`).slice(0, 12);
  return inbox ? `v_inbox_file_sim_${h}` : `sim_${platform}_${h}`;
}

export function simulatedStatus(upload: SimUpload, now: Date): UploadStatus {
  const start = new Date(upload.scheduledAt ?? upload.createdAt).getTime();
  const raw = { simulated: true, requestId: upload.requestId, jobId: upload.jobId, externalId: upload.externalId };
  const base = { requestId: upload.requestId, ...(upload.jobId ? { jobId: upload.jobId } : {}), externalId: upload.externalId, raw };
  if (upload.cancelledAt) {
    return { ...base, overall: 'cancelled', providerStatus: 'cancelled', perPlatform: [] };
  }
  const perPlatform: PlatformOutcome[] = upload.platforms.map((platform) => {
    const due = start + (PLATFORM_DELAY_S[platform] ?? 60) * 1000;
    const plan = upload.plan[platform] ?? { outcome: 'publish' as const };
    const row: PlatformOutcome = { platform, state: 'pending', postUrl: null, postId: null, retry: 'never', warnings: [], postIdPending: false };
    if (now.getTime() < due) return row;
    if (plan.outcome === 'fail') {
      return { ...row, state: 'failed', errorCode: plan.errorCode, errorMessage: plan.errorMessage ?? 'Simulated failure.', retry: retryAdviceFor(plan.errorCode) };
    }
    if (plan.outcome === 'inbox') {
      return { ...row, state: 'in_inbox', postId: postIdFor(upload, platform, true), warnings: ['Video sent to Inbox (No Public URL)'] };
    }
    const postId = postIdFor(upload, platform, false);
    return { ...row, state: 'published', postId, postUrl: `https://simulated.invalid/${platform}/${postId}` };
  });
  const done = perPlatform.filter((r) => r.state !== 'pending').length;
  const overall =
    upload.scheduledAt && now.getTime() < start ? 'scheduled' : done === perPlatform.length ? 'completed' : done > 0 ? 'in_progress' : 'pending';
  return { ...base, overall, providerStatus: overall, perPlatform };
}

/* ───────────── controls ───────────── */

/** Script the next accepted upload (merged with what is already scripted). */
export async function scriptPublishingSimulator(ctx: Ctx, script: SimulatorScript): Promise<void> {
  const next = scriptSchema.parse(script);
  await updateSim(ctx, PUBLISHING_SIMULATOR, 'control', 'script', (current) => {
    const prev = scriptSchema.safeParse(current ?? {});
    const merged = { ...(prev.success ? prev.data : {}), ...next, failPlatform: { ...(prev.success ? prev.data.failPlatform : {}), ...next.failPlatform } };
    return { data: merged, result: undefined };
  });
}

/** Mark a connected account as needing (or no longer needing) reconnection. */
export async function setSimulatedReauth(ctx: Ctx, username: string, platform: string, reauthRequired: boolean): Promise<void> {
  await updateSim(ctx, PUBLISHING_SIMULATOR, 'profile', key(username), (current) => {
    if (!current) throw new PublishingError('not_found', 'The simulated profile does not exist.');
    const profile = profileSchema.parse(current);
    const account = profile.accounts[platform];
    if (!account) throw new PublishingError('not_found', `The simulated profile has no ${platform} account.`);
    return { data: { ...profile, accounts: { ...profile.accounts, [platform]: { ...account, reauthRequired } } }, result: undefined };
  });
}

async function takeScript(ctx: Ctx): Promise<SimulatorScript> {
  return updateSim(ctx, PUBLISHING_SIMULATOR, 'control', 'script', (current) => {
    const parsed = scriptSchema.safeParse(current ?? {});
    const script = parsed.success ? parsed.data : {};
    const empty = !script.nextUpload && !script.tiktokToInbox && Object.keys(script.failPlatform ?? {}).length === 0;
    return { data: empty ? null : {}, result: script };
  });
}

/* ───────────── provider ───────────── */

export function createPublishingSimulator(ctx: Ctx): PublishingProvider {
  const now = () => ctx.now();

  async function loadProfile(username: string): Promise<SimProfile | null> {
    const data = await readSim(ctx, PUBLISHING_SIMULATOR, 'profile', key(username));
    return data ? profileSchema.parse(data) : null;
  }

  async function loadUpload(requestId: string): Promise<SimUpload | null> {
    const data = await readSim(ctx, PUBLISHING_SIMULATOR, 'upload', requestId);
    return data ? parseUpload(data) : null;
  }

  async function uploadByJob(jobId: string): Promise<SimUpload> {
    const link = await readSim(ctx, PUBLISHING_SIMULATOR, 'job', jobId);
    const requestId = typeof link?.requestId === 'string' ? link.requestId : null;
    const upload = requestId ? await loadUpload(requestId) : null;
    if (!upload) throw new PublishingError('not_found', 'No simulated scheduled post has this job id.', { httpStatus: 404 });
    return upload;
  }

  function accepted(upload: SimUpload, replay: boolean, notes: string[]): UploadAccepted {
    return {
      requestId: upload.requestId,
      jobId: upload.jobId,
      state: upload.scheduledAt ? 'scheduled' : 'accepted',
      scheduledAt: upload.scheduledAt ? new Date(upload.scheduledAt) : null,
      idempotentReplay: replay,
      status: null,
      notes,
      raw: { simulated: true, request_id: upload.requestId, job_id: upload.jobId },
    };
  }

  async function storeUpload(upload: SimUpload, action: string, summary: string): Promise<{ upload: SimUpload; created: boolean }> {
    return ctx.db(async () => {
      const { data, created } = await insertSimIfAbsent(ctx, PUBLISHING_SIMULATOR, 'upload', upload.requestId, upload);
      if (created) {
        if (upload.jobId) await insertSimIfAbsent(ctx, PUBLISHING_SIMULATOR, 'job', upload.jobId, { requestId: upload.requestId });
        await logActivity(ctx, { workflow: 'distribution', action, summary, subjectType: 'simulated_upload', subjectId: upload.requestId });
      }
      return { upload: parseUpload(data), created };
    });
  }

  async function ensureProfile(username: string, displayName: string | null): Promise<SimProfile> {
    const at = now();
    const profile: SimProfile = {
      username,
      displayName,
      createdAt: at.toISOString(),
      accounts: Object.fromEntries(PUBLISH_PLATFORMS.map((p) => [p, simAccount(username, p, at)])),
    };
    return ctx.db(async () => {
      const { data, created } = await insertSimIfAbsent(ctx, PUBLISHING_SIMULATOR, 'profile', key(username), profile);
      if (created) {
        await logActivity(ctx, {
          workflow: 'distribution',
          action: 'simulated_profile.created',
          summary: `Simulated publishing profile ${username} created with TikTok, Instagram and YouTube accounts.`,
          subjectType: 'simulated_profile',
          subjectId: username,
        });
      }
      return profileSchema.parse(data);
    });
  }

  return {
    id: 'simulator',

    async validate() {
      const uploads = await listSim(ctx, PUBLISHING_SIMULATOR, 'upload');
      return {
        ok: true,
        plan: 'Simulator',
        usage: { used: uploads.length, limit: null, remaining: null, unlimited: true, resetsAt: null },
        canTikTok: true,
        detail: 'Publishing is simulated: nothing is posted to any social account.',
      };
    },

    async listProfiles() {
      const rows = await listSim(ctx, PUBLISHING_SIMULATOR, 'profile');
      return rows.map((r) => toProfile(profileSchema.parse(r.data)));
    },

    async createProfile(username) {
      if (!/^[A-Za-z0-9_@-]{1,100}$/.test(username)) throw new PublishingError('validation', 'The profile name may contain only letters, digits, _, @ and -.');
      return toProfile(await ensureProfile(username, null));
    },

    async connectUrl(profile, opts) {
      // The simulated connect page completes at once: the requested accounts are (re)connected.
      const at = now();
      await updateSim(ctx, PUBLISHING_SIMULATOR, 'profile', key(profile), (current) => {
        if (!current) throw new PublishingError('not_found', 'The simulated profile does not exist.', { httpStatus: 404 });
        const p = profileSchema.parse(current);
        const accounts = { ...p.accounts };
        for (const platform of opts.platforms) accounts[platform] = { ...simAccount(p.username, platform, at), ...(accounts[platform] ? { accountId: accounts[platform].accountId } : {}), reauthRequired: false };
        return { data: { ...p, accounts }, result: undefined };
      });
      const url = new URL(opts.redirectUrl);
      url.searchParams.set('connect_status', 'success');
      url.searchParams.set('simulated', '1');
      return { url: url.toString(), expiresAt: new Date(at.getTime() + 48 * 3_600_000) };
    },

    async uploadVideo(req: UploadVideoRequest) {
      checkUploadRequest(req, now());
      const plan = buildUploadPlan(req);
      const existing = await loadUpload(req.requestId);
      if (existing) return accepted(existing, true, plan.notes);

      const profile = await loadProfile(req.profile);
      if (!profile) throw new PublishingError('not_found', 'The Upload-Post profile does not exist.', { httpStatus: 400, providerCode: 'profile_not_found' });
      if (!req.platforms.some((p) => profile.accounts[p])) {
        throw new PublishingError('platform_not_allowed', 'None of the chosen platforms is connected on this profile.', { httpStatus: 400 });
      }

      const script = await takeScript(ctx);
      if (script.nextUpload === 'fail_before_accept') {
        throw new PublishingError('network', 'Upload-Post could not be reached (simulated).', { outcomeUnknown: false, providerCode: 'ECONNREFUSED' });
      }
      const outcomes: SimUpload['plan'] = {};
      for (const platform of req.platforms) {
        const account = profile.accounts[platform];
        const scriptedCode = script.failPlatform?.[platform];
        if (!account) outcomes[platform] = { outcome: 'fail', errorCode: 'profile_platform_mapping_invalid', errorMessage: `The profile has no ${platform} account connected.` };
        else if (account.reauthRequired) outcomes[platform] = { outcome: 'fail', errorCode: 'account_reauth_required', errorMessage: `The ${platform} account must be reconnected.` };
        else if (scriptedCode) outcomes[platform] = { outcome: 'fail', errorCode: scriptedCode, errorMessage: `Simulated ${platform} failure.` };
        else if (platform === 'tiktok' && (script.tiktokToInbox || plan.fields.some(([n, v]) => n === 'post_mode' && v === 'MEDIA_UPLOAD'))) outcomes[platform] = { outcome: 'inbox' };
        else outcomes[platform] = { outcome: 'publish' };
      }
      const at = now();
      const upload: SimUpload = {
        requestId: req.requestId,
        jobId: req.scheduledAt ? `simjob_${sha256Hex(`${ctx.workspaceId}:${req.requestId}`).slice(0, 16)}` : null,
        externalId: req.externalId,
        profile: profile.username,
        platforms: [...req.platforms],
        title: req.title.slice(0, 200),
        createdAt: at.toISOString(),
        scheduledAt: req.scheduledAt ? req.scheduledAt.toISOString() : null,
        cancelledAt: null,
        accessTest: req.accessTest === true,
        fields: plan.fields,
        plan: outcomes,
        retryOf: null,
        retriedBy: null,
      };
      const stored = await storeUpload(
        upload,
        upload.jobId ? 'simulated_upload.scheduled' : 'simulated_upload.accepted',
        `Simulated upload ${upload.jobId ? 'scheduled' : 'accepted'} for ${upload.platforms.join(', ')}${upload.accessTest ? ' (access test)' : ''}.`,
      );
      if (script.nextUpload === 'timeout_after_accept' && stored.created) {
        throw new PublishingError('timeout', 'Upload-Post did not answer in time (simulated). The post may exist: look it up before sending again.', { outcomeUnknown: true });
      }
      return accepted(stored.upload, !stored.created, plan.notes);
    },

    async getStatus(ref) {
      const upload = 'requestId' in ref ? await loadUpload(ref.requestId) : await uploadByJob(ref.jobId);
      if (!upload) throw new PublishingError('not_found', 'No upload request found with this id.', { httpStatus: 404 });
      return simulatedStatus(upload, now());
    },

    async findByExternalId(externalId) {
      const rows = (await listSim(ctx, PUBLISHING_SIMULATOR, 'upload')).map((r) => parseUpload(r.data)).filter((u) => u.externalId === externalId);
      if (rows.length === 0) return null;
      const statuses = rows.map((u) => simulatedStatus(u, now()));
      const newest = rows.reduce((a, b) => (new Date(b.createdAt).getTime() >= new Date(a.createdAt).getTime() ? b : a));
      const anyRunning = statuses.some((s) => s.overall === 'pending' || s.overall === 'in_progress');
      const allCancelled = statuses.every((s) => s.overall === 'cancelled');
      const scheduled = statuses.some((s) => s.overall === 'scheduled');
      return {
        requestId: newest.requestId,
        ...(newest.jobId ? { jobId: newest.jobId } : {}),
        externalId,
        overall: allCancelled ? 'cancelled' : scheduled ? 'scheduled' : anyRunning ? 'in_progress' : 'completed',
        providerStatus: 'history',
        perPlatform: mergeOutcomes(statuses.flatMap((s) => s.perPlatform)),
        raw: { simulated: true, requests: rows.map((u) => u.requestId) },
      };
    },

    async cancelScheduled(jobId) {
      const upload = await uploadByJob(jobId);
      const at = now();
      return updateSim<{ cancelled: boolean; tooLate: boolean }>(ctx, PUBLISHING_SIMULATOR, 'upload', upload.requestId, async (current) => {
        const u = parseUpload(current);
        if (u.cancelledAt) return { data: null, result: { cancelled: true, tooLate: false } };
        if (!u.scheduledAt || at.getTime() >= new Date(u.scheduledAt).getTime() - CANCEL_CUTOFF_MS) {
          return { data: null, result: { cancelled: false, tooLate: true } };
        }
        await logActivity(ctx, {
          workflow: 'distribution',
          action: 'simulated_upload.cancelled',
          summary: `Simulated scheduled post ${jobId} cancelled.`,
          subjectType: 'simulated_upload',
          subjectId: u.requestId,
        });
        return { data: { ...u, cancelledAt: at.toISOString() }, result: { cancelled: true, tooLate: false } };
      });
    },

    async retryFailed(requestId) {
      const original = await loadUpload(requestId);
      if (!original) throw new PublishingError('not_found', 'No upload request found with this id.', { httpStatus: 404 });
      if (original.retriedBy) {
        const again = await loadUpload(original.retriedBy);
        if (again) return accepted(again, true, ['Only the failed platforms are retried; published ones are never posted again.']);
      }
      const status = simulatedStatus(original, now());
      if (status.overall !== 'completed') throw new PublishingError('validation', 'The upload has not finished yet.', { httpStatus: 409, providerCode: 'job_not_finished' });
      const failed = status.perPlatform.filter((r) => r.state === 'failed').map((r) => r.platform);
      if (failed.length === 0) throw new PublishingError('validation', 'Nothing failed, so nothing is retried.', { httpStatus: 409, providerCode: 'nothing_to_retry' });
      const profile = await loadProfile(original.profile);
      const retryId = `${requestId}-retry`;
      const retry: SimUpload = {
        ...original,
        requestId: retryId,
        jobId: null,
        platforms: failed,
        createdAt: now().toISOString(),
        scheduledAt: null,
        plan: Object.fromEntries(
          failed.map((p) => {
            const account = profile?.accounts[p];
            return [p, account?.reauthRequired ? { outcome: 'fail' as const, errorCode: 'account_reauth_required', errorMessage: `The ${p} account must be reconnected.` } : { outcome: 'publish' as const }];
          }),
        ),
        retryOf: requestId,
        retriedBy: null,
      };
      return ctx.db(async () => {
        const stored = await storeUpload(retry, 'simulated_upload.retried', `Simulated retry of ${failed.join(', ')} for upload ${requestId}.`);
        await updateSim(ctx, PUBLISHING_SIMULATOR, 'upload', requestId, (current) => ({ data: { ...parseUpload(current), retriedBy: retryId }, result: undefined }));
        return accepted(stored.upload, !stored.created, ['Only the failed platforms are retried; published ones are never posted again.']);
      });
    },

    async analytics(requestId) {
      const upload = await loadUpload(requestId);
      if (!upload) throw new PublishingError('not_found', 'No upload request found with this id.', { httpStatus: 404 });
      const at = now();
      const status = simulatedStatus(upload, at);
      const start = new Date(upload.scheduledAt ?? upload.createdAt).getTime();
      return status.perPlatform.map((row): PostMetrics => {
        if (row.state !== 'published') {
          return { platform: row.platform, postId: row.postId, postUrl: row.postUrl, views: null, likes: null, comments: null, shares: null, error: 'No public post to measure.', raw: { simulated: true } };
        }
        const seed = hashNumber(`${requestId}:${row.platform}`);
        const publishedAt = start + (PLATFORM_DELAY_S[row.platform] ?? 60) * 1000;
        const hours = Math.min(720, Math.max(0, Math.floor((at.getTime() - publishedAt) / 3_600_000)));
        const views = 100 + (seed % 900) + hours * (10 + (seed % 50));
        return {
          platform: row.platform,
          postId: row.postId,
          postUrl: row.postUrl,
          views,
          likes: Math.floor(views * 0.04),
          comments: Math.floor(views * 0.004),
          shares: Math.floor(views * 0.002),
          raw: { simulated: true, hoursSincePublish: hours },
        };
      });
    },

    verifyWebhook(rawBody, headers, secret) {
      return verifyUploadPostWebhook(rawBody, headers, secret, now());
    },
  };
}
