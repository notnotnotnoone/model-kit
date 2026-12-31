import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  HOLIDAY_PROMO,
  activeLeases,
  addMeterSample,
  admitLease,
  budgetView,
  createEngine,
  evaluateLease,
  expireLeases,
  planCeiling,
  recordSpend,
  releaseLease,
  renewLease,
  seedPriorRate,
  type EngineState,
} from "../src/index.ts";
import { HOUR, T0, T_MIN, newState } from "./helpers.ts";

const OPEN = { tool: "opencode" as const, plan: "OpenCode Go" };

function opencodeSamples(
  state: EngineState,
  at: number,
  used: { session?: number; weekly?: number; monthly?: number } = {},
  resetsAt = at + 4 * HOUR,
) {
  const values = { session: 10, weekly: 20, monthly: 30, ...used };
  addMeterSample(state, { ...OPEN, window: "go_rolling", kind: "session", at, usedPercent: values.session, resetsAt });
  addMeterSample(state, { ...OPEN, window: "go_weekly", kind: "weekly", at, usedPercent: values.weekly, resetsAt });
  addMeterSample(state, { ...OPEN, window: "go_monthly", kind: "monthly", at, usedPercent: values.monthly, resetsAt });
}

function opencodeState(at = T0, used = {} as { session?: number; weekly?: number; monthly?: number }): EngineState {
  const state = newState({ seedPublished: true });
  opencodeSamples(state, at, used);
  return state;
}

describe("dollar cap views and 5-hour rollover", () => {
  it("shows a dollar cap as live percentages, with the mixed badge on the 5-hour limit", () => {
    const state = createEngine({ now: T0, priors: null, promos: [HOLIDAY_PROMO], seedPublished: false });
    seedPriorRate(state, { tool: "claude", plan: "Claude Pro", window: "five_hour", normalRate: 0.305, source: "user", at: T0 });
    seedPriorRate(state, { tool: "claude", plan: "Claude Pro", window: "seven_day", normalRate: 2.35, source: "user", at: T0 });
    const session = budgetView(state, "claude", "Claude Pro", "five_hour", 5, T0);
    assert.equal(session.mixed, true);
    assert.equal(session.extraWindows, 0);
    assert.ok(Math.abs(session.effectiveRate! - 0.61) < 1e-9);
    assert.ok(Math.abs(session.percent! - 5 / 0.61) < 1e-9);
    assert.equal(session.confidence, "prior");

    const big = budgetView(state, "claude", "Claude Pro", "five_hour", 100, T0);
    assert.equal(big.extraWindows, 1);
    assert.ok(Math.abs(big.remainderPercent! - (100 / 0.61 - 100)) < 1e-9);

    const weekly = budgetView(state, "claude", "Claude Pro", "seven_day", 5, T0);
    assert.equal(weekly.mixed, false);
    assert.equal(weekly.extraWindows, 0);
    assert.ok(Math.abs(weekly.percent! - 5 / 4.7) < 1e-9);
    assert.equal(weekly.remainderPercent, weekly.points);

    assert.throws(() => budgetView(state, "claude", "Claude Pro", "five_hour", -1, T0));
  });

  it("reports no rate when there is no estimate", () => {
    const state = newState();
    const view = budgetView(state, "claude", "Claude Pro", "five_hour", 5, T0);
    assert.equal(view.percent, null);
    assert.equal(view.points, null);
    assert.equal(view.confidence, "none");
  });
});

