// Meter reconciliation: turn raw meter ticks and spend events into clean recent-rate observations.
import type {
  ChunkState,
  EngineState,
  LimitKind,
  MeterSample,
  PendingSpend,
  Promo,
  RateEpoch,
  RateObservation,
  Signal,
  SignalKind,
  SignalSeverity,
  SpendEvent,
  Tool,
  WindowTracker,
} from "./types.ts";
import { TOOL_COMPANY, KIND_LABEL, WINDOW_LENGTH_MS, rateKey } from "./plans.ts";
import {
  activeMultiplier,
  hasPromoBoundaryNear,
  promoBoundaries,
  slicesNominalUsd,
  slicesNormalizedUsd,
} from "./promos.ts";
import {
  currentEpoch,
  epochReferenceRate,
  recentRate,
  recentRepricedObservations,
  repriceObservation,
} from "./rates.ts";
import { LIMIT_KINDS } from "./types.ts";
import { own, setOwn, touch } from "./state.ts";
import { priorsPlanMatch } from "./priors.ts";

export interface SpendTotals {
  nominalUsd: number;
  normalizedUsd: number;
  events: number;
}

const EMPTY_PENDING = (): PendingSpend => ({ nominalUsd: 0, normalizedUsd: 0, events: 0, firstAt: null, lastAt: null, slices: [] });

export function emptyPending(): PendingSpend {
  return EMPTY_PENDING();
}

/** Promo-normalised dollars for one spend event: divide by the multiplier active at the event's instant. */
export function normalizedSpend(event: Pick<SpendEvent, "usd" | "tool" | "at">, promos: readonly Promo[]): number {
  if (!Number.isFinite(event.usd) || event.usd <= 0) return 0;
  return event.usd / activeMultiplier(promos, TOOL_COMPANY[event.tool], event.at);
}

export function summarizeEvents(events: readonly SpendEvent[], promos: readonly Promo[]): SpendTotals {
  let nominalUsd = 0;
  let normalizedUsd = 0;
  for (const e of events) {
    if (!Number.isFinite(e.usd) || e.usd <= 0) continue;
    nominalUsd += e.usd;
    normalizedUsd += normalizedSpend(e, promos);
  }
  return { nominalUsd, normalizedUsd, events: events.length };
}

export type MeterDeltaKind = "first" | "ignored" | "rise" | "unchanged" | "reset" | "adjustment";

export interface MeterDelta {
  kind: MeterDeltaKind;
  deltaPoints: number;
  reset: boolean;
  reason?: string;
}

/**
 * Classify a new reading against the previous one for the same limit.
 * A later reset time counts as a reset only when the old reset has passed or usage dropped;
 * that prevents a rolling reset-time wobble from zeroing usage. A drop without a reset is an
 * unexplained provider adjustment, never negative spend.
 */
export function classifyMeterDelta(
  prev: MeterSample,
  next: MeterSample,
  wobbleMs: number,
  jitterPoints = 0.25,
): MeterDelta {
  if (next.at <= prev.at) return { kind: "ignored", deltaPoints: 0, reset: false, reason: "out-of-order sample" };

  const rawDelta = next.usedPercent - prev.usedPercent;
  // Tiny drops are meter jitter, not an adjustment or reset.
  if (rawDelta < 0 && Math.abs(rawDelta) <= jitterPoints) {
    return { kind: "unchanged", deltaPoints: 0, reset: false };
  }

  const prevReset = prev.resetsAt;
  const nextReset = next.resetsAt;
  const resetAdvanced = prevReset !== null && nextReset !== null && nextReset > prevReset + wobbleMs;
  const resetAppeared = prevReset === null && nextReset !== null;
  const resetTimeChanged = prevReset !== null && nextReset !== null && Math.abs(nextReset - prevReset) > wobbleMs;
  const resetUnknown = prevReset === null && nextReset === null;
  const oldResetPassed = prevReset !== null && prevReset <= next.at;
  const dropped = rawDelta < 0;

  // With reset metadata absent (or a reset time that moved), a material drop is the only signal
  // of a new window. A gap longer than the whole window also guarantees a reset even if usage
  // happened to be higher when we next looked.
  const elapsedLongerThanWindow = resetUnknown && next.at - prev.at > WINDOW_LENGTH_MS[prev.kind];
  const resetEvidence =
    resetAdvanced || resetAppeared || (resetTimeChanged && dropped) || (resetUnknown && dropped);
  if (resetEvidence && (oldResetPassed || dropped)) {
    return { kind: "reset", deltaPoints: Math.max(0, next.usedPercent), reset: true };
  }
  if (dropped && oldResetPassed) {
    return { kind: "reset", deltaPoints: Math.max(0, next.usedPercent), reset: true };
  }
  if (elapsedLongerThanWindow) {
    return { kind: "reset", deltaPoints: Math.max(0, next.usedPercent), reset: true };
  }
  if (dropped) {
    return { kind: "adjustment", deltaPoints: 0, reset: false, reason: "usage dropped without a reset" };
  }
  if (rawDelta > 1e-9) return { kind: "rise", deltaPoints: rawDelta, reset: false };
  return { kind: "unchanged", deltaPoints: 0, reset: false };
}

