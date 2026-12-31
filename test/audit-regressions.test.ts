// Regression tests written from the three independent audit reports (see docs/audits).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  HOLIDAY_PROMO,
  acknowledgeSignal,
  addMeterSample,
  admitLease,
  allRateEstimates,
  applyInvestigationVerdict,
  buildEvidencePacket,
  classifyMeterDelta,
  createEngine,
  currentEpoch,
  deserializeState,
  estimateRate,
  evaluateLease,
  parseInvestigationVerdict,
  planCeiling,
  pushSignal,
  recordSpend,
  releaseLease,
  renewLease,
  repricePromos,
  nextWakeups,
  recentRate,
  reservationRate,
  resolveSignal,
  seedPriorRate,
  serializeState,
  splitRollover,
  switchLease,
  type EngineState,
  type MeterSample,
  type RateObservation,
} from "../src/index.ts";
import { DAY, HOUR, T0, T_MIN, claudeSample, feedCleanTicks, newState, spend } from "./helpers.ts";

const KEY = "claude|Claude Pro|five_hour";
const WEEK_KEY = "claude|Claude Pro|seven_day";
const OPEN = { tool: "opencode" as const, plan: "OpenCode Go" };

function opencodeSamples(
  state: EngineState,
  at: number,
  used: { session?: number; weekly?: number; monthly?: number } = {},
  resetsAt = at + 4 * HOUR,
  resetsOverride: { session?: number | null; weekly?: number | null; monthly?: number | null } = {},
) {
  const values = { session: 10, weekly: 20, monthly: 30, ...used };
  addMeterSample(state, { ...OPEN, window: "go_rolling", kind: "session", at, usedPercent: values.session, resetsAt: resetsOverride.session === undefined ? resetsAt : resetsOverride.session });
  addMeterSample(state, { ...OPEN, window: "go_weekly", kind: "weekly", at, usedPercent: values.weekly, resetsAt: resetsOverride.weekly === undefined ? resetsAt : resetsOverride.weekly });
  addMeterSample(state, { ...OPEN, window: "go_monthly", kind: "monthly", at, usedPercent: values.monthly, resetsAt: resetsOverride.monthly === undefined ? resetsAt : resetsOverride.monthly });
}

function opencodeState(at = T0, used = {} as { session?: number; weekly?: number; monthly?: number }): EngineState {
  const state = newState({ seedPublished: true });
  opencodeSamples(state, at, used);
  return state;
}