describe("plan ceiling", () => {
  it("is bounded by the tightest non-rolling limit and expresses it as a mixed 5-hour view", () => {
    const state = opencodeState(T0, { session: 20, weekly: 40, monthly: 30 });
    const ceiling = planCeiling(state, "opencode", "OpenCode Go", T0);
    // Conservative (prior low = 0.75 × normal) room:
    // weekly: (100 - 40 - 5) * 0.375 = 20.625; monthly: (100 - 30 - 5) * 0.75 = 48.75
    assert.ok(Math.abs(ceiling.usd! - 20.625) < 1e-9);
    assert.equal(ceiling.bindingWindow, "go_weekly");
    assert.equal(ceiling.bindingKind, "weekly");
    assert.ok(ceiling.session);
    // Display mixed badge uses the display rate: 20.625 / 0.20 = 103.125% -> 1× + 3.125%
    assert.ok(Math.abs(ceiling.session!.totalPercent - 20.625 / 0.2) < 1e-9);
    assert.equal(ceiling.session!.extraWindows, 1);
    assert.ok(Math.abs(ceiling.session!.remainderPercent - 3.125) < 1e-9);
  });

  it("applies the active promo to the ceiling and its 5-hour badge", () => {
    const state = createEngine({ now: T0, priors: null, promos: [HOLIDAY_PROMO], seedPublished: false });
    seedPriorRate(state, { tool: "claude", plan: "Claude Pro", window: "five_hour", normalRate: 0.305, source: "user", at: T0 });
    seedPriorRate(state, { tool: "claude", plan: "Claude Pro", window: "seven_day", normalRate: 2.35, source: "user", at: T0 });
    addMeterSample(state, { tool: "claude", plan: "Claude Pro", window: "five_hour", kind: "session", at: T0, usedPercent: 66.2, resetsAt: T0 + 4 * HOUR });
    addMeterSample(state, { tool: "claude", plan: "Claude Pro", window: "seven_day", kind: "weekly", at: T0, usedPercent: 66, resetsAt: T0 + 4 * 24 * HOUR });
    const ceiling = planCeiling(state, "claude", "Claude Pro", T0);
    // weekly room: (100 - 66 - 5) = 29 points * ($2.35 normal * 0.75 prior low * 2x promo = $3.525) = $102.225
    assert.ok(Math.abs(ceiling.usd! - 102.225) < 1e-9);
    assert.equal(ceiling.bindingWindow, "seven_day");
    assert.ok(ceiling.session);
    // 5-hour badge at display rate $0.61: 102.225 / 0.61 = 167.5819... -> 1× + 67.5819%
    assert.ok(Math.abs(ceiling.session!.totalPercent - 102.225 / 0.61) < 1e-9);
    assert.equal(ceiling.session!.extraWindows, 1);
    assert.ok(Math.abs(ceiling.session!.remainderPercent - (102.225 / 0.61 - 100)) < 1e-9);
  });

  it("returns unknown when a non-rolling limit has no rate, and never guesses", () => {
    const state = newState(); // no seeded published rates
    addMeterSample(state, { tool: "claude", plan: "Claude Pro", window: "five_hour", kind: "session", at: T0, usedPercent: 10, resetsAt: T0 + HOUR });
    seedPriorRate(state, { tool: "claude", plan: "Claude Pro", window: "five_hour", normalRate: 0.3, source: "user", at: T0 });
    addMeterSample(state, { tool: "claude", plan: "Claude Pro", window: "seven_day", kind: "weekly", at: T0, usedPercent: 10, resetsAt: T0 + HOUR });
    const ceiling = planCeiling(state, "claude", "Claude Pro", T0);
    assert.equal(ceiling.usd, null);
    assert.deepEqual(ceiling.unknownWindows, ["seven_day"]);
    assert.match(ceiling.reason ?? "", /No rate/);
  });

  it("returns unknown with no meter reading", () => {
    const state = newState();
    const ceiling = planCeiling(state, "claude", "Claude Pro", T0);
    assert.equal(ceiling.usd, null);
    assert.equal(ceiling.bindingWindow, null);
    assert.equal(ceiling.windows.length, 0);
  });

  it("caps a session-only plan at the current session's room, not unlimited rollover", () => {
    const state = newState();
    seedPriorRate(state, { tool: "claude", plan: "Claude Pro", window: "five_hour", normalRate: 0.5, source: "user", at: T0 });
    addMeterSample(state, { tool: "claude", plan: "Claude Pro", window: "five_hour", kind: "session", at: T0, usedPercent: 20, resetsAt: T0 + HOUR });
    const ceiling = planCeiling(state, "claude", "Claude Pro", T0);
    // Reserve low = 0.5 * 0.75 = 0.375; 75 points * 0.375 = $28.125; display 28.125 / 0.5 = 56.25%
    assert.ok(Math.abs(ceiling.usd! - (100 - 20 - 5) * 0.375) < 1e-9);
    assert.equal(ceiling.session!.extraWindows, 0);
    assert.ok(Math.abs(ceiling.session!.remainderPercent - 56.25) < 1e-9);
  });
});