export interface MeterResult {
  key: string;
  kind: MeterDeltaKind;
  deltaPoints: number;
  signals: Signal[];
  observation?: RateObservation;
  epochChanged?: boolean;
  reason?: string;
}

export interface PushSignalInput {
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
}

export function pushSignal(state: EngineState, input: PushSignalInput): Signal {
  const signal: Signal = { id: `sig-${++state.seq}`, ...input };
  state.signals.push(signal);
  const limit = Math.max(1, state.config.maxStoredSignals);
  if (state.signals.length > limit) state.signals = state.signals.slice(-limit);
  touch(state);
  return signal;
}

function trackerFor(state: EngineState, sample: MeterSample): WindowTracker {
  const key = rateKey(sample.tool, sample.plan, sample.window);
  let tracker = own(state.trackers, key);
  if (!tracker) {
    tracker = {
      key,
      tool: sample.tool,
      plan: sample.plan,
      window: sample.window,
      kind: sample.kind,
      prev: null,
      chunk: null,
      pending: emptyPending(),
      storedSamples: 0,
    };
    setOwn(state.trackers, key, tracker);
  }
  return tracker;
}

/**
 * Record one spend event in the pending bucket of every existing window tracker for its plan.
 * Reconciliation then consumes that bucket, so it never depends on the bounded history ring.
 * Each tracker gets the full nominal amount: one Claude turn consumes both its 5-hour and weekly limits.
 */
export function rememberSpendInTrackers(state: EngineState, event: SpendEvent): void {
  if (!Number.isFinite(event.usd) || event.usd <= 0) return;
  const normalizedUsd = normalizedSpend(event, state.promos);
  for (const tracker of Object.values(state.trackers)) {
    if (tracker.tool !== event.tool || tracker.plan !== event.plan) continue;
    addToPending(tracker.pending, { nominalUsd: event.usd, normalizedUsd, events: 1 }, event.at, {
      at: event.at,
      usd: event.usd,
    });
  }
}

function addToPending(pending: PendingSpend, totals: SpendTotals, at: number, slice?: { at: number; usd: number }): void {
  if (totals.events === 0) return;
  pending.nominalUsd += totals.nominalUsd;
  pending.normalizedUsd += totals.normalizedUsd;
  pending.events += totals.events;
  if (pending.firstAt === null) pending.firstAt = at;
  pending.lastAt = at;
  if (slice) {
    pending.slices ??= [];
    pending.slices.push(slice);
  }
}

/** Recompute pending totals from its raw slices using the current promo registry. */
export function repricePending(pending: PendingSpend, promos: readonly Promo[], company: string): void {
  if (!pending.slices?.length) return;
  pending.nominalUsd = slicesNominalUsd(pending.slices);
  pending.normalizedUsd = slicesNormalizedUsd(pending.slices, promos, company);
}

/** Recompute a chunk's nominal/normalised dollars from raw slices using the current promos. */
export function repriceChunk(chunk: ChunkState, promos: readonly Promo[], company: string): void {
  if (!chunk.slices?.length) return;
  chunk.nominalUsd = slicesNominalUsd(chunk.slices);
  chunk.normalizedUsd = slicesNormalizedUsd(chunk.slices, promos, company);
}

function newChunk(fromAt: number, startSampleAt: number): ChunkState {
  return {
    fromAt,
    startSampleAt,
    toAt: startSampleAt,
    points: 0,
    nominalUsd: 0,
    normalizedUsd: 0,
    events: 0,
    contaminated: false,
    anomalySignaled: false,
    mismatchSignaled: false,
    slices: [],
  };
}

function observationFromChunk(state: EngineState, key: string, tracker: WindowTracker, clean: boolean): RateObservation {
  const chunk = tracker.chunk!;
  const points = chunk.points;
  const rate = points > 0 ? chunk.normalizedUsd / points : 0;
  return {
    id: `obs-${++state.seq}`,
    key,
    from: chunk.fromAt,
    to: chunk.toAt,
    at: chunk.toAt,
    points,
    nominalUsd: chunk.nominalUsd,
    normalizedUsd: chunk.normalizedUsd,
    rate,
    events: chunk.events,
    clean,
    slices: chunk.slices.map((s) => ({ ...s })),
  };
}

