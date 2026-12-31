// Dollar-cap budgets: live percent views, 5-hour rollover display, plan ceilings,
// admission leases, reservations and the stop/wait/continue decision for a running lease.
import type {
  EngineState,
  Lease,
  LimitKind,
  RateEstimate,
  Tool,
} from "./types.ts";
import { KIND_LABEL, WINDOW_LENGTH_MS, isRollingKind, publishedWindow, rateKey, splitRollover } from "./plans.ts";
import { estimateRate, reservationRate } from "./rates.ts";
import {
  isMeterStale,
  latestSampleForWindow,
  latestSamplesForPlan,
  usedNow,
  type PlanWindowSample,
} from "./reconcile.ts";
import { getLease, hasLease, own, setOwn, touch } from "./state.ts";

export function expireLeases(state: EngineState, now: number): string[] {
  const expired: string[] = [];
  for (const lease of Object.values(state.leases)) {
    if (lease.status === "active" && lease.expiresAt <= now) {
      lease.status = "expired";
      expired.push(lease.id);
    }
  }
  if (expired.length) touch(state);
  return expired;
}

export function releaseLease(state: EngineState, leaseId: string, now = Date.now()): Lease | null {
  const lease = getLease(state, leaseId);
  if (!lease) return null;
  if (lease.status === "active") {
    lease.status = "released";
    touch(state);
  }
  void now;
  return lease;
}

export function renewLease(
  state: EngineState,
  leaseId: string,
  now: number,
  ttlMs = state.config.leaseTtlMs,
): Lease | null {
  const lease = getLease(state, leaseId);
  if (!lease || lease.status !== "active" || lease.expiresAt <= now) return null;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error("A lease ttl must be positive.");
  lease.expiresAt = now + ttlMs;
  touch(state);
  return lease;
}

export function activeLeases(state: EngineState, now: number, tool?: Tool, plan?: string): Lease[] {
  return Object.values(state.leases).filter(
    (l) =>
      l.status === "active" &&
      l.expiresAt > now &&
      (tool === undefined || l.tool === tool) &&
      (plan === undefined || l.plan === plan),
  );
}

export interface WindowBudgetView {
  tool: Tool;
  plan: string;
  window: string;
  kind: LimitKind;
  capUsd: number;
  /** Percent of this limit the dollar cap corresponds to at the current effective rate. */
  percent: number | null;
  points: number | null;
  /** True for the rolling 5-hour limit. */
  mixed: boolean;
  extraWindows: number;
  remainderPercent: number | null;
  effectiveRate: number | null;
  effectiveLow: number | null;
  effectiveHigh: number | null;
  normalRate: number | null;
  promoMultiplier: number;
  confidence: RateEstimate["confidence"];
  stale: boolean;
  changing: boolean;
}

/**
 * What a dollar cap is worth on one limit right now.
 * The dollar cap is canonical; percent views move when the effective rate or promo changes.
 */
export function budgetView(
  state: EngineState,
  tool: Tool,
  plan: string,
  window: string,
  capUsd: number,
  now: number,
): WindowBudgetView {
  if (!Number.isFinite(capUsd) || capUsd < 0) throw new Error("capUsd must be finite and non-negative.");
  const estimate = estimateRate(state, tool, plan, window, now);
  const sample = latestSampleForWindow(state, tool, plan, window, now);
  const kind = sample?.kind ?? publishedWindow(tool, plan, window)?.kind ?? estimate.kind;
  const mixed = isRollingKind(kind);
  const rate = estimate.effectiveRate;
  const points = rate !== null && rate > 0 ? capUsd / rate : null;
  const split = points === null ? null : mixed ? splitRollover(points) : null;
  return {
    tool,
    plan,
    window,
    kind,
    capUsd,
    percent: points,
    points,
    mixed,
    extraWindows: split?.extraWindows ?? 0,
    remainderPercent: split ? split.remainderPercent : points,
    effectiveRate: rate,
    effectiveLow: estimate.effectiveLow,
    effectiveHigh: estimate.effectiveHigh,
    normalRate: estimate.normalRate,
    promoMultiplier: estimate.promoMultiplier,
    confidence: estimate.confidence,
    stale: estimate.stale,
    changing: estimate.changing,
  };
}

