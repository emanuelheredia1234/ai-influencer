/**
 * Which publishing provider the distribution domain talks to, plus the few seams tests use.
 * Production: `getPublishingProvider(ctx)` (Upload-Post with a key, the simulator otherwise and
 * always in demo workspaces). Tests may inject a scripted provider and a destination checker.
 */
import type { Ctx } from '@/server/core';
import { getPublishingProvider, type PublishingProvider } from '@/server/providers/publishing';
import { checkExternalDestination, type DestinationCheck } from '@/server/traffic';

type ProviderFactory = (ctx: Ctx) => PublishingProvider | Promise<PublishingProvider>;
type DestinationChecker = (url: string, now: Date) => Promise<DestinationCheck>;

const hooks = globalThis as unknown as {
  __distributionProvider?: ProviderFactory | null;
  __distributionDestinationChecker?: DestinationChecker | null;
};

/** Tests: answer every provider lookup with this factory (null restores the default). */
export function setPublishingProviderForTests(factory: ProviderFactory | null): void {
  hooks.__distributionProvider = factory;
}

/** Tests: check external destinations without the network (null restores the default). */
export function setDestinationCheckerForTests(checker: DestinationChecker | null): void {
  hooks.__distributionDestinationChecker = checker;
}

export async function publishingProviderFor(ctx: Ctx): Promise<PublishingProvider> {
  const factory = hooks.__distributionProvider;
  return factory ? factory(ctx) : getPublishingProvider(ctx);
}

/** Network check of an external destination. Call it outside any transaction. */
export async function checkDestination(ctx: Ctx, url: string): Promise<DestinationCheck> {
  const checker = hooks.__distributionDestinationChecker;
  if (checker) return checker(url, ctx.now());
  return checkExternalDestination(url, { now: ctx.now() });
}
