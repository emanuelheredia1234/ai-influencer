/** Public API of the measurement domain. Other domains import from here only. */
export {
  APPROACH_LABELS,
  conversionByApproach,
  dashboard,
  evidenceOfBars,
  type ApproachBar,
  type ConversionRow,
  type CurrencyDashboard,
  type Dashboard,
  type ExcludedLine,
} from './dashboard';
export { A7_NOTE, funnelTable, totalOf, trackedCohort, type FunnelRow, type FunnelTable, type FunnelTotal, type TrackedCohort } from './funnel';
export { budgetView, type BudgetView, type CeilingLine, type CostBasisLabel, type PresenterCostLine, type ReservationView } from './budget';
export { H1_CAVEATS, presenterComparison, type PresenterComparison, type PresenterFilters, type PresenterMoney, type PresenterRow } from './presenters';
export { recommendation, type Recommendation } from './recommendation';
export { consoleTiles, type ConsoleTiles, type UnusedBudget } from './console';
export { ALLOCATION_RULE, OUTCOME_LABELS, portfolio, type MoneyLine, type PortfolioCampaign, type PortfolioProduct, type PortfolioView } from './portfolio';
export {
  MIN_ORDERS_TO_EXPAND,
  NARROW_GAP_SHARE,
  X1_STEPS,
  breakEven,
  budgetTiles,
  cohortReadings,
  compareApproaches,
  compareLeaders,
  contributionOf,
  diagnoseFunnel,
  linkedShare,
  percentText,
  presenterContribution,
  rateOf,
  reconcileToHeadline,
  roundMinor,
  type BreakEven,
  type CohortReadings,
  type LinkedShare,
  type StepReading,
} from './calc';
export { currentPeriod, previousPeriod, resolvePeriod } from './month';