export interface CeilingWindow {
  window: string;
  kind: LimitKind;
  usedPercent: number;
  resetsAt: number | null;
  /** Points left above the safety margin before reservations. */
  remainingPoints: number;
  /** Points already promised to active leases and pending spend on this limit. */
  reservedPoints: number;
  /** Points a new dollar cap may still use above the safety margin; null without a rate. */
  availablePoints: number | null;
  /** Display rate (normal × active promo). */
  effectiveRate: number | null;
  /** Conservative rate used to turn the remaining room into a safe dollar ceiling. */
  reserveRate: number | null;
  confidence: RateEstimate["confidence"];
  /** Largest additional dollar cap this limit can safely reserve right now. */
  remainingUsd: number | null;
  rolling: boolean;
  stale: boolean;
}

export interface SessionMixedView {
  capUsd: number;
  totalPercent: number;
  extraWindows: number;
  remainderPercent: number;
  effectiveRate: number | null;
}

export interface PlanCeiling {
  tool: Tool;
  plan: string;
  at: number;
  /** Most this plan may be given as a dollar cap right now, or null when it cannot be known. */
  usd: number | null;
  bindingWindow: string | null;
  bindingKind: LimitKind | null;
  windows: CeilingWindow[];
  unknownWindows: string[];
  /** The tightest non-rolling limit's dollar ceiling expressed on the 5-hour slider. */
  session: SessionMixedView | null;
  reason?: string;
}

/**
 * Ceiling rule — the same math as admission, so the number shown and the number admitted agree:
 * - Every limit above the safety margin has `used + activeReservations + pendingSpend` removed.
 * - The remaining room is converted with the conservative reservation rate (effectiveLow).
 * - Weekly/monthly limits do not roll; the tightest remaining dollar room wins.
 * - The 5-hour session rolls over, so it does not bound the dollar cap while another limit does.
 *   A plan with only a rolling session is capped at the current session's room.
 * - Missing/stale meters or no rate for a non-rolling limit make the ceiling unknown (null).
 * - Extra 5-hour windows for that ceiling are still shown as the mixed-number badge at display rate.
 */