function agreement(observations: readonly RateObservation[], tolerance: number): { median: number; agrees: boolean } {
  const sorted = [...observations].sort((a, b) => a.rate - b.rate);
  const median = sorted.length % 2
    ? sorted[(sorted.length - 1) / 2]!.rate
    : (sorted[sorted.length / 2 - 1]!.rate + sorted[sorted.length / 2]!.rate) / 2;
  const min = sorted[0]!.rate;
  const max = sorted[sorted.length - 1]!.rate;
  return { median, agrees: median > 0 && (max - min) / median <= tolerance };
}

function weightedByPoints(observations: readonly RateObservation[]): number | null {
  // Merge duplicate points with a simple weighted median.
  const total = observations.reduce((sum, o) => sum + o.points, 0);
  if (total <= 0) return null;
  const sorted = [...observations].sort((a, b) => a.rate - b.rate);
  let seen = 0;
  for (const o of sorted) {
    seen += o.points;
    if (seen >= total / 2) return o.rate;
  }
  return sorted[sorted.length - 1]!.rate;
}

export interface LearnResult {
  added: boolean;
  pending: boolean;
  epochChanged: boolean;
  signal?: Signal;
}

/**
 * Add one clean observation to the active rate epoch, or open/switch epochs.
 *
 * - No epoch: opens a measured epoch.
 * - Agrees with the active rate: joins recent observations; recomputes the recent weighted median.
 * - Disagrees: waits in `pending` until `changeConfirmations` agreeing observations exist, then
 *   closes the old epoch and opens a new one from the first pending observation.
 * - A prior epoch becomes "measured" once confident local movement agrees with it.
 */
export function learnObservation(
  state: EngineState,
  key: string,
  kind: LimitKind,
  meta: { tool: Tool; plan: string; window: string },
  obs: RateObservation,
  now = obs.at,
): LearnResult {
  if (
    !obs.clean ||
    obs.points <= 0 ||
    !Number.isFinite(obs.rate) ||
    obs.rate <= 0 ||
    !Number.isFinite(obs.normalizedUsd) ||
    !Number.isFinite(obs.nominalUsd)
  ) {
    return { added: false, pending: false, epochChanged: false };
  }
  checkPriorsConsistency(state, key, kind, meta, obs);
  const policy = state.config.policies[kind];
  const existingList = own(state.epochs, key);
  const list = existingList ?? (state.epochs[key] = []);
  const active = currentEpoch(state, key);

  if (!active) {
    const epoch: RateEpoch = {
      id: `epoch-${++state.seq}`,
      key,
      tool: meta.tool,
      plan: meta.plan,
      window: meta.window,
      kind,
      normalRate: obs.rate,
      source: "measured",
      openedAt: obs.from,
      observations: [obs],
      pending: [],
      version: 1,
    };
    list.push(epoch);
    const signal = pushSignal(state, {
      kind: "epoch-opened",
      severity: "info",
      at: obs.at,
      tool: epoch.tool,
      plan: epoch.plan,
      window: epoch.window,
      key,
      title: `${KIND_LABEL[kind]} rate measured`,
      detail: `First clean stretch: $${obs.rate.toFixed(4)} per point from ${obs.points.toFixed(1)} points and $${obs.nominalUsd.toFixed(2)} nominal spend.`,
      evidence: { observationId: obs.id, rate: obs.rate, points: obs.points },
    });
    return { added: true, pending: false, epochChanged: true, signal };
  }

  // Pending votes expire after the limit's recency horizon; a disagreement weeks later starts a
  // fresh pending vote instead of combining with stale evidence.
  const pendingHorizon = policy.recentHours * 3_600_000;
  active.pending = active.pending
    .map((p) => repriceObservation(p, state.promos, active.tool))
    .filter((p) => obs.at - p.at <= pendingHorizon);

  // Compare against the repriced recent reference so editing a promo does not look like a rate change.
  const reference = epochReferenceRate(state, active, obs.at);
  if (active.source === "measured") active.normalRate = reference;
  const relative = Math.abs(obs.rate - reference) / reference;
  if (relative > state.config.changeTolerance) {
    active.pending.push(obs);
    if (active.pending.length >= state.config.changeConfirmations) {
      const check = agreement(active.pending.slice(-state.config.changeConfirmations), state.config.changeTolerance);
      if (check.agrees) {
        const pending = active.pending.slice(-state.config.changeConfirmations);
        const first = pending[0]!;
        active.closedAt = first.from;
        active.pending = [];
        const next: RateEpoch = {
          id: `epoch-${++state.seq}`,
          key,
          tool: active.tool,
          plan: active.plan,
          window: active.window,
          kind: active.kind,
          normalRate: weightedByPoints(pending) ?? check.median,
          source: "measured",
          openedAt: first.from,
          observations: [...pending],
          pending: [],
          version: active.version + 1,
        };
        list.push(next);
        trimEpoch(active, state.config.maxObservationsPerEpoch);
        const signal = pushSignal(state, {
          kind: "rate-change-confirmed",
          severity: "warning",
          at: obs.at,
          tool: active.tool,
          plan: active.plan,
          window: active.window,
          key,
          title: `${KIND_LABEL[kind]} rate changed`,
          detail: `Recent clean stretches agree on $${next.normalRate.toFixed(4)} per normal-rate point, down/up from $${active.normalRate.toFixed(4)}. New epoch opened; old observations are no longer mixed in.`,
          evidence: {
            oldRate: active.normalRate,
            newRate: next.normalRate,
            observations: pending.map((o) => ({ id: o.id, rate: o.rate, points: o.points, from: o.from, to: o.to })),
          },
        });
        return { added: true, pending: false, epochChanged: true, signal };
      }
    }
    return { added: false, pending: true, epochChanged: false };
  }

  // Agrees with the active epoch.
  active.pending = [];
  active.observations.push(obs);
  trimEpoch(active, state.config.maxObservationsPerEpoch);

  if (active.source !== "measured") {
    const priorRate = active.normalRate;
    const recent = recentRepricedObservations(state, active, now, policy);
    const totalPoints = recent.reduce((sum, o) => sum + o.points, 0);
    if (totalPoints >= policy.confidentPoints) {
      const measured = recentRate(recent, now, policy);
      if (measured) {
        active.normalRate = measured.rate;
        active.source = "measured";
        const signal = pushSignal(state, {
          kind: "prior-confirmed",
          severity: "info",
          at: obs.at,
          tool: active.tool,
          plan: active.plan,
          window: active.window,
          key,
          title: `${KIND_LABEL[kind]} prior confirmed locally`,
          detail: `Local clean movement agrees with the prior; rate is now $${measured.rate.toFixed(4)} per point and treated as measured.`,
          evidence: { priorRate, measuredRate: measured.rate, points: totalPoints },
        });
        return { added: true, pending: false, epochChanged: false, signal };
      }
    }
    return { added: true, pending: false, epochChanged: false };
  }

  const recent = recentRepricedObservations(state, active, now, policy);
  const measured = recentRate(recent, now, policy);
  if (measured && measured.points >= policy.provisionalPoints) {
    active.normalRate = measured.rate;
  }
  return { added: true, pending: false, epochChanged: false };
}

