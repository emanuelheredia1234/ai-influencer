/**
 * Publishing provider layer (ARCHITECTURE §7, REQUIREMENTS D1–D5). `getPublishingProvider(ctx)`
 * returns the Upload-Post adapter when the workspace (or deployment) has a key, and the
 * simulator otherwise; demo workspaces always get the simulator.
 */
import { maskSecret } from '@/lib/crypto';
import type { Ctx } from '@/server/core';
import { resolveCredential } from '../credentials';
import type { ConnectionStatus } from '../types';
import { createPublishingSimulator } from './simulator';
import type { PublishingProvider } from './types';
import { createUploadPostProvider, type UploadPostConfig } from './upload-post';

export * from './types';
export { ACCESS_TEST_SUPPORT, accessTestSupport, buildUploadPlan, checkUploadRequest, type AccessTestSupport, type FormField, type UploadPlan } from './form';
export { mergeOutcomes, normalizePlatformRow, normalizeResults, normalizeStatusBody, overallFrom, retryAdviceFor, settleStalledRows } from './normalize';
export { httpUrlOrNull, sanitizeMessage, sanitizeRaw } from './sanitize';
export { CONNECT_URL_TTL_MS, UPLOAD_POST_BASE_URL, createUploadPostProvider, errorFromResponse, errorFromThrown, type UploadPostConfig } from './upload-post';
export { UPLOAD_POST_WEBHOOK_TOLERANCE_SECONDS, parseProviderDate, signUploadPostPayload, verifyUploadPostWebhook } from './webhook';
export { PUBLISHING_SIMULATOR, createPublishingSimulator, scriptPublishingSimulator, setSimulatedReauth, simulatedStatus, type SimulatorScript } from './simulator';

export type PublishingProviderOptions = Pick<UploadPostConfig, 'fetch' | 'baseUrl' | 'timeoutMs' | 'uploadTimeoutMs' | 'connectPage'>;

export async function getPublishingProvider(ctx: Ctx, opts: PublishingProviderOptions = {}): Promise<PublishingProvider> {
  const key = await resolveCredential(ctx, 'upload_post');
  if (!key) return createPublishingSimulator(ctx);
  return createUploadPostProvider({ apiKey: key.secret, now: ctx.now, ...opts });
}

/**
 * Simulated without a key. With a key: `test` until `validate()` succeeds (pass `check: false`
 * to skip the network call), `live` once it does, `error` when Upload-Post rejects it. The
 * detail says when TikTok needs a paid Upload-Post plan. Direct publishing is still enabled per
 * account only after a proven access test (REQUIREMENTS D1): that is the distribution domain's.
 */
export async function describePublishingConnection(
  ctx: Ctx,
  opts: PublishingProviderOptions & { check?: boolean } = {},
): Promise<ConnectionStatus> {
  const key = await resolveCredential(ctx, 'upload_post');
  if (!key) {
    return {
      key: 'publishing',
      label: 'Simulator',
      mode: 'simulated',
      source: 'none',
      detail: ctx.workspace.isDemo
        ? 'The sample workspace publishes to a simulator. Nothing reaches a social account.'
        : 'Publishing is simulated. Nothing reaches a social account until an Upload-Post key is added.',
      action: ctx.workspace.isDemo ? undefined : 'Add an Upload-Post API key on Settings → Connections.',
    };
  }
  const masked = maskSecret(key.secret);
  if (opts.check === false) {
    return {
      key: 'publishing',
      label: 'Upload-Post',
      mode: 'test',
      source: key.source,
      masked,
      detail: 'An Upload-Post key is saved but has not been checked yet.',
      action: 'Check the connection before publishing.',
    };
  }
  const { check: _check, ...providerOpts } = opts;
  const result = await createUploadPostProvider({ apiKey: key.secret, now: ctx.now, ...providerOpts }).validate();
  if (!result.ok) {
    return {
      key: 'publishing',
      label: 'Upload-Post',
      mode: result.errorCode === 'auth' ? 'error' : 'test',
      source: key.source,
      masked,
      detail: result.detail,
      action: result.errorCode === 'auth' ? 'Replace the Upload-Post API key.' : 'Try the check again later.',
    };
  }
  return {
    key: 'publishing',
    label: 'Upload-Post',
    mode: 'live',
    source: key.source,
    masked,
    detail: `${result.detail} Each account still needs a private access test before direct publishing.`,
    action: result.canTikTok ? undefined : 'Upgrade the Upload-Post plan to Basic or higher to post to TikTok.',
  };
}
