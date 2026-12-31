// Recent-epoch rate estimation. A rate is normal-rate API dollars per one meter point.
import type {
  EngineState,
  LimitKind,
  LimitPolicy,
  Promo,
  RateConfidence,
  RateEpoch,
  RateEstimate,
  RateObservation,
  RateSource,
  Tool,
} from "./types.ts";
import { TOOL_COMPANY, rateKey, publishedWindow, PUBLISHED_WINDOWS } from "./plans.ts";
import { activeMultiplier, slicesNominalUsd, slicesNormalizedUsd } from "./promos.ts";
import { priorsRateEstimate } from "./priors.ts";
import { own, touch } from "./state.ts";

export function currentEpoch(state: EngineState, key: string): RateEpoch | null {
  const list = own(state.epochs, key);
  if (!list?.length) return null;
  return [...list].reverse().find((e) => e.closedAt === undefined) ?? null;
}

export interface WeightedValue {
  value: number;
  weight: number;
}

/** Weighted median. Returns null for an empty list or non-positive total weight. */
export function weightedMedian(items: readonly WeightedValue[]): number | null {
  const usable = items.filter((i) => Number.isFinite(i.value) && Number.isFinite(i.weight) && i.weight > 0);
  if (!usable.length) return null;
  const sorted = [...usable].sort((a, b) => a.value - b.value);
  const total = sorted.reduce((sum, i) => sum + i.weight, 0);
  let seen = 0;
  for (const item of sorted) {
    seen += item.weight;
    if (seen >= total / 2) return item.value;
  }
  return sorted[sorted.length - 1]!.value;
}

/** Clean observations inside the policy's recency horizon, newest last. */
export function recentCleanObservations(
  epoch: RateEpoch,
  now: number,
  policy: LimitPolicy,
  maxObservations: number,
): RateObservation[] {
  const cutoff = now - policy.recentHours * 3_600_000;
  return epoch.observations
    .filter((o) => o.clean && o.at >= cutoff && o.at <= now)
    .sort((a, b) => a.at - b.at)
    .slice(-Math.max(1, maxObservations));
}

/** Recompute one observation's normalised dollars and rate from its raw slices under current promos. */
export function repriceObservation(
  observation: RateObservation,
  promos: EngineState["promos"],
  tool: Tool,
): RateObservation {
  if (!observation.slices?.length) return observation;
  const company = TOOL_COMPANY[tool];
  const normalizedUsd = slicesNormalizedUsd(observation.slices, promos, company);
  const nominalUsd = slicesNominalUsd(observation.slices);
  return {
    ...observation,
    nominalUsd,
    normalizedUsd,
    rate: observation.points > 0 ? normalizedUsd / observation.points : 0,
  };
}

/** Clean in-horizon observations, repriced against the promos active in the state right now. */
export function recentRepricedObservations(
  state: EngineState,
  epoch: RateEpoch,
  now: number,
  policy: LimitPolicy = state.config.policies[epoch.kind],
): RateObservation[] {
  return recentCleanObservations(epoch, now, policy, state.config.maxRecentObservations)
    .map((o) => repriceObservation(o, state.promos, epoch.tool));
}

/**
 * The rate a new observation should be compared against. For a measured epoch this is the recent
 * weighted median recomputed from raw slices, so editing the promo registry immediately corrects
 * both the estimate and the reference used for learning.
 */
export function epochReferenceRate(state: EngineState, epoch: RateEpoch, now: number): number {
  if (epoch.source !== "measured") return epoch.normalRate;
  const policy = state.config.policies[epoch.kind];
  const recent = recentRepricedObservations(state, epoch, now, policy);
  const measured = recentRate(recent, now, policy);
  return measured?.rate ?? epoch.normalRate;
}

function recencyWeight(observation: RateObservation, now: number, policy: LimitPolicy): number {
  const ageHours = Math.max(0, now - observation.at) / 3_600_000;
  return observation.points * Math.pow(0.5, ageHours / policy.halfLifeHours);
}

export interface RecentRate {
  rate: number;
  points: number;
  observations: number;
  /** Lower/upper uncertainty bounds for the normal rate. */
  low: number;
  high: number;
  spread: number | null;
  lastObservationAt: number;
}