function trimEpoch(epoch: RateEpoch, max: number): void {
  if (epoch.observations.length > max) epoch.observations = epoch.observations.slice(-max);
  if (epoch.pending.length > max) epoch.pending = epoch.pending.slice(-max);
}

/**
 * Priors stays primary. A clean local observation that disagrees with Priors by more than
 * `inconsistencyTolerance` writes a `prior-mismatch` smoke signal with both numbers for an agent
 * to investigate; it never rewrites the primary rate.
 */
function checkPriorsConsistency(
  state: EngineState,
  key: string,
  kind: LimitKind,
  meta: { tool: Tool; plan: string; window: string },
  obs: RateObservation,
): void {
  const match = priorsPlanMatch(state.priors, meta.tool, meta.plan, meta.window, state.config.claudeSessionShareOfWeekly);
  if (!match || !(match.normalRate > 0)) return;
  const relative = (obs.rate - match.normalRate) / match.normalRate;
  if (Math.abs(relative) <= state.config.inconsistencyTolerance) return;
  if (state.signals.some((s) => s.kind === "prior-mismatch" && s.evidence?.observationId === obs.id)) return;
  pushSignal(state, {
    kind: "prior-mismatch",
    severity: "warning",
    at: obs.at,
    tool: meta.tool,
    plan: meta.plan,
    window: meta.window,
    key,
    title: `Local spend disagrees with Priors on ${KIND_LABEL[kind]}`,
    detail: `Priors (${match.priorsDate}, v ${match.priorsVersion}) expects $${match.normalRate.toFixed(4)} normal per point for ${match.company.name} ${match.plan.name}. A clean ${obs.points.toFixed(1)}-point local stretch measured $${obs.rate.toFixed(4)} per point (${(relative * 100).toFixed(1)}% apart). Priors remains primary: investigate whether Priors is stale, a promotion changed, something outside the tracked apps is spending, or the meter is wrong.`,
    evidence: {
      observationId: obs.id,
      expectedNormalRate: match.normalRate,
      observedNormalRate: obs.rate,
      relativeDifference: relative,
      points: obs.points,
      normalizedUsd: obs.normalizedUsd,
      nominalUsd: obs.nominalUsd,
      from: obs.from,
      to: obs.to,
      priorsDate: match.priorsDate,
      priorsVersion: match.priorsVersion,
      feeUsd: match.plan.feeUsd,
      valuePerDollar: match.plan.valuePerDollar,
      share: match.share,
      promoAtSnapshot: match.promoAtSnapshot,
      activePromos: state.promos.map((p) => ({ id: p.id, company: p.company, times: p.times, from: p.from, to: p.to })),
    },
  });
}