export function planCeiling(state: EngineState, tool: Tool, plan: string, now: number): PlanCeiling {
  const latest = latestSamplesForPlan(state, tool, plan, now);
  const margin = state.config.safetyMarginPoints;
  const windows: CeilingWindow[] = latest.map(({ window, kind, sample }) => {
    const estimate = estimateRate(state, tool, plan, window, now);
    const used = usedNow(sample, now);
    const remainingPoints = Math.max(0, 100 - used - margin);
    const rate = estimate.effectiveRate;
    const reserve = reservationRate(estimate);
    const reserved = reservedPointsForWindow(state, tool, plan, window, now, { estimate });
    const availablePoints = reserve !== null && Number.isFinite(reserved.totalPoints)
      ? Math.max(0, remainingPoints - reserved.totalPoints)
      : null;
    return {
      window,
      kind,
      usedPercent: used,
      resetsAt: sample.resetsAt,
      remainingPoints,
      reservedPoints: reserved.totalPoints,
      availablePoints,
      effectiveRate: rate,
      reserveRate: reserve,
      confidence: estimate.confidence,
      remainingUsd: availablePoints !== null && reserve !== null ? availablePoints * reserve : null,
      rolling: isRollingKind(kind),
      stale: isMeterStale(state, sample, now),
    };
  });

  const staleWindows = windows.filter((w) => w.stale).map((w) => w.window);
  const unknownWindows = windows
    .filter((w) => w.effectiveRate === null || w.reserveRate === null || !Number.isFinite(w.reservedPoints))
    .map((w) => w.window);
  const sessionWindow = windows.find((w) => w.kind === "session") ?? null;

  if (!windows.length) {
    return {
      tool,
      plan,
      at: now,
      usd: null,
      bindingWindow: null,
      bindingKind: null,
      windows,
      unknownWindows,
      session: null,
      reason: "No meter reading for this plan yet.",
    };
  }
  if (staleWindows.length) {
    return {
      tool,
      plan,
      at: now,
      usd: null,
      bindingWindow: null,
      bindingKind: null,
      windows,
      unknownWindows,
      session: null,
      reason: `Meter reading for ${staleWindows.join(", ")} is stale; refresh it before setting a ceiling.`,
    };
  }

  const nonRolling = windows.filter((w) => !w.rolling);
  let usd: number | null;
  let binding: CeilingWindow | null = null;
  let reason: string | undefined;

  if (nonRolling.length) {
    if (nonRolling.some((w) => w.remainingUsd === null)) {
      usd = null;
      reason = `No rate or reserved-room figure for ${nonRolling.filter((w) => w.remainingUsd === null).map((w) => w.window).join(", ")}.`;
    } else {
      binding = nonRolling.reduce((tightest, w) => (w.remainingUsd! < tightest.remainingUsd! ? w : tightest));
      usd = binding.remainingUsd;
    }
  } else {
    // Session-only plan: no rollover beyond what is currently left.
    if (!sessionWindow || sessionWindow.remainingUsd === null) {
      usd = null;
      reason = "No rate for the 5-hour limit.";
    } else {
      binding = sessionWindow;
      usd = sessionWindow.remainingUsd;
    }
  }

  let session: SessionMixedView | null = null;
  if (sessionWindow && usd !== null && sessionWindow.effectiveRate !== null) {
    const points = usd / sessionWindow.effectiveRate;
    const split = splitRollover(points);
    session = {
      capUsd: usd,
      totalPercent: points,
      extraWindows: split.extraWindows,
      remainderPercent: split.remainderPercent,
      effectiveRate: sessionWindow.effectiveRate,
    };
  }

  return {
    tool,
    plan,
    at: now,
    usd,
    bindingWindow: binding?.window ?? null,
    bindingKind: binding?.kind ?? null,
    windows,
    unknownWindows,
    session,
    ...(reason ? { reason } : {}),
  };
}

export interface ReservedBreakdown {
  leasePoints: number;
  pendingPoints: number;
  totalPoints: number;
}

/**
 * Points on one limit already promised to active leases plus spend logged since the latest
 * meter sample (spend the meter has not reflected yet). Uses the conservative low rate.
 */
export function reservedPointsForWindow(
  state: EngineState,
  tool: Tool,
  plan: string,
  window: string,
  now: number,
  options: { excludeLeaseId?: string; estimate?: RateEstimate } = {},
): ReservedBreakdown {
  const estimate = options.estimate ?? estimateRate(state, tool, plan, window, now);
  const rate = reservationRate(estimate);
  if (rate === null || !(rate > 0)) {
    return { leasePoints: Infinity, pendingPoints: 0, totalPoints: Infinity };
  }
  let leasePoints = 0;
  for (const lease of Object.values(state.leases)) {
    if (lease.id === options.excludeLeaseId) continue;
    if (lease.tool !== tool || lease.plan !== plan) continue;
    if (lease.status !== "active" || lease.expiresAt <= now) continue;
    const remainingUsd = Math.max(0, lease.capUsd - lease.spentUsd);
    leasePoints += remainingUsd / rate;
  }
  // Spend logged since the last visible meter movement lives in the tracker's pending bucket.
  // Using it avoids depending on the bounded history ring and covers late-arriving events.
  const tracker = own(state.trackers, rateKey(tool, plan, window));
  let pendingUsd = tracker?.pending.nominalUsd ?? 0;
  if (!tracker) {
    const latest = latestSampleForWindow(state, tool, plan, window);
    const latestAt = latest?.at ?? -Infinity;
    for (const event of state.spend) {
      if (event.tool !== tool || event.plan !== plan) continue;
      if (event.at <= latestAt || event.at > now) continue;
      if (Number.isFinite(event.usd) && event.usd > 0) pendingUsd += event.usd;
    }
  }
  const pendingPoints = pendingUsd / rate;
  return { leasePoints, pendingPoints, totalPoints: leasePoints + pendingPoints };
}