/** Weighted recent median and its uncertainty from a list of clean observations. */
export function recentRate(
  observations: readonly RateObservation[],
  now: number,
  policy: LimitPolicy,
): RecentRate | null {
  if (!observations.length) return null;
  const weights = observations.map((o) => recencyWeight(o, now, policy));
  const rate = weightedMedian(observations.map((o, i) => ({ value: o.rate, weight: weights[i]! })));
  if (rate === null) return null;
  const points = observations.reduce((sum, o) => sum + o.points, 0);
  const rates = observations.map((o) => o.rate);
  const min = Math.min(...rates);
  const max = Math.max(...rates);
  const spread = observations.length > 1 ? (max - min) / rate : null;
  // Whole-percent rounding gives each stretch roughly ±1 point of endpoint error. Independent
  // stretches add in quadrature, so the relative rounding uncertainty is sqrt(count) / points.
  const quantError = Math.min(0.5, Math.sqrt(observations.length) / Math.max(1, points));
  const spreadError = spread !== null ? spread / 2 : 0;
  const err = Math.min(0.9, Math.max(quantError, spreadError));
  const lastObservationAt = observations.reduce((top, o) => Math.max(top, o.at), 0);
  // The band must at least cover every recent cluster; a bimodal mix cannot exclude the new one.
  return {
    rate,
    points,
    observations: observations.length,
    low: Math.min(rate * (1 - err), min),
    high: Math.max(rate * (1 + err), max),
    spread,
    lastObservationAt,
  };
}

function noneEstimate(tool: Tool, plan: string, window: string, kind: LimitKind, promoMultiplier: number): RateEstimate {
  return {
    key: rateKey(tool, plan, window),
    tool,
    plan,
    window,
    kind,
    normalRate: null,
    rateLow: null,
    rateHigh: null,
    promoMultiplier,
    effectiveRate: null,
    effectiveLow: null,
    effectiveHigh: null,
    reservationRate: null,
    source: null,
    confidence: "none",
    stale: false,
    changing: false,
    points: 0,
    observations: 0,
    lastObservationAt: null,
    spread: null,
    note: "No rate has been measured or seeded for this limit yet.",
  };
}

function estimateFromEpoch(state: EngineState, epochInput: RateEpoch, now: number): RateEstimate {
  const policy = state.config.policies[epochInput.kind];
  const company = TOOL_COMPANY[epochInput.tool];
  const promoMultiplier = activeMultiplier(state.promos, company, now);
  // Reprice observations from raw slices under today's promo registry.
  const epoch: RateEpoch = {
    ...epochInput,
    observations: epochInput.observations.map((o) => repriceObservation(o, state.promos, epochInput.tool)),
    pending: epochInput.pending.map((o) => repriceObservation(o, state.promos, epochInput.tool)),
  };
  const recent = recentCleanObservations(epoch, now, policy, state.config.maxRecentObservations);
  const latestClean = epoch.observations.reduce<number | null>((top, o) => (o.clean ? Math.max(top ?? 0, o.at) : top), null);
  const staleAfter = policy.staleAfterHours * 3_600_000;
  // A stale pending vote must not decide an epoch change weeks later.
  const pendingFresh = epoch.pending.filter((p) => now - p.at <= policy.recentHours * 3_600_000);
  const changing = pendingFresh.length > 0;
  const stale = latestClean === null || now - latestClean > staleAfter;

  let normalRate: number;
  let low: number;
  let high: number;
  let confidence: RateConfidence;
  let points = 0;
  let observations = 0;
  let spread: number | null = null;
  let lastObservationAt = latestClean;
  let note: string | undefined;
  let source: RateEpoch["source"] = epoch.source;

  const measured = recentRate(recent, now, policy);
  if (epoch.source === "measured" && measured) {
    normalRate = measured.rate;
    low = measured.low;
    high = measured.high;
    points = measured.points;
    observations = measured.observations;
    spread = measured.spread;
    lastObservationAt = measured.lastObservationAt;
    confidence = !changing && points >= policy.confidentPoints && !stale ? "confident" : "provisional";
    if (stale) note = "Measured rate is stale: no recent clean movement.";
    else if (changing) note = "A recent change is awaiting confirmation; treating the rate as provisional.";
    else if (confidence === "provisional") note = `Only ${points.toFixed(1)} clean points recently; need ${policy.confidentPoints} for confident.`;
  } else if (epoch.source === "measured") {
    // Measured before, but nothing recent enough to re-estimate.
    normalRate = epoch.normalRate;
    const err = state.config.priorUncertaintyRatio;
    low = normalRate * (1 - err);
    high = normalRate * (1 + err);
    confidence = "provisional";
    note = "Measured rate is stale; no recent clean movement.";
  } else {
    // A chart/published/shared/user prior anchors the rate until measurements confirm it.
    // Even before confirmation, report any recent clean local observations instead of hiding them.
    normalRate = epoch.normalRate;
    const err = state.config.priorUncertaintyRatio;
    low = normalRate * (1 - err);
    high = normalRate * (1 + err);
    confidence = "prior";
    if (measured) {
      points = measured.points;
      observations = measured.observations;
      spread = measured.spread;
      lastObservationAt = measured.lastObservationAt;
      note = `Prior rate from ${epoch.source}; ${points.toFixed(1)} recent clean points agree, ${Math.max(0, policy.confidentPoints - points).toFixed(1)} more needed to confirm it locally.`;
      source = epoch.source;
    } else {
      note = `Prior rate from ${epoch.source}; not yet confirmed by local measurement.`;
    }
  }

  return {
    key: epoch.key,
    tool: epoch.tool,
    plan: epoch.plan,
    window: epoch.window,
    kind: epoch.kind,
    normalRate,
    rateLow: low,
    rateHigh: high,
    promoMultiplier,
    effectiveRate: normalRate * promoMultiplier,
    effectiveLow: low * promoMultiplier,
    effectiveHigh: high * promoMultiplier,
    reservationRate: low * promoMultiplier,
    source,
    confidence,
    stale: epoch.source === "measured" && stale,
    changing,
    points,
    observations,
    lastObservationAt,
    spread,
    ...(note ? { note } : {}),
  };
}