function finalizeChunk(
  state: EngineState,
  tracker: WindowTracker,
  minimumPoints: number,
): { observation?: RateObservation; learn?: LearnResult; signals: Signal[] } {
  const chunk = tracker.chunk;
  const signals: Signal[] = [];
  if (!chunk) return { signals };
  const clean = !chunk.contaminated && chunk.normalizedUsd > 0 && chunk.points > 0;
  const enough = chunk.points >= minimumPoints;
  let observation: RateObservation | undefined;
  let learn: LearnResult | undefined;
  if (clean && enough) {
    observation = observationFromChunk(state, tracker.key, tracker, true);
    learn = learnObservation(
      state,
      tracker.key,
      tracker.kind,
      { tool: tracker.tool, plan: tracker.plan, window: tracker.window },
      observation,
      chunk.toAt,
    );
    if (learn.signal) signals.push(learn.signal);
  }
  return { observation, learn, signals };
}

/**
 * Ingest one meter sample. This is the streaming reconciliation entry point.
 * Spend events are linked by matching tool + plan and by timestamp in (prev.at, sample.at].
 */
export function processMeterSample(state: EngineState, sample: MeterSample, clockNow?: number): MeterResult {
  // Validate completely before touching state, so a bad event can never poison a tracker.
  if (!sample || typeof sample !== "object") throw new Error("Meter sample must be an object.");
  if (!["claude", "google", "opencode"].includes(sample.tool)) throw new Error(`Unknown tool: ${String(sample.tool)}`);
  if (typeof sample.plan !== "string" || !sample.plan.trim()) throw new Error("Meter sample needs a plan.");
  if (typeof sample.window !== "string" || !sample.window.trim()) throw new Error("Meter sample needs a window.");
  if (!LIMIT_KINDS.includes(sample.kind)) throw new Error(`Unknown limit kind: ${String(sample.kind)}`);
  if (!Number.isFinite(sample.at)) throw new Error("Meter sample needs a finite at timestamp.");
  if (!Number.isFinite(sample.usedPercent) || sample.usedPercent < 0 || sample.usedPercent > 100) {
    throw new Error("Meter sample usedPercent must be between 0 and 100.");
  }
  if (sample.resetsAt !== null && !Number.isFinite(sample.resetsAt)) {
    throw new Error("Meter sample resetsAt must be a finite timestamp or null.");
  }
  const key = rateKey(sample.tool, sample.plan, sample.window);
  // A host-supplied clock guards against a writer with a skewed clock freezing the tracker.
  if (clockNow !== undefined && !Number.isFinite(clockNow)) throw new Error("clockNow must be finite when supplied.");
  if (clockNow !== undefined && sample.at > clockNow + state.config.maxFutureSkewMs) {
    return { key, kind: "ignored", deltaPoints: 0, signals: [], reason: "future-dated sample rejected" };
  }

  const existing = own(state.trackers, key);
  if (existing && existing.kind !== sample.kind) {
    throw new Error(`Window ${key} was ${existing.kind}, got ${sample.kind}.`);
  }
  // Reject out-of-order readings before storing anything, including the sample history.
  if (existing?.prev && sample.at <= existing.prev.at) {
    return { key, kind: "ignored", deltaPoints: 0, signals: [] };
  }

  const tracker = existing ?? trackerFor(state, sample);
  const signals: Signal[] = [];
  touch(state);

  // Store a bounded history for evidence and stale checks.
  state.samples.push(sample);
  tracker.storedSamples = (tracker.storedSamples ?? 0) + 1;
  if (tracker.storedSamples > state.config.maxStoredSamplesPerKey) {
    const oldestIndex = state.samples.findIndex((s) => s.tool === sample.tool && s.plan === sample.plan && s.window === sample.window);
    if (oldestIndex >= 0) state.samples.splice(oldestIndex, 1);
    tracker.storedSamples = state.config.maxStoredSamplesPerKey;
  }

  const prev = tracker.prev;
  if (!prev) {
    tracker.prev = sample;
    return { key, kind: "first", deltaPoints: 0, signals };
  }

  const delta = classifyMeterDelta(prev, sample, state.config.resetsAtWobbleMs, state.config.meterJitterPoints);
  if (delta.kind === "ignored") {
    return { key, kind: "ignored", deltaPoints: 0, signals, ...(delta.reason ? { reason: delta.reason } : {}) };
  }

  const company = TOOL_COMPANY[sample.tool];
  const policy = state.config.policies[sample.kind];
  // Spend was accumulated into tracker.pending when recordSpend was called. Re-price now so a
  // promo added/edited since the spend was logged applies to this tick.
  repricePending(tracker.pending, state.promos, company);
  const totals: SpendTotals = {
    nominalUsd: tracker.pending.nominalUsd,
    normalizedUsd: tracker.pending.normalizedUsd,
    events: tracker.pending.events,
  };

  if (delta.kind === "reset") {
    // Only a chunk with a full confident movement becomes an observation; a short 3-point window
    // must not turn into a full, possibly epoch-switching vote.
    const finished = finalizeChunk(state, tracker, policy.confidentPoints);
    signals.push(...finished.signals);
    tracker.chunk = null;
    tracker.pending = emptyPending();
    tracker.prev = sample;
    tracker.lastResetAt = sample.at;
    // If the old window's reset time is known, attribute spend logged after it to the opening
    // usage the new reading already shows, so the first points of a new window are not orphaned.
    const since = prev.resetsAt !== null && prev.resetsAt <= sample.at ? prev.resetsAt : null;
    if (sample.usedPercent > 0 && since !== null) {
      const openingEvents = state.spend.filter(
        (e) => e.tool === sample.tool && e.plan === sample.plan && e.at > since && e.at <= sample.at,
      );
      const openingTotals = summarizeEvents(openingEvents, state.promos);
      if (openingTotals.events > 0 && openingTotals.normalizedUsd > 0) {
        const opening = newChunk(since, sample.at);
        opening.toAt = sample.at;
        opening.points = sample.usedPercent;
        opening.nominalUsd = openingTotals.nominalUsd;
        opening.normalizedUsd = openingTotals.normalizedUsd;
        opening.events = openingTotals.events;
        opening.slices = openingEvents.map((e) => ({ at: e.at, usd: e.usd }));
        tracker.chunk = opening;
      }
    }
    return {
      key,
      kind: "reset",
      deltaPoints: delta.deltaPoints,
      signals,
      ...(finished.observation ? { observation: finished.observation } : {}),
      ...(finished.learn ? { epochChanged: finished.learn.epochChanged } : {}),
    };
  }

  if (delta.kind === "adjustment") {
    signals.push(pushSignal(state, {
      kind: "unexpected-drop",
      severity: "warning",
      at: sample.at,
      tool: sample.tool,
      plan: sample.plan,
      window: sample.window,
      key,
      title: `${KIND_LABEL[sample.kind]} meter dropped without a reset`,
      detail: `Usage fell from ${prev.usedPercent}% to ${sample.usedPercent}% while resetsAt did not advance. Treating it as a provider adjustment, not negative spend; the active stretch is discarded.`,
      evidence: { prevUsedPercent: prev.usedPercent, usedPercent: sample.usedPercent, prevResetsAt: prev.resetsAt, resetsAt: sample.resetsAt, at: sample.at },
    }));
    tracker.chunk = null;
    tracker.pending = emptyPending();
    tracker.prev = sample;
    return { key, kind: "adjustment", deltaPoints: 0, signals };
  }

  if (delta.kind === "unchanged" || delta.deltaPoints === 0) {
    // Spend can be logged before the meter visibly ticks; pending is already accumulating it.
    tracker.prev = sample;
    return { key, kind: "unchanged", deltaPoints: 0, signals };
  }

  // A positive tick consumes everything logged since the last visible movement.
  const pendingFirstAt = tracker.pending.firstAt;
  const consumedSlices = tracker.pending.slices ?? [];
  const tick: SpendTotals = totals;
  tracker.pending = emptyPending();

  if (!tracker.chunk) tracker.chunk = newChunk(pendingFirstAt ?? prev.at, prev.at);
  const chunk = tracker.chunk;
  chunk.toAt = sample.at;
  chunk.points += delta.deltaPoints;
  chunk.nominalUsd += tick.nominalUsd;
  chunk.normalizedUsd += tick.normalizedUsd;
  chunk.events += tick.events;
  chunk.slices ??= [];
  chunk.slices.push(...consumedSlices);
  // Re-price the whole chunk so promo edits made while the chunk was open apply consistently.
  repriceChunk(chunk, state.promos, company);

  const active = currentEpoch(state, key);
  const epochRate = active ? epochReferenceRate(state, active, sample.at) : null;
  const tolerance = Math.max(
    state.config.cleanGapTolerancePoints,
    state.config.cleanGapToleranceRatio * chunk.points,
  );

  // Only chunks with no matching spend at all (or non-finite arithmetic) are unusable for
  // learning. A chunk with spend on both sides of a disagreement is a candidate rate observation:
  // a real provider rate change (in either direction), a lag, or persistent unattributed usage
  // must all be able to confirm a new epoch — never be discarded forever.
  if (!Number.isFinite(chunk.points) || !Number.isFinite(chunk.nominalUsd) || !Number.isFinite(chunk.normalizedUsd) || chunk.normalizedUsd <= 0) {
    chunk.contaminated = true;
  }

  if (chunk.contaminated) {
    if (chunk.points >= policy.provisionalPoints && !chunk.anomalySignaled) {
      chunk.anomalySignaled = true;
      const expected = epochRate !== null ? 0 : null;
      signals.push(pushSignal(state, {
        kind: "unattributed-usage",
        severity: "warning",
        at: sample.at,
        tool: sample.tool,
        plan: sample.plan,
        window: sample.window,
        key,
        title: `Usage with no tracked spend on ${KIND_LABEL[sample.kind]}`,
        detail: `The meter rose ${chunk.points.toFixed(2)} points with no matching spend on this plan. This stretch will not be used to learn a rate.`,
        evidence: {
          at: sample.at,
          deltaPoints: delta.deltaPoints,
          chunkPoints: chunk.points,
          expectedPoints: expected,
          chunkNormalizedUsd: chunk.normalizedUsd,
          from: chunk.fromAt,
          to: chunk.toAt,
          window: sample.window,
        },
      }));
    }
  } else if (active?.source === "measured" && epochRate !== null && chunk.points >= policy.provisionalPoints) {
    // Compare the whole recent chunk, not a single lumpy tick: clean spend often arrives in
    // bursts that only balance out over two or three points. A chunk is only flagged when its
    // cumulative gap is large enough to matter.
    const expected = chunk.normalizedUsd / epochRate;
    const gap = chunk.points - expected;
    const positiveGapSignificant = gap >= state.config.unattributedMinPoints
      && (gap > tolerance || gap / chunk.points >= state.config.unattributedMinRatio);
    if (positiveGapSignificant && !chunk.anomalySignaled) {
      chunk.anomalySignaled = true;
      signals.push(pushSignal(state, {
        kind: "unattributed-usage",
        severity: "warning",
        at: sample.at,
        tool: sample.tool,
        plan: sample.plan,
        window: sample.window,
        key,
        title: `Unattributed ${KIND_LABEL[sample.kind]} usage`,
        detail: `A recent ${chunk.points.toFixed(2)}-point stretch tracked $${chunk.nominalUsd.toFixed(2)} of spend, which explains ${expected.toFixed(2)} points at $${epochRate.toFixed(4)} normal/point. About ${Math.max(0, gap).toFixed(2)} points are unexplained; this can be other devices/apps, a provider rate cut, or a lag.`,
        evidence: {
          at: sample.at,
          deltaPoints: delta.deltaPoints,
          chunkPoints: chunk.points,
          expectedPoints: expected,
          gapPoints: gap,
          chunkNominalUsd: chunk.nominalUsd,
          chunkNormalizedUsd: chunk.normalizedUsd,
          epochRate,
          from: chunk.fromAt,
          to: chunk.toAt,
          window: sample.window,
        },
      }));
    }
  }

  // A provisional mismatch signal as soon as a clean chunk has enough movement to speak.
  if (active && !chunk.contaminated && !chunk.mismatchSignaled && chunk.points >= policy.provisionalPoints) {
    const candidateRate = chunk.normalizedUsd / chunk.points;
    const relative = Math.abs(candidateRate - active.normalRate) / active.normalRate;
    if (relative > state.config.changeTolerance) {
      chunk.mismatchSignaled = true;
      const nearBoundary = hasPromoBoundaryNear(
        state.promos,
        company,
        chunk.fromAt,
        chunk.toAt,
        state.config.promoBoundaryGraceMs,
      );
      signals.push(pushSignal(state, {
        kind: nearBoundary ? "promo-boundary-mismatch" : "rate-mismatch",
        severity: "warning",
        at: sample.at,
        tool: sample.tool,
        plan: sample.plan,
        window: sample.window,
        key,
        title: nearBoundary ? `Rate changed near a promo boundary (${KIND_LABEL[sample.kind]})` : `Recent rate looks off (${KIND_LABEL[sample.kind]})`,
        detail: `A clean recent stretch implies $${candidateRate.toFixed(4)} per normal-rate point versus the established $${active.normalRate.toFixed(4)} (${(relative * 100).toFixed(1)}% apart). ${nearBoundary ? "A known promo boundary is close; check whether the offer actually started or ended when expected." : "If this repeats on a second clean stretch, a new rate epoch opens."}`,
        evidence: {
          candidateRate,
          epochRate: active.normalRate,
          relativeDifference: (candidateRate - active.normalRate) / active.normalRate,
          points: chunk.points,
          normalizedUsd: chunk.normalizedUsd,
          nominalUsd: chunk.nominalUsd,
          from: chunk.fromAt,
          to: chunk.toAt,
          activePromos: state.promos.filter((p) => TOOL_COMPANY[sample.tool] === p.company),
          promos: state.promos.map((p) => ({ id: p.id, company: p.company, times: p.times, from: p.from, to: p.to })),
          promoBoundaries: promoBoundaries(state.promos, company),
        },
      }));
    }
  }

  let observation: RateObservation | undefined;
  let epochChanged: boolean | undefined;

  if (chunk.points >= policy.confidentPoints) {
    const finished = finalizeChunk(state, tracker, policy.confidentPoints);
    signals.push(...finished.signals);
    observation = finished.observation;
    epochChanged = finished.learn?.epochChanged;
    tracker.chunk = null;
  }

  tracker.prev = sample;
  return {
    key,
    kind: "rise",
    deltaPoints: delta.deltaPoints,
    signals,
    ...(observation ? { observation } : {}),
    ...(epochChanged !== undefined ? { epochChanged } : {}),
  };
}

