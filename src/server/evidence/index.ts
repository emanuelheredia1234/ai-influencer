/** Public API of the evidence domain. Other domains import from here only. */
export {
  createProduct,
  effectiveHealth,
  getProduct,
  getProductRecord,
  listProducts,
  requireProduct,
  type CreateProductInput,
  type ProductRecord,
  type ProductSummary,
  type SourceOverview,
} from './products';
export {
  getSource,
  getSourceVersion,
  importFileSource,
  importTextSource,
  importUrlSource,
  listSegments,
  listSources,
  listSourceVersions,
  type ImportResult,
} from './sources';
export {
  approveOfferVersion,
  getCurrentOfferVersion,
  getOfferVersion,
  listOfferVersions,
  requestOfferExtraction,
  type OfferFields,
} from './offers';
export {
  addClaim,
  claimCopy,
  classifyClaim,
  decideClaim,
  getClaim,
  isClaimUsable,
  listClaims,
  listUsableClaims,
  type ClaimDecisionInput,
  type ClaimFilters,
  type ClaimWithEvidence,
} from './claims';
export {
  comparePrices,
  getConflict,
  listConflicts,
  openConflicts,
  resolveConflict,
  setCheckoutPrice,
  type ConflictResolution,
  type PriceComparison,
} from './conflicts';
export { listPendingRegeneration, onOfferChanged, type AffectedDependent, type OfferChange, type OfferChangeListener } from './changes';
export { recheckBeforeRelease, refreshSource, requestRefresh, type RefreshOutcome, type ReleaseChange } from './watch';
export {
  findActiveGrant,
  expireRightsGrants,
  grantRights,
  hasActiveGrant,
  listProductSamples,
  listRights,
  listSampleAssets,
  makeSamplePublic,
  renderSamplePage,
  revokeRights,
  type GrantRightsInput,
  type SampleAsset,
} from './rights';
export {
  OFFER_FIELDS,
  describeLocator,
  priceLabel,
  scannedPagesOf,
  type Claim,
  type Conflict,
  type OfferField,
  type OfferVersion,
  type Product,
  type RightsGrant,
  type Source,
  type SourceSegment,
  type SourceVersion,
} from './types';