/** Estimate one plan limit's rate at `now`, with active promos and recency applied. */
export function estimateRate(
  state: EngineState,
  tool: Tool,
  plan: string,
  window: string,
  now: number,
): RateEstimate {
  // Priors is primary: plans, plan value and dated promotions come from its API/snapshot.
  // Local epoch estimation is used only when Priors has no figure for this plan/window (backup)
  // or when state.priors is explicitly null (offline/local-only mode).
  const primary = priorsRateEstimate(state, tool, plan, window, now);
  if (primary) return primary;

  const key = rateKey(tool, plan, window);
  const epoch = currentEpoch(state, key);
  const promoMultiplier = activeMultiplier(state.promos, TOOL_COMPANY[tool], now);
  const base = epoch
    ? estimateFromEpoch(state, epoch, now)
    : noneEstimate(tool, plan, window, publishedWindow(tool, plan, window)?.kind ?? "weekly", promoMultiplier);

  // An in-progress clean chunk can already say something once it reaches the provisional threshold.
  // It never upgrades to confident until it closes as a clean observation.
  const tracker = own(state.trackers, key);
  const chunk = tracker?.chunk ?? null;
  if (!chunk || chunk.contaminated || chunk.points <= 0 || !(chunk.normalizedUsd > 0)) return base;
  const policy = state.config.policies[tracker!.kind];
  if (chunk.points < policy.provisionalPoints) return base;
  const chunkStale = now - chunk.toAt > policy.staleAfterHours * 3_600_000;

  // Reprice the in-progress chunk from raw slices under current promos.
  const chunkNormalized = chunk.slices?.length
    ? slicesNormalizedUsd(chunk.slices, state.promos, TOOL_COMPANY[tool])
    : chunk.normalizedUsd;
  if (!(chunkNormalized > 0)) return base;
  const candidateRate = chunkNormalized / chunk.points;
  if (epoch && base.confidence === "confident" && !base.changing) {
    const relative = Math.abs(candidateRate - base.normalRate!) / base.normalRate!;
    if (relative <= state.config.changeTolerance && !chunkStale) return base;
  }

  const pseudo: RateObservation = {
    id: "provisional",
    key,
    from: chunk.fromAt,
    to: chunk.toAt,
    at: chunk.toAt,
    points: chunk.points,
    nominalUsd: chunk.slices?.length ? slicesNominalUsd(chunk.slices) : chunk.nominalUsd,
    normalizedUsd: chunkNormalized,
    rate: candidateRate,
    events: chunk.events,
    clean: true,
    ...(chunk.slices?.length ? { slices: chunk.slices.map((s) => ({ ...s })) } : {}),
  };
  const recent = epoch && epoch.kind === tracker!.kind
    ? recentRepricedObservations(state, epoch, now, policy)
    : [];
  const disagreeing = epoch
    ? Math.abs(candidateRate - base.normalRate!) / (base.normalRate || 1) > state.config.changeTolerance
    : false;
  const combined = disagreeing ? [pseudo] : [...recent, pseudo];
  const provisional = recentRate(combined, now, policy);
  if (!provisional) return base;
  const changing = base.changing || disagreeing;
  const source = base.source ?? "measured";
  const effectiveRate = provisional.rate * promoMultiplier;
  return {
    key,
    tool,
    plan,
    window,
    kind: tracker!.kind,
    normalRate: provisional.rate,
    rateLow: provisional.low,
    rateHigh: provisional.high,
    promoMultiplier,
    effectiveRate,
    effectiveLow: provisional.low * promoMultiplier,
    effectiveHigh: provisional.high * promoMultiplier,
    // While a change is unconfirmed, reservations keep using the established epoch's
    // conservative rate instead of swinging with every provisional 3-point chunk.
    reservationRate: disagreeing || base.changing
      ? base.reservationRate ?? provisional.low * promoMultiplier
      : provisional.low * promoMultiplier,
    source,
    confidence: "provisional",
    stale: chunkStale,
    changing,
    points: provisional.points,
    observations: recent.length,
    lastObservationAt: latestCleanAt(epoch) ?? chunk.toAt,
    spread: provisional.spread,
    note: chunkStale
      ? `Provisional recent movement is stale (last clean point ${new Date(chunk.toAt).toISOString()}); treat the rate as provisional and refresh the meter.`
      : disagreeing
        ? `Provisional recent movement implies $${provisional.rate.toFixed(4)}/point versus the established $${base.normalRate?.toFixed(4)}; waiting for confirmation.`
        : `Provisional from ${chunk.points.toFixed(1)} recent clean points in progress (${policy.confidentPoints} needed to close a confident observation).`,
  };
}