export interface PlanWindowSample {
  window: string;
  kind: LimitKind;
  sample: MeterSample;
}

/** Latest meter reading per window for one plan. With `now`, future-skewed samples are ignored. */
export function latestSamplesForPlan(state: EngineState, tool: Tool, plan: string, now?: number): PlanWindowSample[] {
  const latest = new Map<string, MeterSample>();
  const skew = state.config.maxFutureSkewMs;
  for (const sample of state.samples) {
    if (sample.tool !== tool || sample.plan !== plan) continue;
    if (now !== undefined && sample.at > now + skew) continue;
    const current = latest.get(sample.window);
    if (!current || sample.at > current.at) latest.set(sample.window, sample);
  }
  return [...latest.values()]
    .map((sample) => ({ window: sample.window, kind: sample.kind, sample }))
    .sort((a, b) => a.window.localeCompare(b.window));
}

export function latestSampleForWindow(
  state: EngineState,
  tool: Tool,
  plan: string,
  window: string,
  now?: number,
): MeterSample | null {
  return latestSamplesForPlan(state, tool, plan, now).find((w) => w.window === window)?.sample ?? null;
}

/** True when the reading is too old for decisions, or is itself dated in the future beyond skew. */
export function isMeterStale(state: EngineState, sample: MeterSample, now: number): boolean {
  return now - sample.at > state.config.staleMeterMs || sample.at > now + state.config.maxFutureSkewMs;
}

