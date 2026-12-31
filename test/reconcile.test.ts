import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  HOLIDAY_PROMO,
  addMeterSample,
  admitLease,
  classifyMeterDelta,
  createEngine,
  currentEpoch,
  detectStaleMeters,
  estimateRate,
  seedPriorRate,
  staleMeterSignals,
  type MeterSample,
} from "../src/index.ts";
import { HOUR, T0, T_MIN, claudeSample, feedCleanTicks, newState, spend } from "./helpers.ts";

const KEY = "claude|Claude Pro|five_hour";
const RESET_WINDOW = T0 + 5 * HOUR;

function sample(over: Partial<MeterSample> & Pick<MeterSample, "at" | "usedPercent">): MeterSample {
  return {
    tool: "claude",
    plan: "Claude Pro",
    window: "five_hour",
    kind: "session",
    resetsAt: RESET_WINDOW,
    source: "test",
    ...over,
  };
}

describe("classifyMeterDelta", () => {
  const base = sample({ at: T0, usedPercent: 50 });

  it("detects ordinary rises, unchanged readings and out-of-order samples", () => {
    assert.deepEqual(classifyMeterDelta(base, sample({ at: T0 + T_MIN, usedPercent: 52 }), 10 * T_MIN), { kind: "rise", deltaPoints: 2, reset: false });
    assert.equal(classifyMeterDelta(base, sample({ at: T0 + T_MIN, usedPercent: 50 }), 10 * T_MIN).kind, "unchanged");
    assert.equal(classifyMeterDelta(base, sample({ at: T0, usedPercent: 55 }), 10 * T_MIN).kind, "ignored");
    assert.equal(classifyMeterDelta(base, sample({ at: T0 - 1, usedPercent: 55 }), 10 * T_MIN).kind, "ignored");
  });

  it("treats a new reset time as a reset when the old reset passed", () => {
    const next = sample({ at: RESET_WINDOW + T_MIN, usedPercent: 3, resetsAt: RESET_WINDOW + 5 * HOUR });
    const delta = classifyMeterDelta(base, next, 10 * T_MIN);
    assert.equal(delta.kind, "reset");
    assert.equal(delta.reset, true);
    assert.equal(delta.deltaPoints, 3);
  });

  it("treats a drop with a later reset time as a reset even before the old reset passes", () => {
    const next = sample({ at: T0 + T_MIN, usedPercent: 40, resetsAt: RESET_WINDOW + 5 * HOUR });
    assert.equal(classifyMeterDelta(base, next, 10 * T_MIN).kind, "reset");
  });

  it("does not zero usage when reset time merely moves later without a drop or an elapsed reset", () => {
    const next = sample({ at: T0 + T_MIN, usedPercent: 55, resetsAt: RESET_WINDOW + 5 * HOUR });
    const delta = classifyMeterDelta(base, next, 10 * T_MIN);
    assert.equal(delta.kind, "rise");
    assert.equal(delta.reset, false);
    assert.equal(delta.deltaPoints, 5);
  });

  it("treats a drop with no reset as an adjustment, never negative spend", () => {
    const next = sample({ at: T0 + T_MIN, usedPercent: 40 });
    const delta = classifyMeterDelta(base, next, 10 * T_MIN);
    assert.equal(delta.kind, "adjustment");
    assert.equal(delta.reset, false);
    assert.equal(delta.deltaPoints, 0);
  });

  it("treats a reset time appearing alongside a drop as a reset", () => {
    const noReset = sample({ at: T0, usedPercent: 50, resetsAt: null });
    const next = sample({ at: T0 + T_MIN, usedPercent: 10, resetsAt: RESET_WINDOW });
    assert.equal(classifyMeterDelta(noReset, next, 10 * T_MIN).kind, "reset");
  });

  it("treats reset time wobble within the tolerance as the same window", () => {
    const next = sample({ at: T0 + T_MIN, usedPercent: 54, resetsAt: RESET_WINDOW + 5 * T_MIN });
    const delta = classifyMeterDelta(base, next, 10 * T_MIN);
    assert.equal(delta.kind, "rise");
    assert.equal(delta.deltaPoints, 4);
  });
});

