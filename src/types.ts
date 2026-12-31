// Shared shapes for model-kit's pure math. Everything here is JSON-serialisable.

export type Tool = "claude" | "google" | "opencode";
export type LimitKind = "session" | "weekly" | "monthly";

export interface Promo {
  id: string;
  company: string;
  /** How much more work one meter point buys while this offer runs. A 2x offer means usage counts half. */
  times: number;
  from: string;
  to: string;
  note?: string;
  source?: string;
}

export interface MeterSample {
  tool: Tool;
  plan: string;
  window: string;
  kind: LimitKind;
  /** Epoch milliseconds. */
  at: number;
  /** Whole or fractional percent used on this limit. */
  usedPercent: number;
  /** Epoch milliseconds, or null when the provider gives no reset time. */
  resetsAt: number | null;
  source?: string;
}

export interface SpendEvent {
  id: string;
  /** Epoch milliseconds. */
  at: number;
  app: string;
  runId: string;
  leaseId?: string;
  tool: Tool;
  plan: string;
  /** API list-price dollars of work, before promotional counting. */
  usd: number;
  model?: string;
}

export type RateSource = "priors" | "measured" | "chart" | "published" | "shared" | "user";

/** One nominal spend entry kept with a chunk/observation so later promo edits can re-normalise it. */
export interface SpendSlice {
  at: number;
  usd: number;
}

export interface RateObservation {
  id: string;
  key: string;
  /** First sample timestamp of the stretch. */
  from: number;
  /** Last sample timestamp of the stretch. */
  to: number;
  /** End timestamp, used for recency ordering. */
  at: number;
  /** Meter points the stretch moved. */
  points: number;
  /** Sum of API list-price dollars attached to the stretch. */
  nominalUsd: number;
  /** Promo-normalised dollars: what the stretch would have cost at the normal counting rate. */
  normalizedUsd: number;
  /** Normal-rate dollars per meter point. */
  rate: number;
  events: number;
  clean: boolean;
  /** Optional raw nominal slices; when present, rate/normalizedUsd can be recomputed after promo edits. */
  slices?: SpendSlice[];
}

export interface RateEpoch {
  id: string;
  key: string;
  tool: Tool;
  plan: string;
  window: string;
  kind: LimitKind;
  /** Normal-rate dollars per meter point. */
  normalRate: number;
  source: RateSource;
  openedAt: number;
  closedAt?: number;
  observations: RateObservation[];
  /** Clean observations that disagree with this epoch and await confirmation. */
  pending: RateObservation[];
  version: number;
}

export type RateConfidence = "none" | "primary" | "prior" | "provisional" | "confident";

export interface RateEstimate {
  key: string;
  tool: Tool;
  plan: string;
  window: string;
  kind: LimitKind;
  /** Normal-rate dollars per point. */
  normalRate: number | null;
  /** Lower/upper uncertainty band for the normal-rate estimate. */
  rateLow: number | null;
  rateHigh: number | null;
  /** Active promotional multiplier for this tool's company. */
  promoMultiplier: number;
  /** Current dollars per point for display: normalRate * promoMultiplier. */
  effectiveRate: number | null;
  effectiveLow: number | null;
  effectiveHigh: number | null;
  /** Conservative effective rate reservations should use; keeps the established rate while a change is unconfirmed. */
  reservationRate: number | null;
  source: RateSource | null;
  confidence: RateConfidence;
  /** True when the latest local observation is older than the policy's freshness window. */
  stale: boolean;
  /** True when one or more disagreeing observations are waiting for confirmation. */
  changing: boolean;
  /** Recent clean measurement points backing the estimate. */
  points: number;
  observations: number;
  lastObservationAt: number | null;
  /** (highest recent rate - lowest) / median, or null when there is nothing to compare. */
  spread: number | null;
  note?: string;
}

export type SignalKind =
  | "unattributed-usage"
  | "rate-mismatch"
  | "promo-boundary-mismatch"
  | "unexpected-drop"
  | "stale-meter"
  | "epoch-opened"
  | "rate-change-confirmed"
  | "prior-confirmed"
  | "lease-cap"
  | "prior-mismatch";

export type SignalSeverity = "info" | "warning" | "critical";

export interface Signal {
  id: string;
  kind: SignalKind;
  severity: SignalSeverity;
  at: number;
  tool?: Tool;
  plan?: string;
  window?: string;
  key?: string;
  title: string;
  detail: string;
  evidence?: Record<string, unknown>;
  acknowledgedAt?: number;
  resolvedAt?: number;
}

export interface ChunkState {
  fromAt: number;
  startSampleAt: number;
  toAt: number;
  points: number;
  nominalUsd: number;
  normalizedUsd: number;
  events: number;
  contaminated: boolean;
  anomalySignaled: boolean;
  mismatchSignaled: boolean;
  slices: SpendSlice[];
}

export interface PendingSpend {
  nominalUsd: number;
  normalizedUsd: number;
  events: number;
  firstAt: number | null;
  lastAt: number | null;
  slices: SpendSlice[];
}

export interface WindowTracker {
  key: string;
  tool: Tool;
  plan: string;
  window: string;
  kind: LimitKind;
  prev: MeterSample | null;
  chunk: ChunkState | null;
  pending: PendingSpend;
  lastResetAt?: number;
  /** Number of this window's samples currently kept in state.samples. */
  storedSamples: number;
}

export interface LimitPolicy {
  /** Clean movement needed before a provisional recent estimate is shown. */
  provisionalPoints: number;
  /** Clean recent movement needed before the estimate is called confident. */
  confidentPoints: number;
  /** Only clean observations newer than this count toward the current estimate. */
  recentHours: number;
  /** Exponential recency half-life for weighting observations. */
  halfLifeHours: number;
  /** No local observation in this many hours marks a measured rate stale. */
  staleAfterHours: number;
}