/**
 * Percent used according to the latest reading. Wall-clock time passing a resetsAt does NOT
 * zero usage: only a post-reset meter reading proves the window refilled. Until that arrives the
 * last known usage stays in force (and the sample soon fails the staleness check).
 */
export function usedNow(sample: MeterSample, _now?: number): number {
  return Math.max(0, sample.usedPercent);
}

export interface StaleOptions {
  now: number;
}

/** Build (without mutating) stale-meter signals for every plan window whose latest reading is too old. */
export function staleMeterSignals(state: EngineState, now: number): Signal[] {
  const out: Signal[] = [];
  const seen = new Set<string>();
  for (const sample of state.samples) {
    const key = rateKey(sample.tool, sample.plan, sample.window);
    if (seen.has(key)) continue;
    seen.add(key);
    const latest = latestSampleForWindow(state, sample.tool, sample.plan, sample.window);
    if (!latest) continue;
    const age = now - latest.at;
    if (age <= state.config.staleMeterMs) continue;
    const activeLease = Object.values(state.leases).some(
      (l) => l.status === "active" && l.tool === latest.tool && l.plan === latest.plan && l.expiresAt > now,
    );
    out.push({
      id: `stale-${key}-${latest.at}`,
      kind: "stale-meter",
      severity: activeLease ? "critical" : "warning",
      at: now,
      tool: latest.tool,
      plan: latest.plan,
      window: latest.window,
      key,
      title: `Stale ${KIND_LABEL[latest.kind]} meter for ${latest.plan}`,
      detail: `The latest ${latest.window} reading is ${Math.round(age / 60_000)} minutes old (limit ${Math.round(state.config.staleMeterMs / 60_000)} min).${activeLease ? " Active work cannot be admitted or judged until it refreshes." : " New work cannot use this plan until it refreshes."}`,
      evidence: { sampleAt: latest.at, ageMs: age, tool: latest.tool, plan: latest.plan, window: latest.window },
    });
  }
  return out;
}

/** Add stale-meter signals to state, deduplicated per latest sample. */
export function detectStaleMeters(state: EngineState, now: number): Signal[] {
  const fresh = staleMeterSignals(state, now);
  const added: Signal[] = [];
  for (const signal of fresh) {
    const sampleAt = signal.evidence?.sampleAt;
    const exists = state.signals.some(
      (s) => s.kind === "stale-meter" && s.key === signal.key && s.evidence?.sampleAt === sampleAt,
    );
    if (exists) continue;
    const stored: Signal = { ...signal, id: `sig-${++state.seq}` };
    state.signals.push(stored);
    added.push(stored);
  }
  // Stale-meter signals are state mutations too: bump the revision so caches and hosts notice.
  if (added.length) touch(state);
  return added;
}