describe("lease admission and reservations", () => {
  it("fails closed without a meter reading, on stale meters, or with no rate", () => {
    const empty = newState({ seedPublished: true });
    const noMeter = admitLease(empty, { ...OPEN, runId: "r", app: "a", capUsd: 5 }, T0);
    assert.equal(noMeter.admitted, false);
    assert.equal(noMeter.verdict, "deny");
    assert.match(noMeter.reasons[0]!, /No meter reading/);

    const staleState = opencodeState(T0);
    const stale = admitLease(staleState, { ...OPEN, runId: "r", app: "a", capUsd: 5 }, T0 + 6 * T_MIN);
    assert.equal(stale.admitted, false);
    assert.equal(stale.verdict, "deny");
    assert.match(stale.reasons[0]!, /too old/);

    const noRateState = newState(); // no published seed, no manual prior
    addMeterSample(noRateState, { ...OPEN, window: "go_monthly", kind: "monthly", at: T0, usedPercent: 10, resetsAt: T0 + HOUR });
    const noRate = admitLease(noRateState, { ...OPEN, runId: "r", app: "a", capUsd: 5 }, T0 + T_MIN);
    assert.equal(noRate.admitted, false);
    assert.match(noRate.reasons[0]!, /No rate/);
  });

  it("validates requests and creates an active lease", () => {
    const state = opencodeState(T0);
    assert.throws(() => admitLease(state, { ...OPEN, runId: "", app: "a", capUsd: 5 }, T0));
    assert.throws(() => admitLease(state, { ...OPEN, runId: "r", app: "", capUsd: 5 }, T0));
    assert.throws(() => admitLease(state, { ...OPEN, runId: "r", app: "a", capUsd: 0 }, T0));
    assert.throws(() => admitLease(state, { ...OPEN, runId: "r", app: "a", capUsd: 5, ttlMs: -1 }, T0));
    const result = admitLease(state, { id: "lease-1", ...OPEN, runId: "r", app: "a", capUsd: 5 }, T0 + T_MIN);
    assert.equal(result.admitted, true);
    assert.equal(result.verdict, "start");
    assert.equal(result.leaseId, "lease-1");
    const lease = state.leases["lease-1"]!;
    assert.equal(lease.status, "active");
    assert.equal(lease.capUsd, 5);
    assert.equal(lease.spentUsd, 0);
    assert.equal(lease.expiresAt, T0 + T_MIN + state.config.leaseTtlMs);
    assert.throws(() => admitLease(state, { id: "lease-1", ...OPEN, runId: "r2", app: "a", capUsd: 1 }, T0 + T_MIN));
  });

  it("denies a cap that exceeds non-rolling room and reports the safe max cap", () => {
    const state = opencodeState(T0, { session: 10, weekly: 20, monthly: 30 });
    const result = admitLease(state, { ...OPEN, runId: "r", app: "a", capUsd: 100 }, T0 + T_MIN);
    assert.equal(result.admitted, false);
    assert.equal(result.verdict, "deny");
    assert.equal(result.bindingWindow, "go_weekly");
    // weekly room 95 - 20 = 75 points; conservative rate 0.5 * 0.75 = 0.375 -> max $28.125
    assert.ok(Math.abs(result.maxCapUsd! - 28.125) < 1e-9);
    assert.ok(result.reasons.some((r) => r.includes("weekly")));
    assert.ok(result.reasons.some((r) => r.includes("monthly")));
    assert.equal(Object.keys(state.leases).length, 0);
  });

  it("reserves across active leases and stops admitting when the 5-hour window has no room until the refill", () => {
    const state = opencodeState(T0, { session: 10, weekly: 20, monthly: 30 });
    const now = T0 + T_MIN;
    const a = admitLease(state, { id: "a", ...OPEN, runId: "r1", app: "a", capUsd: 10 }, now);
    const b = admitLease(state, { id: "b", ...OPEN, runId: "r2", app: "a", capUsd: 10 }, now);
    assert.equal(a.admitted, true);
    assert.equal(b.admitted, true, "both fit the weekly and monthly limits; the 5-hour cap rolls");
    const c = admitLease(state, { id: "c", ...OPEN, runId: "r3", app: "a", capUsd: 1 }, now);
    // Lease A and B each reserve 10 / (0.2 * 0.75) = 66.67 session points; the rolling window
    // has 85 points of room, so no room is left to start C in this window.
    assert.equal(c.admitted, false);
    assert.equal(c.verdict, "wait");
    assert.equal(c.waitUntil, T0 + 4 * HOUR);
    assert.equal(c.bindingWindow, "go_rolling");
    assert.equal(activeLeases(state, now).length, 2);
  });

  it("frees a reservation on release, expiry and renewal keeps a lease alive", () => {
    const state = opencodeState(T0, { session: 94, weekly: 10, monthly: 10 });
    const now = T0 + T_MIN;
    const a = admitLease(state, { id: "a", ...OPEN, runId: "r1", app: "a", capUsd: 1, ttlMs: 1000 }, now);
    assert.equal(a.admitted, true);
    const b1 = admitLease(state, { id: "b", ...OPEN, runId: "r2", app: "a", capUsd: 1 }, now);
    assert.equal(b1.verdict, "wait", "A's session reservation fills the remaining 1-point room");

    assert.ok(renewLease(state, "a", now + 500, 1000));
    assert.equal(state.leases["a"]!.expiresAt, now + 1500);
    assert.equal(expireLeases(state, now + 1000).length, 0, "renewed lease has not expired yet");
    assert.equal(expireLeases(state, now + 1501)[0], "a");
    assert.equal(state.leases["a"]!.status, "expired");
    const b2 = admitLease(state, { id: "b", ...OPEN, runId: "r2", app: "a", capUsd: 1 }, now + 1502);
    assert.equal(b2.admitted, true);

    // Release frees the reservation immediately too.
    const state2 = opencodeState(T0, { session: 94, weekly: 10, monthly: 10 });
    admitLease(state2, { id: "x", ...OPEN, runId: "rx", app: "a", capUsd: 1 }, now);
    const blocked = admitLease(state2, { id: "y", ...OPEN, runId: "ry", app: "a", capUsd: 1 }, now);
    assert.equal(blocked.verdict, "wait");
    assert.ok(releaseLease(state2, "x", now));
    assert.equal(state2.leases["x"]!.status, "released");
    const admitted = admitLease(state2, { id: "y", ...OPEN, runId: "ry", app: "a", capUsd: 1 }, now);
    assert.equal(admitted.admitted, true);
  });

  it("counts spend logged after the latest meter sample as pending reservation", () => {
    const state = opencodeState(T0, { session: 10, weekly: 20, monthly: 30 });
    const now = T0 + T_MIN;
    const a = admitLease(state, { id: "a", ...OPEN, runId: "r1", app: "a", capUsd: 10 }, now);
    assert.equal(a.admitted, true);
    recordSpend(state, { id: "spend-a", at: now, app: "a", runId: "r1", leaseId: "a", tool: "opencode", plan: "OpenCode Go", usd: 10 });
    // A's remaining lease is 0, but $10 of spend is newer than the meter sample, so it is still
    // promised against the plan until the next reading reflects it.
    const b = admitLease(state, { id: "b", ...OPEN, runId: "r2", app: "a", capUsd: 20 }, now);
    assert.equal(b.admitted, false);
    assert.equal(b.bindingWindow, "go_weekly");
    assert.ok(b.reasons.some((r) => r.includes("weekly")));
  });
});