export interface EngineConfig {
  policies: Record<LimitKind, LimitPolicy>;
  /** Relative disagreement needed to call a rate mismatch or open a new epoch. */
  changeTolerance: number;
  /** Number of consecutive agreeing disagreeing observations needed to switch epochs. */
  changeConfirmations: number;
  /** A chunk is clean when |observed points - expected points| <= max(this, ratio * points). */
  cleanGapTolerancePoints: number;
  cleanGapToleranceRatio: number;
  /** A per-tick positive gap of at least this many points can raise an early signal. */
  unattributedMinPoints: number;
  unattributedMinRatio: number;
  /** resetsAt values this close are treated as wobble, not a new window. */
  resetsAtWobbleMs: number;
  /** Drops no larger than this many points are treated as meter jitter, not a reset or adjustment. */
  meterJitterPoints: number;
  /** Sample timestamps this far ahead of the host clock are rejected as skewed. */
  maxFutureSkewMs: number;
  /** A meter sample older than this cannot be used for admission or stopping. */
  staleMeterMs: number;
  /** Points kept free on every limit: usable ceiling is (100 - safetyMarginPoints)%. */
  safetyMarginPoints: number;
  /** Default lease lifetime; an expired lease releases its reservation. */
  leaseTtlMs: number;
  /** How close a promo boundary must be before a mismatch is tagged as promo-boundary. */
  promoBoundaryGraceMs: number;
  maxRecentObservations: number;
  maxObservationsPerEpoch: number;
  /** Extra fraction reserved when the rate is only a prior or otherwise uncertain. */
  priorUncertaintyRatio: number;
  /** Relative gap between local observed $/point and Priors before an inconsistency signal is raised. */
  inconsistencyTolerance: number;
  /** Claude's 5-hour window value as a fraction of its weekly window value (Priors gives plan totals only). */
  claudeSessionShareOfWeekly: number;
  maxStoredSamplesPerKey: number;
  maxStoredSpendEvents: number;
  maxStoredSignals: number;
}

export interface Lease {
  id: string;
  runId: string;
  app: string;
  tool: Tool;
  plan: string;
  /** Canonical dollar cap (API list-price dollars of work). */
  capUsd: number;
  spentUsd: number;
  createdAt: number;
  expiresAt: number;
  status: "active" | "released" | "expired";
}

export interface PriorsSource {
  name: string;
  url: string;
}

export interface PriorsModel {
  id: string;
  name: string;
  lab?: string;
  valuePerDollar?: number | null;
  assumed?: boolean;
  notCounted?: string;
  note?: string;
}

export interface PriorsPlan {
  name: string;
  feeUsd: number;
  valuePerDollar: number | null;
  models: PriorsModel[];
}

export interface PriorsCompany {
  id: string;
  name: string;
  defaultPlan?: string;
  plans: PriorsPlan[];
}

export interface PriorsPromotion {
  id: string;
  plan: string;
  multiple: number;
  from: string;
  until: string;
  scope?: string;
  url?: string;
}

/** The subset of Priors' /api/v1/subsidies response that Model Kit uses and stores. */
export interface PriorsData {
  date: string;
  version: string;
  page?: string;
  sources: PriorsSource[];
  fields?: Record<string, string>;
  companies: PriorsCompany[];
  promotions: PriorsPromotion[];
  resets?: unknown[];
}

export interface EngineState {
  version: 1;
  /** Bumped on every accepted mutation; a host can use it to cache derived views. */
  revision: number;
  seq: number;
  config: EngineConfig;
  /** Priors' plan/promo snapshot; primary source of plan value and dated promotions. Null runs local fallback only. */
  priors: PriorsData | null;
  promos: Promo[];
  samples: MeterSample[];
  spend: SpendEvent[];
  /** Durable spend-id dedupe set (prefixed keys), kept even when old spend events are trimmed. */
  spendIds: Record<string, true>;
  epochs: Record<string, RateEpoch[]>;
  trackers: Record<string, WindowTracker>;
  leases: Record<string, Lease>;
  signals: Signal[];
}

export const LIMIT_KINDS: readonly LimitKind[] = ["session", "weekly", "monthly"];

export const DEFAULT_CONFIG: EngineConfig = {
  policies: {
    session: { provisionalPoints: 3, confidentPoints: 5, recentHours: 72, halfLifeHours: 24, staleAfterHours: 72 },
    weekly: { provisionalPoints: 3, confidentPoints: 5, recentHours: 14 * 24, halfLifeHours: 72, staleAfterHours: 14 * 24 },
    monthly: { provisionalPoints: 3, confidentPoints: 5, recentHours: 30 * 24, halfLifeHours: 7 * 24, staleAfterHours: 30 * 24 },
  },
  changeTolerance: 0.25,
  changeConfirmations: 2,
  cleanGapTolerancePoints: 1.5,
  cleanGapToleranceRatio: 0.25,
  unattributedMinPoints: 1,
  unattributedMinRatio: 0.5,
  resetsAtWobbleMs: 10 * 60_000,
  meterJitterPoints: 0.25,
  maxFutureSkewMs: 5 * 60_000,
  staleMeterMs: 5 * 60_000,
  safetyMarginPoints: 5,
  leaseTtlMs: 30 * 60_000,
  promoBoundaryGraceMs: 30 * 60_000,
  maxRecentObservations: 12,
  maxObservationsPerEpoch: 60,
  priorUncertaintyRatio: 0.25,
  inconsistencyTolerance: 0.25,
  claudeSessionShareOfWeekly: 0.14,
  maxStoredSamplesPerKey: 500,
  maxStoredSpendEvents: 5000,
  maxStoredSignals: 2000,
};