function latestCleanAt(epoch: RateEpoch | null): number | null {
  if (!epoch) return null;
  let top: number | null = null;
  for (const o of epoch.observations) if (o.clean) top = Math.max(top ?? 0, o.at);
  return top;
}

/** Estimate every rate key currently known to the engine (epochs and in-progress windows). */
export function allRateEstimates(state: EngineState, now: number): RateEstimate[] {
  const seen = new Set<string>();
  const out: RateEstimate[] = [];
  for (const epoch of Object.values(state.epochs).flat()) {
    if (seen.has(epoch.key)) continue;
    seen.add(epoch.key);
    out.push(estimateRate(state, epoch.tool, epoch.plan, epoch.window, now));
  }
  for (const tracker of Object.values(state.trackers)) {
    if (seen.has(tracker.key)) continue;
    seen.add(tracker.key);
    const estimate = estimateRate(state, tracker.tool, tracker.plan, tracker.window, now);
    if (estimate.confidence !== "none") out.push(estimate);
  }
  return out.sort((a, b) => a.key.localeCompare(b.key));
}

export interface SeedPriorInput {
  tool: Tool;
  plan: string;
  window: string;
  kind?: LimitKind;
  normalRate: number;
  source?: Exclude<RateSource, "measured">;
  at?: number;
  note?: string;
}

/** Seeds a prior epoch for a limit if none is active yet. Returns the active epoch. */
export function seedPriorRate(state: EngineState, input: SeedPriorInput): RateEpoch {
  if (!Number.isFinite(input.normalRate) || input.normalRate <= 0) throw new Error("A prior rate must be positive.");
  const key = rateKey(input.tool, input.plan, input.window);
  const existing = currentEpoch(state, key);
  if (existing) return existing;
  const kind = input.kind ?? publishedWindow(input.tool, input.plan, input.window)?.kind ?? "weekly";
  const epoch: RateEpoch = {
    id: `epoch-${++state.seq}`,
    key,
    tool: input.tool,
    plan: input.plan,
    window: input.window,
    kind,
    normalRate: input.normalRate,
    source: input.source ?? "user",
    openedAt: input.at ?? 0,
    observations: [],
    pending: [],
    version: 1,
  };
  const list = own(state.epochs, key);
  if (list) list.push(epoch);
  else state.epochs[key] = [epoch];
  touch(state);
  return epoch;
}

/** Seeds every published (non-null) plan-window figure. Existing epochs are left alone. */
export function seedPublishedRates(state: EngineState, at = 0): RateEpoch[] {
  const seeded: RateEpoch[] = [];
  const seen = new Set<string>();
  for (const w of Object.values(state.epochs).flat()) seen.add(w.key);
  for (const w of PUBLISHED_WINDOWS) {
    if (w.normalRate === null) continue;
    const key = rateKey(w.tool, w.plan, w.window);
    if (seen.has(key)) continue;
    seeded.push(seedPriorRate(state, {
      tool: w.tool,
      plan: w.plan,
      window: w.window,
      kind: w.kind,
      normalRate: w.normalRate,
      source: w.source,
      at,
    }));
  }
  return seeded;
}

/** Convenience: effective rate used for conservative reservations. */
export function reservationRate(estimate: RateEstimate): number | null {
  return estimate.reservationRate ?? estimate.effectiveLow ?? estimate.effectiveRate;
}

export function describeEstimate(e: RateEstimate): string {
  if (e.effectiveRate === null) return `${e.key}: no rate (${e.confidence})`;
  const band = e.effectiveLow !== null && e.effectiveHigh !== null
    ? ` [${e.effectiveLow.toFixed(3)}..${e.effectiveHigh.toFixed(3)}]`
    : "";
  const promo = e.promoMultiplier === 1 ? "" : ` (normal $${e.normalRate?.toFixed(3)} × ${e.promoMultiplier}x promo)`;
  return `${e.key}: $${e.effectiveRate.toFixed(3)}/point${band}${promo} — ${e.confidence}, ${e.points.toFixed(1)} recent pts, ${e.observations} obs${e.stale ? ", stale" : ""}${e.changing ? ", changing" : ""}`;
}

export type { Promo };