export interface LeaseRequest {
  id?: string;
  runId: string;
  app: string;
  tool: Tool;
  plan: string;
  /** Canonical dollar cap. It is API list-price work, not a promise about the provider's bill. */
  capUsd: number;
  ttlMs?: number;
}

export interface WindowCheck {
  window: string;
  kind: LimitKind;
  usedPercent: number;
  threshold: number;
  reservedPoints: number;
  requestedPoints: number;
  availablePoints: number;
  fits: boolean;
  rate: number | null;
}

export interface AdmissionResult {
  admitted: boolean;
  verdict: "start" | "wait" | "deny";
  reasons: string[];
  leaseId?: string;
  waitUntil?: number;
  bindingWindow?: string;
  availablePoints?: number;
  maxCapUsd?: number;
  checks: WindowCheck[];
}

function deny(reasons: string[], checks: WindowCheck[], extra: Partial<AdmissionResult> = {}): AdmissionResult {
  return { admitted: false, verdict: "deny", reasons, checks, ...extra };
}

/**
 * Best estimate of when a rolling session refills. Uses the provider resetsAt when present;
 * otherwise the last observed reset (or now + one window) so a null-resetsAt provider still gets
 * a schedulable wait instead of a permanent stop.
 */
function sessionRefillAt(
  state: EngineState,
  tool: Tool,
  plan: string,
  window: string,
  sample: { resetsAt: number | null } | null | undefined,
  now: number,
): number {
  if (sample?.resetsAt !== null && sample?.resetsAt !== undefined && sample.resetsAt > now) {
    return sample.resetsAt;
  }
  const tracker = own(state.trackers, rateKey(tool, plan, window));
  const base = tracker?.lastResetAt ?? now;
  const estimate = base + WINDOW_LENGTH_MS.session;
  return estimate > now ? estimate : now + WINDOW_LENGTH_MS.session;
}

/**
 * Ask the broker whether a new run may hold a dollar cap on this plan.
 * - Every non-rolling limit must fit: used + others' reservations + this cap (at the conservative
 *   rate) <= 100 - safety margin.
 * - The rolling 5-hour limit may roll into later windows, so this cap may exceed the current
 *   session room, but it cannot start while the current session is already at its safety line:
 *   the answer is "wait" until resetsAt.
 * - Missing or stale meters, or a limit with no rate, fail closed.
 */