describe("audit 01 — rate math", () => {
  it("learns a rate increase (spend above expectation) instead of discarding it forever", () => {
    const state = newState();
    const first = feedCleanTicks(state, { startUsed: 10, count: 5, nominalPerPoint: 0.305, prefix: "base" });
    assert.equal(currentEpoch(state, KEY)?.normalRate, 0.305);
    const up1 = feedCleanTicks(state, { startAt: first, startUsed: 15, count: 5, nominalPerPoint: 0.61, prefix: "up1" });
    assert.equal(currentEpoch(state, KEY)?.pending.length, 1, "first increase is a pending vote");
    assert.equal(currentEpoch(state, KEY)?.observations.length, 1, "not discarded as contamination");
    const up2 = feedCleanTicks(state, { startAt: up1, startUsed: 20, count: 5, nominalPerPoint: 0.61, prefix: "up2" });
    const estimate = estimateRate(state, "claude", "Claude Pro", "five_hour", up2 + T_MIN);
    assert.ok(Math.abs(estimate.normalRate! - 0.61) < 1e-9);
    assert.equal(estimate.confidence, "confident");
    assert.equal(state.epochs[KEY]!.length, 2);
    assert.equal(state.signals.some((s) => s.kind === "rate-change-confirmed"), true);
  });

  it("emits an unattributed-usage anomaly when tracked spend persistently fails to explain the meter", () => {
    const state = newState();
    const first = feedCleanTicks(state, { startUsed: 10, count: 5, nominalPerPoint: 0.305, prefix: "base" });
    // 5 points per chunk but only $1.00 of tracked spend (rate 0.20), below the old 1-point-per-tick alert.
    const h1 = feedCleanTicks(state, { startAt: first, startUsed: 15, count: 5, nominalPerPoint: 0.2, prefix: "hidden1" });
    assert.equal(state.signals.some((s) => s.kind === "unattributed-usage"), true, "chunk-level gap raises an anomaly");
    assert.equal(state.signals.some((s) => s.kind === "rate-mismatch"), true);
    feedCleanTicks(state, { startAt: h1, startUsed: 20, count: 5, nominalPerPoint: 0.2, prefix: "hidden2" });
    // Reacting conservatively to a persistent gap is intentional, but now it is visible in both signals.
    const estimate = estimateRate(state, "claude", "Claude Pro", "five_hour", h1 + 6 * T_MIN);
    assert.ok(estimate.normalRate! <= 0.2 + 1e-9);
  });

  it("expires stale pending votes so weeks-old evidence cannot trigger an epoch switch", () => {
    const farReset = T0 + 60 * DAY;
    const state = newState();
    const base = feedCleanTicks(state, { startUsed: 10, count: 5, nominalPerPoint: 0.305, resetsAt: farReset, prefix: "base" });
    const old = feedCleanTicks(state, { startAt: base, startUsed: 15, count: 5, nominalPerPoint: 0.2, resetsAt: farReset, prefix: "old" });
    assert.equal(currentEpoch(state, KEY)?.pending.length, 1);
    const later = old + 25 * DAY;
    assert.equal(estimateRate(state, "claude", "Claude Pro", "five_hour", later).changing, false, "stale pending vote is ignored");
    const fresh1 = feedCleanTicks(state, { startAt: later, startUsed: 20, count: 5, nominalPerPoint: 0.21, resetsAt: farReset, prefix: "fresh1" });
    assert.equal(currentEpoch(state, KEY)?.normalRate, 0.305, "one fresh disagreeing stretch does not combine with a stale vote");
    assert.equal(currentEpoch(state, KEY)?.pending.length, 1);
    const fresh2 = feedCleanTicks(state, { startAt: fresh1, startUsed: 25, count: 5, nominalPerPoint: 0.21, resetsAt: farReset, prefix: "fresh2" });
    assert.ok(Math.abs(currentEpoch(state, KEY)!.normalRate - 0.21) < 1e-9);
    void fresh2;
  });

  it("classifies null-resetsAt resets, long-gap rollovers and tiny jitter correctly", () => {
    const prev: MeterSample = { tool: "claude", plan: "Claude Pro", window: "five_hour", kind: "session", at: T0, usedPercent: 45, resetsAt: null };
    const drop: MeterSample = { ...prev, at: T0 + 5 * HOUR, usedPercent: 2 };
    assert.equal(classifyMeterDelta(prev, drop, 10 * T_MIN, 0.25).kind, "reset");
    const riseAfterGap: MeterSample = { ...prev, at: T0 + 5 * HOUR + 1, usedPercent: 15 };
    assert.equal(classifyMeterDelta(prev, riseAfterGap, 10 * T_MIN, 0.25).kind, "reset", "a gap longer than the window guarantees a reset");
    const jitter: MeterSample = { ...prev, at: T0 + T_MIN, usedPercent: 44.999, resetsAt: T0 + 5 * HOUR };
    const prevKnown = { ...prev, usedPercent: 34, resetsAt: T0 + 5 * HOUR };
    const jitterDelta = classifyMeterDelta(prevKnown, { ...prevKnown, at: T0 + T_MIN, usedPercent: 33.999 }, 10 * T_MIN, 0.25);
    assert.equal(jitterDelta.kind, "unchanged");
    assert.equal(jitterDelta.deltaPoints, 0);
    void jitter;
  });

  it("attributes spend logged after the reset time to the opening usage of the new window", () => {
    const state = newState();
    const reset = T0 + 5 * HOUR;
    addMeterSample(state, claudeSample("five_hour", T0, 10, reset));
    let at = T0;
    for (let i = 1; i <= 5; i++) {
      at += T_MIN;
      spend(state, `pre-${i}`, at, 0.305);
      addMeterSample(state, claudeSample("five_hour", at, 10 + i, reset));
    }
    const openingAt = reset + T_MIN;
    spend(state, "post-reset", reset + 30_000, 0.915);
    const result = addMeterSample(state, claudeSample("five_hour", openingAt, 3, reset + 5 * HOUR));
    assert.equal(result.kind, "reset");
    const chunk = state.trackers[KEY]!.chunk!;
    assert.equal(chunk.points, 3, "opening usage is in the new chunk");
    assert.ok(Math.abs(chunk.normalizedUsd - 0.915) < 1e-9);
    assert.equal(chunk.slices.length, 1);
  });

  it("never loses spend recorded just after a poll with the same or an earlier timestamp", () => {
    const state = newState();
    addMeterSample(state, claudeSample("five_hour", T0, 10));
    // Logged AFTER the T0 sample was ingested, with a timestamp at/before that sample.
    spend(state, "late-boundary", T0, 1.0);
    addMeterSample(state, claudeSample("five_hour", T0 + 5 * T_MIN, 11));
    const chunk = state.trackers[KEY]!.chunk!;
    assert.ok(Math.abs(chunk.normalizedUsd - 1.0) < 1e-9, "boundary spend is carried into the next tick");
    assert.equal(chunk.events, 1);
    void DAY;
  });

  it("does not false-positive on clean lumpy spend that balances across a chunk", () => {
    const state = newState();
    const last = feedCleanTicks(state, { startUsed: 10, count: 5, nominalPerPoint: 0.305, prefix: "base" });
    let at = last;
    for (const [delta, usd] of [[1, 0.61], [1, 0], [1, 0.305]] as const) {
      at += T_MIN;
      if (usd > 0) spend(state, `lump-${at}`, at, usd);
      addMeterSample(state, claudeSample("five_hour", at, 15 + Math.round((at - last) / T_MIN)));
      void delta;
    }
    assert.equal(state.signals.some((s) => s.kind === "unattributed-usage"), false);
    const chunk = state.trackers[KEY]!.chunk!;
    assert.equal(chunk.points, 3);
    assert.ok(Math.abs(chunk.normalizedUsd - 0.915) < 1e-9);
  });

  it("keeps using the established conservative rate while a provisional disagreement is unconfirmed", () => {
    const state = newState();
    const first = feedCleanTicks(state, { startUsed: 10, count: 5, nominalPerPoint: 0.305, prefix: "base" });
    const before = estimateRate(state, "claude", "Claude Pro", "five_hour", first + T_MIN);
    const mid = feedCleanTicks(state, { startAt: first, startUsed: 15, count: 3, nominalPerPoint: 0.2, prefix: "change" });
    const changing = estimateRate(state, "claude", "Claude Pro", "five_hour", mid + T_MIN);
    assert.equal(changing.changing, true);
    assert.equal(changing.confidence, "provisional");
    assert.ok(changing.normalRate! < before.normalRate!);
    assert.ok(Math.abs(reservationRate(changing)! - reservationRate(before)!) < 1e-9, "reservations keep the established rate");
  });

  it("lists provisional estimates in allRateEstimates and marks a stalled provisional chunk stale", () => {
    const state = newState();
    const at3 = feedCleanTicks(state, { startUsed: 10, count: 3, nominalPerPoint: 0.305 });
    const all = allRateEstimates(state, at3 + T_MIN);
    assert.equal(all.length, 1);
    assert.equal(all[0]!.key, KEY);
    assert.equal(all[0]!.confidence, "provisional");
    const stale = estimateRate(state, "claude", "Claude Pro", "five_hour", at3 + 4 * DAY);
    assert.equal(stale.stale, true);
    assert.equal(stale.confidence, "provisional");
  });

  it("keeps an uncertainty band that covers both clusters of a bimodal mix", () => {
    const policy = { provisionalPoints: 3, confidentPoints: 5, recentHours: 72, halfLifeHours: 24, staleAfterHours: 72 };
    const oldCluster: RateObservation = { id: "o1", key: KEY, from: T0, to: T0, at: T0, points: 5, nominalUsd: 1.5, normalizedUsd: 1.5, rate: 0.3, events: 1, clean: true };
    const freshCluster: RateObservation = { id: "o2", key: KEY, from: T0 + HOUR, to: T0 + HOUR, at: T0 + HOUR, points: 3, nominalUsd: 1.35, normalizedUsd: 1.35, rate: 0.45, events: 1, clean: true };
    const band = recentRate([oldCluster, freshCluster], T0 + HOUR, policy);
    assert.ok(band);
    assert.ok(band.low <= 0.3 + 1e-9);
    assert.ok(band.high >= 0.45 - 1e-9);
  });

  it("rejects overflow-sized spend and invalid meter samples without poisoning a tracker", () => {
    const state = newState();
    assert.throws(() => spend(state, "huge", T0, 1e12));
    assert.equal(state.spend.length, 0);
    assert.throws(() => addMeterSample(state, { ...claudeSample("five_hour", T0, 10), kind: "yearly" as never }), /Unknown limit kind/);
    assert.equal(state.trackers[KEY], undefined);
    assert.throws(() => addMeterSample(state, { ...claudeSample("five_hour", T0, 10), resetsAt: Number.NaN }), /resetsAt/);
    assert.equal(state.trackers[KEY], undefined);
    const ok = addMeterSample(state, claudeSample("five_hour", T0, 10));
    assert.equal(ok.kind, "first");
  });
});

