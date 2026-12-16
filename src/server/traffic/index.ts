/** Public API of the traffic domain. Other domains import from here only. */
export {
  assertValidExternalDestination,
  checkExternalDestination,
  createLink,
  getLink,
  getLinkBySlug,
  listLinks,
  proposeSlug,
  setLinkEnabled,
  type CreateLinkInput,
  type DestinationCheck,
  type Link,
  type LinkDestination,
  type LinkFilters,
  type LinkKind,
  type LinkSummary,
} from './links';
export { CLICK_PARAM, resolveRedirect, writeClick, type ClickRecord, type ClickWriter, type RedirectRequest, type RedirectResult } from './redirect';
export { classifyRequest, deviceOf, referrerHostOf, type Classification, type ClickClass, type Device } from './classify';
export {
  addLandingPageVersion,
  approveLandingPageVersion,
  createLandingPage,
  draftContentFromOffer,
  getLandingPage,
  landingContentSchema,
  listLandingPages,
  publishLandingPageVersion,
  rollbackLandingPage,
  type CreateLandingPageInput,
  type LandingPage,
  type LandingPageDetail,
  type LandingPageSummary,
  type LandingPageVersion,
} from './landing';
export { loadPublicLanding, pageMayShowAsset, type PublicLanding } from './public-page';
export { BEACON_LIMITS, beaconClientKey, resetBeaconLimiter, takeBeaconToken, type BeaconAction } from './rate-limit';
export {
  CONSENT_COOKIE,
  SESSION_COOKIE,
  VISITOR_COOKIE,
  attributionPermitted,
  establishSession,
  makeSessionRef,
  newVisitorIdFor,
  parseSessionRef,
  resolveSessionRef,
  resolveSessionRefIn,
  type EstablishInput,
  type EstablishResult,
  type ResolvedSession,
} from './sessions';
export {
  BEACON_EVENT_TYPES,
  EVENTS_PER_SESSION_PER_MINUTE,
  MAX_BEACON_BYTES,
  beaconSchema,
  recordBeaconEvents,
  recordServerEvent,
  type BeaconEventType,
  type BeaconInput,
  type RecordEventsResult,
} from './events';
export {
  ATTRIBUTION_RULE,
  applyLastClickRule,
  attributeOrder,
  getAttribution,
  listAttributions,
  listUnlinkedOrders,
  type AttributeOrderInput,
  type Attribution,
  type AttributionReason,
  type CandidateClick,
  type UnlinkedOrder,
  type UnlinkedReason,
} from './attribution';
export { clicksByLink, funnelCounts, trackingHealth, type FunnelCounts, type FunnelFilters, type LinkClickCount, type TrackingHealth } from './counts';
export {
  buildResult,
  createExperiment,
  decideExperiment,
  evaluateExperiment,
  experimentCounts,
  getExperiment,
  listExperiments,
  pauseExperiment,
  rollbackExperiment,
  startExperiment,
  stoppingRuleProblems,
  type CreateExperimentInput,
  type Experiment,
} from './experiments';
export { assignArm, compareArms, sampleSizePerArm, verdictOf, wilsonInterval } from './stats';
export { periodBounds } from './period';
export { assertOpaqueUtm, looksPersonal } from './utm';
export { pageOfVersion, publicSamplesOfProduct, trafficFormOptions, type FormOptions } from './options';