export function admitLease(
  state: EngineState,
  request: LeaseRequest,
  now: number,
  options: { excludeLeaseId?: string } = {},
): AdmissionResult {
  if (!request.runId?.trim()) throw new Error("A lease needs a runId.");
  if (!request.app?.trim()) throw new Error("A lease needs an app.");
  if (!Number.isFinite(request.capUsd) || request.capUsd <= 0) throw new Error("A lease cap must be a positive dollar amount.");
  if (request.ttlMs !== undefined && (!Number.isFinite(request.ttlMs) || request.ttlMs <= 0)) {
    throw new Error("A lease ttl must be positive.");
  }

  expireLeases(state, now);
  // Idempotent replay: the same explicit id and request returns the existing lease instead of
  // double-reserving. A different request under an existing id is an error.
  if (request.id && hasLease(state, request.id)) {
    const existing = getLease(state, request.id)!;
    const same = existing.runId === request.runId && existing.app === request.app && existing.tool === request.tool &&
      existing.plan === request.plan && existing.capUsd === request.capUsd;
    if (same && existing.status === "active" && existing.expiresAt > now) {
      return {
        admitted: true,
        verdict: "start",
        reasons: ["Lease already active (idempotent replay)."],
        leaseId: existing.id,
        checks: [],
      };
    }
    throw new Error(`Lease ${request.id} already exists.`);
  }
  // One active lease per run + app + plan. A client retry with a fresh id must not double-reserve.
  const duplicateRun = activeLeases(state, now, request.tool, request.plan).find(
    (l) => l.id !== options.excludeLeaseId && l.runId === request.runId && l.app === request.app,
  );
  if (duplicateRun) {
    if (duplicateRun.capUsd === request.capUsd) {
      return {
        admitted: true,
        verdict: "start",
        reasons: ["Run already holds this lease (idempotent replay)."],
        leaseId: duplicateRun.id,
        checks: [],
      };
    }
    return deny(
      [`Run ${request.runId} already holds an active lease (${duplicateRun.id}) on this plan with a different cap.`],
      [],
      { bindingWindow: undefined },
    );
  }

  const latest = latestSamplesForPlan(state, request.tool, request.plan, now);
  if (!latest.length) {
    return deny([`No meter reading for ${request.plan}.`], []);
  }

  const staleWindows = latest.filter(({ sample }) => isMeterStale(state, sample, now));
  if (staleWindows.length) {
    return deny(
      staleWindows.map(({ window }) => `Meter reading for ${window} is too old; refresh it before admitting work.`),
      [],
    );
  }

  const margin = state.config.safetyMarginPoints;
  const threshold = 100 - margin;
  const checks: WindowCheck[] = [];
  const noRate: string[] = [];

  for (const { window, kind, sample } of latest) {
    const estimate = estimateRate(state, request.tool, request.plan, window, now);
    const rate = reservationRate(estimate);
    if (rate === null || !(rate > 0)) {
      noRate.push(window);
      checks.push({
        window,
        kind,
        usedPercent: usedNow(sample, now),
        threshold,
        reservedPoints: Infinity,
        requestedPoints: Infinity,
        availablePoints: 0,
        fits: false,
        rate: null,
      });
      continue;
    }
    const used = usedNow(sample, now);
    const reserved = reservedPointsForWindow(state, request.tool, request.plan, window, now, {
      estimate,
      ...(options.excludeLeaseId ? { excludeLeaseId: options.excludeLeaseId } : {}),
    });
    const requestedPoints = request.capUsd / rate;
    const availablePoints = threshold - used - reserved.totalPoints;
    const fits = requestedPoints <= availablePoints + 1e-9;
    checks.push({
      window,
      kind,
      usedPercent: used,
      threshold,
      reservedPoints: reserved.totalPoints,
      requestedPoints,
      availablePoints,
      fits,
      rate,
    });
  }

  if (noRate.length) {
    return deny(noRate.map((w) => `No rate for ${w}; cannot convert a dollar cap safely.`), checks, { bindingWindow: noRate[0] });
  }

  const nonRolling = checks.filter((c) => !isRollingKind(c.kind));
  const session = checks.find((c) => c.kind === "session") ?? null;
  const denyReasons: string[] = [];

  if (nonRolling.length) {
    const failed = nonRolling.filter((c) => !c.fits);
    for (const c of failed) {
      denyReasons.push(
        `Cap exceeds room on ${KIND_LABEL[c.kind]} (${c.window}): needs ${c.requestedPoints.toFixed(2)} points, ${Math.max(0, c.availablePoints).toFixed(2)} available after other reservations and the ${margin}-point safety margin.`,
      );
    }
    if (failed.length) {
      const caps = nonRolling.map((c) => ({
        check: c,
        maxCapUsd: Math.max(0, c.availablePoints) * (c.rate ?? 0),
      }));
      const binding = caps.reduce((tightest, c) => (c.maxCapUsd < tightest.maxCapUsd ? c : tightest)).check;
      const maxCapUsd = Math.min(...caps.map((c) => c.maxCapUsd));
      return deny(denyReasons, checks, {
        bindingWindow: binding.window,
        availablePoints: Math.max(0, binding.availablePoints),
        maxCapUsd,
      });
    }
  } else if (session) {
    // Session-only plan: the rollover badge is only reachable if another limit allows it; without
    // one, keep the cap inside the current session's room.
    if (!session.fits) {
      return deny(
        [`Cap exceeds the current 5-hour room (${session.availablePoints > 0 ? session.availablePoints.toFixed(2) : "0"} points available above the safety margin).`],
        checks,
        {
          bindingWindow: session.window,
          availablePoints: Math.max(0, session.availablePoints),
          maxCapUsd: Math.max(0, session.availablePoints) * (session.rate ?? 0),
        },
      );
    }
  }

  if (session) {
    // Current session at or below zero room: work would have to wait for the refill.
    if (session.availablePoints <= 1e-9) {
      const sample = latest.find((w) => w.window === session.window)?.sample;
      const until = sessionRefillAt(state, request.tool, request.plan, session.window, sample, now);
      return {
        admitted: false,
        verdict: "wait",
        reasons: [`The 5-hour limit is at its safety line; wait until ${new Date(until).toISOString()}.`],
        waitUntil: until,
        bindingWindow: session.window,
        availablePoints: 0,
        checks,
      };
    }
  }

  let leaseId: string;
  if (request.id) {
    leaseId = request.id;
  } else {
    do {
      leaseId = `lease-${++state.seq}`;
    } while (hasLease(state, leaseId));
  }
  if (hasLease(state, leaseId)) throw new Error(`Lease ${leaseId} already exists.`);
  const lease: Lease = {
    id: leaseId,
    runId: request.runId,
    app: request.app,
    tool: request.tool,
    plan: request.plan,
    capUsd: request.capUsd,
    spentUsd: 0,
    createdAt: now,
    expiresAt: now + (request.ttlMs ?? state.config.leaseTtlMs),
    status: "active",
  };
  setOwn(state.leases, leaseId, lease);
  touch(state);
  return { admitted: true, verdict: "start", reasons: [], leaseId, checks };
}