describe("evaluating a running lease", () => {
  it("continues within the cap and stops at the dollar cap from the run's own spend", () => {
    const state = opencodeState(T0);
    const now = T0 + T_MIN;
    admitLease(state, { id: "a", ...OPEN, runId: "r", app: "a", capUsd: 5 }, now);
    assert.equal(evaluateLease(state, "a", now).verdict, "continue");
    recordSpend(state, { id: "s1", at: now, app: "a", runId: "r", leaseId: "a", tool: "opencode", plan: "OpenCode Go", usd: 4 });
    assert.equal(evaluateLease(state, "a", now).verdict, "continue");
    const crossing = recordSpend(state, { id: "s2", at: now, app: "a", runId: "r", leaseId: "a", tool: "opencode", plan: "OpenCode Go", usd: 1 });
    assert.equal(crossing.signals.some((s) => s.kind === "lease-cap"), true);
    const evaluation = evaluateLease(state, "a", now);
    assert.equal(evaluation.verdict, "stop");
    assert.match(evaluation.reasons[0]!, /Dollar cap reached/);
    assert.equal(evaluation.spentUsd, 5);
    assert.equal(evaluation.remainingUsd, 0);
  });

  it("stops when a non-rolling limit hits the safety line even under the dollar cap", () => {
    const state = opencodeState(T0);
    const now = T0 + T_MIN;
    admitLease(state, { id: "a", ...OPEN, runId: "r", app: "a", capUsd: 10 }, now);
    addMeterSample(state, { ...OPEN, window: "go_weekly", kind: "weekly", at: now, usedPercent: 95, resetsAt: now + 4 * HOUR });
    const evaluation = evaluateLease(state, "a", now + T_MIN);
    assert.equal(evaluation.verdict, "stop");
    assert.ok(evaluation.reasons.some((r) => r.includes("weekly") && r.includes("safety line")));
  });

  it("waits for the 5-hour refill when the rolling limit hits the safety line", () => {
    const state = opencodeState(T0);
    const now = T0 + T_MIN;
    admitLease(state, { id: "a", ...OPEN, runId: "r", app: "a", capUsd: 10, ttlMs: 2 * HOUR }, now);
    const resetAt = now + 3 * HOUR;
    addMeterSample(state, { ...OPEN, window: "go_rolling", kind: "session", at: now, usedPercent: 95, resetsAt: resetAt });
    const evaluation = evaluateLease(state, "a", now + T_MIN);
    assert.equal(evaluation.verdict, "wait");
    assert.equal(evaluation.waitUntil, resetAt);
    assert.ok(evaluation.reasons.some((r) => r.includes("5-hour")));
  });

  it("fails closed with a stale meter and stops on released or expired leases", () => {
    const state = opencodeState(T0);
    const now = T0 + T_MIN;
    admitLease(state, { id: "a", ...OPEN, runId: "r", app: "a", capUsd: 10, ttlMs: 20 * T_MIN }, now);
    const stale = evaluateLease(state, "a", T0 + 6 * T_MIN);
    assert.equal(stale.verdict, "stop");
    assert.ok(stale.reasons.some((r) => r.includes("stale")));

    const state2 = opencodeState(T0);
    admitLease(state2, { id: "b", ...OPEN, runId: "r", app: "a", capUsd: 10, ttlMs: 2 * T_MIN }, now);
    assert.equal(evaluateLease(state2, "b", now + 3 * T_MIN).verdict, "stop");
    releaseLease(state2, "b", now);
    assert.equal(evaluateLease(state2, "b", now).reasons[0], "Lease was released.");
    assert.throws(() => evaluateLease(state2, "missing", now));
  });
});