describe("streaming reconciliation", () => {
  it("carries spend from a zero-delta tick into the next visible tick", () => {
    const state = newState();
    const last = feedCleanTicks(state, { startUsed: 10, count: 5, nominalPerPoint: 0.3 });
    const zeroAt = last + T_MIN;
    // Spend is logged at the same instant the meter tick reports no movement yet.
    spend(state, "late-spend", zeroAt, 0.3);
    addMeterSample(state, sample({ at: zeroAt, usedPercent: 15 })); // unchanged: spend must wait
    const nextAt = zeroAt + T_MIN;
    const result = addMeterSample(state, sample({ at: nextAt, usedPercent: 16 }));
    assert.equal(result.kind, "rise");
    assert.equal(state.signals.some((s) => s.kind === "unattributed-usage"), false);
    const chunk = state.trackers[KEY]!.chunk!;
    assert.ok(Math.abs(chunk.normalizedUsd - 0.3) < 1e-9);
    assert.ok(Math.abs(chunk.points - 1) < 1e-9);
  });

  it("flags unattributed usage and refuses to learn from a contaminated stretch", () => {
    const state = newState();
    const last = feedCleanTicks(state, { startUsed: 10, count: 5, nominalPerPoint: 0.3 });
    assert.equal(currentEpoch(state, KEY)?.observations.length, 1);
    let at = last;
    let used = 15;
    const signalsBefore = state.signals.filter((s) => s.kind === "unattributed-usage").length;
    for (let i = 0; i < 5; i++) {
      at += T_MIN;
      used += 1;
      // No spend at all: hidden usage/provider change.
      addMeterSample(state, sample({ at, usedPercent: used }));
    }
    const anomalies = state.signals.filter((s) => s.kind === "unattributed-usage");
    assert.ok(anomalies.length > signalsBefore);
    assert.equal(anomalies.length, signalsBefore + 1, "one anomaly per contaminated chunk, not one per tick");
    assert.equal(state.trackers[KEY]!.chunk, null, "contaminated chunk was discarded, not learned");
    assert.equal(currentEpoch(state, KEY)?.observations.length, 1);
    const estimate = estimateRate(state, "claude", "Claude Pro", "five_hour", at + T_MIN);
    assert.ok(Math.abs(estimate.normalRate! - 0.3) < 1e-9);
  });

  it("watches every tick but raises unattributed usage once a chunk has 3 clean-looking points", () => {
    const state = newState();
    const last = feedCleanTicks(state, { startUsed: 10, count: 5, nominalPerPoint: 0.3 });
    let at = last;
    const results = [];
    for (let i = 1; i <= 3; i++) {
      at += T_MIN;
      results.push(addMeterSample(state, sample({ at, usedPercent: 15 + i })));
    }
    assert.equal(results[0]!.signals.some((s) => s.kind === "unattributed-usage"), false, "1 tick is watched, not alerted");
    assert.equal(results[1]!.signals.some((s) => s.kind === "unattributed-usage"), false);
    assert.equal(results[2]!.signals.some((s) => s.kind === "unattributed-usage"), true);
    const signal = results[2]!.signals.find((s) => s.kind === "unattributed-usage")!;
    assert.equal(signal.severity, "warning");
    assert.equal(signal.evidence?.chunkPoints, 3);
    assert.equal(signal.evidence?.expectedPoints, 0);
  });

  it("marks a no-rate zero-spend movement as unattributed and never learns from it", () => {
    const state = newState();
    addMeterSample(state, sample({ at: T0, usedPercent: 10 }));
    let at = T0;
    let used = 10;
    const observations = [];
    for (let i = 0; i < 5; i++) {
      at += T_MIN;
      used += 1;
      observations.push(addMeterSample(state, sample({ at, usedPercent: used })));
    }
    assert.equal(observations[0]!.signals.some((s) => s.kind === "unattributed-usage"), false);
    assert.equal(observations[1]!.signals.some((s) => s.kind === "unattributed-usage"), false);
    assert.equal(observations[2]!.signals.some((s) => s.kind === "unattributed-usage"), true);
    assert.equal(currentEpoch(state, KEY), null);
    assert.equal(estimateRate(state, "claude", "Claude Pro", "five_hour", at + T_MIN).confidence, "none");
  });

  it("does not contaminate a disagreeing chunk against a mere prior (so a wrong prior can be fixed)", () => {
    const state = newState();
    seedPriorRate(state, { tool: "claude", plan: "Claude Pro", window: "five_hour", normalRate: 0.305, source: "user", at: T0 });
    const result = feedCleanTicks(state, { startUsed: 10, count: 5, nominalPerPoint: 0.2 });
    assert.equal(result, T0 + 5 * T_MIN);
    assert.equal(state.signals.some((s) => s.kind === "unattributed-usage"), false);
    assert.equal(currentEpoch(state, KEY)?.pending.length, 1);
  });

  it("only finalizes a full confident chunk on reset and starts fresh in the new window", () => {
    const state = newState();
    const reset = T0 + 5 * HOUR;
    addMeterSample(state, sample({ at: T0, usedPercent: 10, resetsAt: reset }));
    let at = T0;
    for (let i = 1; i <= 3; i++) {
      at += T_MIN;
      spend(state, `s-${i}`, at, 0.3);
      addMeterSample(state, sample({ at, usedPercent: 10 + i, resetsAt: reset }));
    }
    // A short 3-point window must not become an epoch vote on reset.
    const shortReset = addMeterSample(state, sample({ at: reset + T_MIN, usedPercent: 0, resetsAt: reset + 5 * HOUR }));
    assert.equal(shortReset.kind, "reset");
    assert.equal(shortReset.observation, undefined);
    assert.equal(currentEpoch(state, KEY), null);

    const state2 = newState();
    addMeterSample(state2, sample({ at: T0, usedPercent: 10, resetsAt: reset }));
    at = T0;
    for (let i = 1; i <= 5; i++) {
      at += T_MIN;
      spend(state2, `s-${i}`, at, 0.3);
      addMeterSample(state2, sample({ at, usedPercent: 10 + i, resetsAt: reset }));
    }
    const resetResult = addMeterSample(state2, sample({ at: reset + T_MIN, usedPercent: 2, resetsAt: reset + 5 * HOUR }));
    assert.equal(resetResult.kind, "reset");
    // The 5-point chunk already finalized as an observation when it reached confidentPoints.
    // The reset keeps that observation and baselines the new window at 2%.
    assert.equal(currentEpoch(state2, KEY)?.observations.length, 1);
    assert.equal(currentEpoch(state2, KEY)?.observations[0]?.points, 5);
    assert.equal(state2.trackers[KEY]!.lastResetAt, reset + T_MIN);
    assert.equal(state2.trackers[KEY]!.chunk, null);
    assert.equal(state2.trackers[KEY]!.prev?.usedPercent, 2);
    assert.equal(state2.trackers[KEY]!.pending.events, 0);
  });

  it("discards a chunk and raises unexpected-drop when the meter falls without a reset", () => {
    const state = newState();
    addMeterSample(state, sample({ at: T0, usedPercent: 50 }));
    let at = T0;
    for (let i = 1; i <= 3; i++) {
      at += T_MIN;
      spend(state, `drop-${i}`, at, 0.3);
      addMeterSample(state, sample({ at, usedPercent: 50 + i }));
    }
    const result = addMeterSample(state, sample({ at: at + T_MIN, usedPercent: 40 }));
    assert.equal(result.kind, "adjustment");
    assert.equal(result.signals[0]?.kind, "unexpected-drop");
    assert.equal(state.trackers[KEY]!.chunk, null);
    assert.equal(state.epochs[KEY], undefined);
  });

  it("does not treat a delayed reset time as a reset while usage rises before the old reset", () => {
    const state = newState();
    const oldReset = T0 + 3 * HOUR;
    addMeterSample(state, sample({ at: T0, usedPercent: 50, resetsAt: oldReset }));
    // Later reset time, old reset has not passed, usage rises: ordinary rise, not reset.
    const result = addMeterSample(state, sample({ at: T0 + T_MIN, usedPercent: 51, resetsAt: oldReset + HOUR }));
    assert.equal(result.kind, "rise");
    assert.equal(result.deltaPoints, 1);
    assert.equal(state.trackers[KEY]!.chunk?.points, 1);
  });

  it("classifies a mismatch near a promo boundary separately and includes the boundary evidence", () => {
    const state = createEngine({ now: T0, priors: null, promos: [HOLIDAY_PROMO], seedPublished: false });
    const boundary = Date.parse("2027-01-03T16:00:00-08:00");
    const resetAt = boundary + 8 * HOUR;
    const last = feedCleanTicks(state, { startUsed: 10, count: 5, nominalPerPoint: 0.61, resetsAt: resetAt });
    assert.equal(currentEpoch(state, KEY)?.normalRate, 0.305);
    let at = last;
    let used = 15;
    // Jump across the gap to a chunk that spans the known promo end.
    for (let i = 0; i < 3; i++) {
      at = i === 0 ? boundary - T_MIN : boundary + i * T_MIN;
      used += 1;
      spend(state, `near-${i}`, at, 0.2);
      const result = addMeterSample(state, sample({ at, usedPercent: used, resetsAt: resetAt }));
      if (i < 2) assert.equal(result.signals.some((s) => s.kind === "promo-boundary-mismatch"), false);
      else assert.equal(result.signals.some((s) => s.kind === "promo-boundary-mismatch"), true);
    }
    const signal = state.signals.find((s) => s.kind === "promo-boundary-mismatch");
    assert.ok(signal);
    assert.ok(Array.isArray(signal!.evidence?.promoBoundaries));
  });

  it("ignores an out-of-order sample", () => {
    const state = newState();
    addMeterSample(state, sample({ at: T0 + T_MIN, usedPercent: 10 }));
    const result = addMeterSample(state, sample({ at: T0, usedPercent: 5 }));
    assert.equal(result.kind, "ignored");
    assert.equal(state.trackers[KEY]!.prev?.usedPercent, 10);
  });
});