export interface SwitchResult {
  switched: boolean;
  admission: AdmissionResult;
  releasedLeaseId?: string;
  reasons: string[];
}

/**
 * Move a run to its backup plan/model atomically: try to admit the replacement while excluding
 * the old lease from reservations; only if admission succeeds is the old lease released.
 * If the replacement cannot start, the old lease remains active and untouched.
 */
export function switchLease(
  state: EngineState,
  fromLeaseId: string,
  request: LeaseRequest,
  now: number,
): SwitchResult {
  const old = getLease(state, fromLeaseId);
  if (!old) throw new Error(`Unknown lease ${fromLeaseId}.`);
  if (request.id && request.id === fromLeaseId) throw new Error("A switch needs a different lease id.");
  const admission = admitLease(state, request, now, { excludeLeaseId: fromLeaseId });
  if (!admission.admitted) {
    return { switched: false, admission, reasons: admission.reasons };
  }
  if (old.status === "active") releaseLease(state, fromLeaseId, now);
  return { switched: true, admission, releasedLeaseId: fromLeaseId, reasons: [] };
}

export type LeaseVerdict = "continue" | "wait" | "stop";

export interface LeaseEvaluation {
  leaseId: string;
  verdict: LeaseVerdict;
  reasons: string[];
  waitUntil?: number;
  spentUsd: number;
  capUsd: number;
  remainingUsd: number;
}

/**
 * Decide what a running lease may do now.
 * - Stop at its dollar cap (measured from its own spend, not the global meter).
 * - Fail closed if its plan meter is missing or stale.
 * - Stop when a non-rolling limit reaches the safety line; wait for the 5-hour reset when the
 *   rolling session reaches its safety line.
 * Both conditions are live: whichever comes first wins.
 */