describe("audit 02 — ledger, concurrency and budget", () => {
  it("fails loud on unknown lease ids, foreign-run leasing and auto-attributes omitted leaseId", () => {
    const state = opencodeState(T0);
    const now = T0 + T_MIN;
    assert.equal(admitLease(state, { id: "L1", runId: "run-A", app: "app-A", tool: OPEN.tool, plan: OPEN.plan, capUsd: 5 }, now).admitted, true);
    // typo / unknown lease id
    assert.throws(() => recordSpend(state, { id: "typo", at: now, app: "app-A", runId: "run-A", leaseId: "l1", tool: OPEN.tool, plan: OPEN.plan, usd: 1 }), /Unknown lease/);
    // another run's lease
    assert.throws(() => recordSpend(state, { id: "foreign", at: now, app: "app-B", runId: "run-B", leaseId: "L1", tool: OPEN.tool, plan: OPEN.plan, usd: 1 }), /not lease/);
    // wrong app with same run id
    assert.throws(() => recordSpend(state, { id: "wrong-app", at: now, app: "app-B", runId: "run-A", leaseId: "L1", tool: OPEN.tool, plan: OPEN.plan, usd: 1 }), /not lease/);
    assert.equal(state.leases["L1"]!.spentUsd, 0);
    // omitted leaseId for the run's one active lease attributes to it
    const auto = recordSpend(state, { id: "auto", at: now, app: "app-A", runId: "run-A", tool: OPEN.tool, plan: OPEN.plan, usd: 2 });
    assert.equal(auto.leaseFound, true);
    assert.equal(auto.event.leaseId, "L1");
    assert.equal(state.leases["L1"]!.spentUsd, 2);
  });

  it("revalidates the safety margin when a promo ends mid-lease", () => {
    const boundary = Date.parse("2027-01-03T16:00:00-08:00");
    const sampleAt = boundary - 2 * T_MIN;
    const state = createEngine({ now: sampleAt, priors: null, promos: [HOLIDAY_PROMO], seedPublished: false });
    seedPriorRate(state, { tool: "claude", plan: "Claude Pro", window: "five_hour", normalRate: 0.305, source: "user", at: sampleAt });
    seedPriorRate(state, { tool: "claude", plan: "Claude Pro", window: "seven_day", normalRate: 2.35, source: "user", at: sampleAt });
    addMeterSample(state, claudeSample("five_hour", sampleAt, 10, boundary + 4 * HOUR), sampleAt);
    addMeterSample(state, claudeSample("seven_day", sampleAt, 60, boundary + 4 * DAY), sampleAt);
    const admitted = admitLease(state, { id: "big", runId: "run-A", app: "app-A", tool: "claude", plan: "Claude Pro", capUsd: 123.375 }, boundary - T_MIN);
    assert.equal(admitted.admitted, true);
    // Spend $100 ten seconds after the holiday offer ends.
    recordSpend(state, { id: "big-spend", at: boundary + 10_000, app: "app-A", runId: "run-A", leaseId: "big", tool: "claude", plan: "Claude Pro", usd: 100 });
    const evaluation = evaluateLease(state, "big", boundary + 30_000);
    assert.equal(evaluation.verdict, "stop");
    assert.ok(evaluation.reasons.some((r) => r.includes("weekly safety line")), evaluation.reasons.join(" "));
  });

  it("rejects a future-dated sample when the host clock is supplied", () => {
    const state = opencodeState(T0);
    const future = addMeterSample(
      state,
      { ...OPEN, window: "go_weekly", kind: "weekly", at: T0 + 2 * HOUR, usedPercent: 20, resetsAt: T0 + 24 * HOUR },
      T0 + 5 * T_MIN,
    );
    assert.equal(future.kind, "ignored");
    assert.match(future.reason ?? "", /future-dated/);
    assert.equal(state.trackers["opencode|OpenCode Go|go_weekly"]!.prev?.at, T0);
    // Real reading at +10 min is still processed
    const real = addMeterSample(
      state,
      { ...OPEN, window: "go_weekly", kind: "weekly", at: T0 + 10 * T_MIN, usedPercent: 96, resetsAt: T0 + 4 * HOUR },
      T0 + 10 * T_MIN,
    );
    assert.equal(real.kind, "rise");
    // Refresh the other windows so only the weekly room blocks admission.
    opencodeSamples(state, T0 + 10 * T_MIN, { session: 10, weekly: 96, monthly: 30 });
    const denied = admitLease(state, { runId: "r", app: "a", ...OPEN, capUsd: 1 }, T0 + 11 * T_MIN);
    assert.equal(denied.admitted, false);
  });

  it("does not zero usage the instant resetsAt passes without a post-reset reading", () => {
    const state = newState({ seedPublished: true });
    const now = T0 + 31_000;
    opencodeSamples(state, T0 + 10_000, { session: 96, weekly: 10, monthly: 10 }, T0 + 30_000);
    const result = admitLease(state, { runId: "r", app: "a", ...OPEN, capUsd: 1 }, now);
    assert.equal(result.admitted, false);
    assert.equal(result.verdict, "wait", "still at 96% until a confirming reset sample arrives");
  });

  it("handles a null resetsAt at the rolling safety line with a wait, not a stop/deny", () => {
    const state = newState({ seedPublished: true });
    opencodeSamples(state, T0, { session: 94, weekly: 10, monthly: 10 }, undefined, { session: null, weekly: T0 + 4 * HOUR, monthly: T0 + 4 * HOUR });
    const now = T0 + T_MIN;
    assert.equal(admitLease(state, { id: "r1", runId: "r1", app: "a", ...OPEN, capUsd: 1 }, now).admitted, true);
    const at2 = T0 + 2 * T_MIN;
    addMeterSample(state, { ...OPEN, window: "go_rolling", kind: "session", at: at2, usedPercent: 96, resetsAt: null });
    const evaluation = evaluateLease(state, "r1", at2 + 1000);
    assert.equal(evaluation.verdict, "wait");
    assert.ok((evaluation.waitUntil ?? 0) > at2 + 1000);
    const admission = admitLease(state, { id: "r2", runId: "r2", app: "a", ...OPEN, capUsd: 1 }, at2 + 2000);
    assert.equal(admission.admitted, false);
    assert.equal(admission.verdict, "wait");
    assert.ok((admission.waitUntil ?? 0) > at2 + 2000);
  });

  it("makes planCeiling agree with admission and reduce it for active leases and pending spend", () => {
    const state = opencodeState(T0);
    const now = T0 + T_MIN;
    const before = planCeiling(state, "opencode", "OpenCode Go", now);
    const denied0 = admitLease(state, { runId: "probe0", app: "a", ...OPEN, capUsd: 500 }, now);
    assert.ok(before.usd !== null && denied0.maxCapUsd !== undefined);
    assert.ok(Math.abs(before.usd! - denied0.maxCapUsd!) < 1e-9);

    assert.equal(admitLease(state, { id: "a", runId: "r1", app: "a", ...OPEN, capUsd: 10 }, now).admitted, true);
    const after = planCeiling(state, "opencode", "OpenCode Go", now);
    assert.ok(Math.abs(after.usd! - 18.125) < 1e-9);
    const denied1 = admitLease(state, { runId: "probe1", app: "a", ...OPEN, capUsd: 500 }, now);
    assert.ok(Math.abs(denied1.maxCapUsd! - after.usd!) < 1e-9);
  });

  it("keeps learning and pending reservations correct when the spend history ring trims", () => {
    const state = newState({ config: { maxStoredSpendEvents: 2 } });
    addMeterSample(state, claudeSample("five_hour", T0, 10));
    for (let i = 1; i <= 6; i++) {
      spend(state, `trim-${i}`, T0 + i * 1000, 0.305);
      // One big sample tick at the end will consume all pending spend even though the ring only keeps 2 events.
    }
    addMeterSample(state, claudeSample("five_hour", T0 + 10_000, 14));
    const chunk = state.trackers[KEY]!.chunk!;
    assert.equal(chunk.events, 6);
    assert.ok(Math.abs(chunk.normalizedUsd - 6 * 0.305) < 1e-9);
    assert.equal(state.spend.length, 2);
    assert.throws(() => spend(state, "trim-1", T0 + 20_000, 0.305), /Duplicate spend event id/);
  });

  it("handles idempotent admission, duplicate run leases and auto-id collisions", () => {
    const state = opencodeState(T0);
    const now = T0 + T_MIN;
    const first = admitLease(state, { id: "lease-1", runId: "r1", app: "a", ...OPEN, capUsd: 5 }, now);
    assert.equal(first.admitted, true);
    const replay = admitLease(state, { id: "lease-1", runId: "r1", app: "a", ...OPEN, capUsd: 5 }, now);
    assert.equal(replay.admitted, true);
    assert.equal(replay.reasons[0], "Lease already active (idempotent replay).");
    assert.throws(() => admitLease(state, { id: "lease-1", runId: "r1", app: "a", ...OPEN, capUsd: 6 }, now));
    const retryFreshId = admitLease(state, { id: "other-id", runId: "r1", app: "a", ...OPEN, capUsd: 5 }, now);
    assert.equal(retryFreshId.admitted, true);
    assert.equal(retryFreshId.leaseId, "lease-1");
    const differentCap = admitLease(state, { id: "third-id", runId: "r1", app: "a", ...OPEN, capUsd: 9 }, now);
    assert.equal(differentCap.verdict, "deny");
    // Auto id must not collide with the explicit lease-1.
    const auto = admitLease(state, { runId: "r2", app: "a", ...OPEN, capUsd: 1 }, now);
    assert.equal(auto.admitted, true);
    assert.notEqual(auto.leaseId, "lease-1");
    assert.equal(Object.hasOwn(state.leases, auto.leaseId!), true);
  });

  it("validates config, lease ttl and prototype-named lease ids", () => {
    assert.throws(() => createEngine({ config: { safetyMarginPoints: -1 } }), /Invalid config/);
    assert.throws(() => createEngine({ config: { policies: { session: { confidentPoints: 1, provisionalPoints: 3 } } } }), /Invalid config/);
    const state = opencodeState(T0);
    const now = T0 + T_MIN;
    admitLease(state, { id: "__proto__", runId: "r", app: "a", ...OPEN, capUsd: 1 }, now);
    assert.equal(Object.hasOwn(state.leases, "__proto__"), true);
    assert.equal(evaluateLease(state, "__proto__", now).verdict, "continue");
    assert.equal(releaseLease(state, "toString"), null);
    assert.throws(() => evaluateLease(state, "toString"), /Unknown lease/);
    assert.equal(renewLease(state, "missing", now, Number.NaN), null);
    assert.throws(() => renewLease(state, "__proto__", now, Number.NaN), /ttl/);
  });

  it("rejects malformed snapshots and caps stored signals", () => {
    assert.throws(() => deserializeState("{}"), /version/);
    assert.throws(() => deserializeState(JSON.stringify({ version: 1 })), /Malformed/);
    const state = newState({ config: { maxStoredSignals: 2 } });
    for (let i = 0; i < 3; i++) pushSignal(state, { kind: "rate-mismatch", severity: "warning", at: T0 + i, title: `s${i}`, detail: "x" });
    assert.equal(state.signals.length, 2);
    const restored = deserializeState(serializeState(state));
    assert.deepEqual(restored, state);
    assert.ok(restored.revision >= 3);
  });

  it("snaps floating-point drift at exact 100% multiples", () => {
    const split = splitRollover(100.00000000000001);
    assert.equal(split.extraWindows, 0);
    assert.equal(split.remainderPercent, 100);
  });

  it("switches a run to a backup lease atomically and keeps the old lease if the backup cannot start", () => {
    const state = opencodeState(T0, { session: 94, weekly: 10, monthly: 10 });
    const now = T0 + T_MIN;
    assert.equal(admitLease(state, { id: "old", runId: "r1", app: "a", ...OPEN, capUsd: 1 }, now).admitted, true);
    // Old lease's session reservation fills the remaining 1-point room, so a plain new lease for another run would wait.
    assert.equal(admitLease(state, { id: "blocked", runId: "r2", app: "a", ...OPEN, capUsd: 1 }, now).verdict, "wait");
    const tooBig = switchLease(state, "old", { id: "backup-big", runId: "r1", app: "a", ...OPEN, capUsd: 500 }, now);
    assert.equal(tooBig.switched, false);
    assert.equal(state.leases["old"]!.status, "active", "failed switch leaves the old lease untouched");
    const ok = switchLease(state, "old", { id: "backup", runId: "r1", app: "a", ...OPEN, capUsd: 1 }, now);
    assert.equal(ok.switched, true);
    assert.equal(state.leases["old"]!.status, "released");
    assert.equal(state.leases["backup"]!.status, "active");
  });

  it("lists upcoming lease expiry, meter staleness, refill and promo boundaries as wakeups", () => {
    const state = createEngine({ now: T0, promos: [HOLIDAY_PROMO], seedPublished: true });
    opencodeSamples(state, T0, { session: 96, weekly: 10, monthly: 10 });
    const now = T0 + T_MIN;
    const admitted = admitLease(state, { id: "w1", runId: "r", app: "a", ...OPEN, capUsd: 1 }, now);
    assert.equal(admitted.admitted, false);
    assert.equal(admitted.verdict, "wait");
    const wakes = nextWakeups(state, now);
    assert.ok(wakes.some((w) => w.kind === "meter-stale" && w.window === "go_weekly"));
    assert.ok(wakes.some((w) => w.kind === "session-refill" && w.window === "go_rolling"));
    assert.equal(wakes.some((w) => w.kind === "promo-end" && w.promoId === HOLIDAY_PROMO.id), true);
    assert.ok(wakes.every((w, i) => i === 0 || wakes[i - 1]!.at <= w.at), "sorted by time");

    const state2 = opencodeState(T0);
    const now2 = T0 + T_MIN;
    admitLease(state2, { id: "w2", runId: "r", app: "a", ...OPEN, capUsd: 1, ttlMs: 5 * T_MIN }, now2);
    const expiry = nextWakeups(state2, now2).find((w) => w.kind === "lease-expiry");
    assert.equal(expiry?.leaseId, "w2");
    assert.equal(expiry?.at, now2 + 5 * T_MIN);
  });
});