describe("stale meters", () => {
  it("produces stale signals and deduplicates them per latest sample", () => {
    const state = newState();
    addMeterSample(state, sample({ at: T0, usedPercent: 10 }));
    assert.equal(staleMeterSignals(state, T0 + 4 * T_MIN).length, 0);
    const first = detectStaleMeters(state, T0 + 6 * T_MIN);
    assert.equal(first.length, 1);
    assert.equal(first[0]!.kind, "stale-meter");
    assert.equal(first[0]!.severity, "warning");
    assert.equal(detectStaleMeters(state, T0 + 7 * T_MIN).length, 0, "same sample not re-sent");
    addMeterSample(state, sample({ at: T0 + 8 * T_MIN, usedPercent: 11 }));
    const second = detectStaleMeters(state, T0 + 20 * T_MIN);
    assert.equal(second.length, 1, "a newer sample can go stale again");
    assert.equal(second[0]!.evidence?.sampleAt, T0 + 8 * T_MIN);
  });

  it("raises critical stale severity while an active lease depends on the plan", () => {
    const state = newState({ seedPublished: true });
    // OpenCode's published priors give all three limits a rate.
    for (const [window, kind] of [
      ["go_rolling", "session"],
      ["go_weekly", "weekly"],
      ["go_monthly", "monthly"],
    ] as const) {
      addMeterSample(state, { tool: "opencode", plan: "OpenCode Go", window, kind, at: T0, usedPercent: 10, resetsAt: T0 + 4 * HOUR });
    }
    const admitted = admitLease(
      state,
      { id: "lease-stale", runId: "r", app: "test", tool: "opencode", plan: "OpenCode Go", capUsd: 1 },
      T0 + T_MIN,
    );
    assert.equal(admitted.admitted, true);
    const signals = staleMeterSignals(state, T0 + 10 * T_MIN);
    assert.ok(signals.some((s) => s.severity === "critical"));
  });
});