export function evaluateLease(state: EngineState, leaseId: string, now: number): LeaseEvaluation {
  const lease = getLease(state, leaseId);
  if (!lease) throw new Error(`Unknown lease ${leaseId}.`);
  const base = {
    leaseId,
    spentUsd: lease.spentUsd,
    capUsd: lease.capUsd,
    remainingUsd: Math.max(0, lease.capUsd - lease.spentUsd),
  };
  if (lease.status === "released") return { ...base, verdict: "stop", reasons: ["Lease was released."] };
  if (lease.status === "expired" || lease.expiresAt <= now) return { ...base, verdict: "stop", reasons: ["Lease expired; renew it before continuing."] };
  if (lease.spentUsd >= lease.capUsd - 1e-9) {
    return { ...base, verdict: "stop", reasons: ["Dollar cap reached."] };
  }

  const latest = latestSamplesForPlan(state, lease.tool, lease.plan, now);
  if (!latest.length) return { ...base, verdict: "stop", reasons: ["No meter reading for this plan."] };
  const stale = latest.filter(({ sample }) => isMeterStale(state, sample, now));
  if (stale.length) {
    return {
      ...base,
      verdict: "stop",
      reasons: stale.map(({ window }) => `Meter reading for ${window} is stale; failing closed.`),
    };
  }

  const threshold = 100 - state.config.safetyMarginPoints;
  const stops: string[] = [];
  let waitUntil: number | undefined;
  const waits: string[] = [];
  const remainingUsd = base.remainingUsd;

  for (const { window, kind, sample } of latest) {
    const estimate = estimateRate(state, lease.tool, lease.plan, window, now);
    const rate = reservationRate(estimate);
    if (rate === null || !(rate > 0)) {
      stops.push(`No rate for ${window}; failing closed rather than guessing the remaining cap.`);
      continue;
    }
    const reservedOthers = reservedPointsForWindow(state, lease.tool, lease.plan, window, now, {
      excludeLeaseId: lease.id,
      estimate,
    });
    if (!Number.isFinite(reservedOthers.totalPoints)) {
      stops.push(`Reservations for ${window} cannot be read; failing closed.`);
      continue;
    }
    const used = usedNow(sample, now);
    const remainingPoints = remainingUsd / rate;

    if (isRollingKind(kind)) {
      // A 5-hour lease may roll into future windows, so only the *current* window gates progress.
      const currentClaim = used + reservedOthers.totalPoints;
      if (currentClaim >= threshold - 1e-9) {
        const until = sessionRefillAt(state, lease.tool, lease.plan, window, sample, now);
        waitUntil = waitUntil === undefined ? until : Math.min(waitUntil, until);
        waits.push(`${KIND_LABEL[kind]} limit has no room left (${used.toFixed(2)}% used + ${reservedOthers.totalPoints.toFixed(2)}% reserved vs the ${threshold}% safety line); wait for the refill.`);
      }
    } else {
      // Re-validate the full remaining cap at today's conservative rate. A promo ending or a
      // downward rate revision makes the same remaining dollars demand more points; stop before
      // that breaches the safety line instead of waiting for the meter to overshoot it.
      const projected = used + reservedOthers.totalPoints + remainingPoints;
      if (projected > threshold + 1e-6) {
        stops.push(
          `${KIND_LABEL[kind]} safety line would be exceeded: ${used.toFixed(2)}% used + ${reservedOthers.totalPoints.toFixed(2)}% reserved by others + ${remainingPoints.toFixed(2)}% for this lease's remaining $${remainingUsd.toFixed(2)} at the current rate exceeds ${threshold}%.`,
        );
      }
    }
  }

  if (stops.length) return { ...base, verdict: "stop", reasons: [...stops, ...waits] };
  if (waits.length) {
    return {
      ...base,
      verdict: "wait",
      reasons: waits,
      ...(waitUntil !== undefined ? { waitUntil } : {}),
    };
  }
  return { ...base, verdict: "continue", reasons: ["Within the dollar cap, reservations and plan room."] };
}

/** Small helper used by hosts: does this lease's plan/window key exist? */
export function leaseKey(lease: Pick<Lease, "tool" | "plan" | "id">): string {
  return `${lease.tool}|${lease.plan}|${lease.id}`;
}