describe("audit 03 — investigation loop and promo edits", () => {
  it("re-normalises past observations when the holiday promo is added after measuring, then reprices the estimate", () => {
    const state = newState(); // no promos registered yet
    const last = feedCleanTicks(state, { startUsed: 10, count: 5, nominalPerPoint: 4.7, prefix: "unadjusted" });
    const before = estimateRate(state, "claude", "Claude Pro", "five_hour", last + T_MIN);
    assert.ok(Math.abs(before.normalRate! - 4.7) < 1e-9);
    const packet = buildEvidencePacket(state, "claude", "Claude Pro", "five_hour", last + T_MIN);
    const verdict = parseInvestigationVerdict(`Here is the verdict:\n\`\`\`json\n{"verdict":"promo","confidence":"high","explanation":"Holiday offer active","suggestedPromos":[{"company":"Anthropic","times":2,"from":"${HOLIDAY_PROMO.from}","to":"${HOLIDAY_PROMO.to}","source":"support"}],"suggestedNormalRate":null}\n\`\`\``);
    assert.ok(verdict);
    assert.equal(verdict!.verdict, "promo");
    const applied = applyInvestigationVerdict(state, verdict!, { tool: "claude", plan: "Claude Pro", window: "five_hour", now: last + T_MIN });
    assert.equal(applied.promosAdded.length, 1);
    assert.ok(Math.abs(applied.promosAdded[0]!.times - 2) < 1e-9);
    const after = estimateRate(state, "claude", "Claude Pro", "five_hour", last + T_MIN);
    assert.ok(Math.abs(after.normalRate! - 2.35) < 1e-9, "past spend is renormalised by the added 2x promo");
    assert.equal(after.promoMultiplier, 2);
    assert.ok(Math.abs(after.effectiveRate! - 4.7) < 1e-9, "displayed effective value is unchanged");
    assert.ok(packet.estimates.length >= 1);
    // Direct reprice call is idempotent.
    repricePromos(state, last + T_MIN);
    assert.ok(Math.abs(currentEpoch(state, KEY)!.normalRate - 2.35) < 1e-9);
  });

  it("puts provisional chunks and live estimates into the evidence packet and pseudonymises run ids", () => {
    const state = newState();
    addMeterSample(state, claudeSample("five_hour", T0, 10));
    for (let i = 1; i <= 3; i++) {
      spend(state, `live-${i}`, T0 + i * T_MIN, 0.305, { runId: "secret-run-1", app: "token-solve" });
      addMeterSample(state, claudeSample("five_hour", T0 + i * T_MIN, 10 + i));
    }
    const now = T0 + 4 * T_MIN;
    assert.equal(estimateRate(state, "claude", "Claude Pro", "five_hour", now).confidence, "provisional");
    const packet = buildEvidencePacket(state, "claude", "Claude Pro", "five_hour", now);
    assert.equal(packet.estimates.length, 1);
    assert.equal(packet.estimates[0]!.confidence, "provisional");
    assert.equal(packet.liveChunks.length, 1);
    assert.equal(packet.liveChunks[0]!.points, 3);
    assert.equal(packet.redaction, "run-ids-pseudonymised");
    assert.equal(packet.recentSpend.every((e) => e.runId !== "secret-run-1"), true);
    assert.equal(packet.recentSpend[0]!.runId, "run-1");
    const raw = buildEvidencePacket(state, "claude", "Claude Pro", "five_hour", now, { redact: false });
    assert.equal(raw.recentSpend[0]!.runId, "secret-run-1");
    assert.equal(raw.redaction, "none");
  });

  it("acknowledges and resolves signals so resolved anomalies drop out of openAnomalies", () => {
    const state = newState();
    addMeterSample(state, claudeSample("five_hour", T0, 10));
    for (let i = 1; i <= 3; i++) addMeterSample(state, claudeSample("five_hour", T0 + i * T_MIN, 10 + i));
    const now = T0 + 4 * T_MIN;
    let packet = buildEvidencePacket(state, "claude", "Claude Pro", "five_hour", now);
    assert.equal(packet.openAnomalies.length, 1);
    const id = packet.openAnomalies[0]!.id;
    assert.ok(acknowledgeSignal(state, id, now));
    packet = buildEvidencePacket(state, "claude", "Claude Pro", "five_hour", now);
    assert.equal(packet.openAnomalies.length, 0);
    assert.ok(resolveSignal(state, id, now));
    assert.ok(state.signals.find((s) => s.id === id)!.resolvedAt !== undefined);
    assert.equal(acknowledgeSignal(state, "missing", now), null);
  });

  it("treats a user-confirmed suggestedNormalRate as a user correction", () => {
    const state = newState();
    const verdict = { verdict: "limit-change" as const, suggestedNormalRate: 0.25 };
    const result = applyInvestigationVerdict(state, verdict, { tool: "claude", plan: "Claude Pro", window: "five_hour", now: T0 });
    assert.equal(result.rateApplied, 0.25);
    const estimate = estimateRate(state, "claude", "Claude Pro", "five_hour", T0);
    assert.ok(Math.abs(estimate.normalRate! - 0.25) < 1e-9);
    assert.equal(estimate.confidence, "prior");
  });
});
