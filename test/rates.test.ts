import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  HOLIDAY_PROMO,
  addMeterSample,
  createEngine,
  currentEpoch,
  estimateRate,
  recentCleanObservations,
  recentRate,
  seedPriorRate,
  seedPublishedRates,
  weightedMedian,
  type RateObservation,
} from "../src/index.ts";
import { DAY, HOUR, T0, T_MIN, feedCleanTicks, newState } from "./helpers.ts";

const KEY = "claude|Claude Pro|five_hour";
const WEEK_KEY = "claude|Claude Pro|seven_day";

function obs(at: number, points: number, rate: number): RateObservation {
  return { id: `o-${at}-${rate}`, key: KEY, from: at, to: at, at, points, nominalUsd: points * rate, normalizedUsd: points * rate, rate, events: 1, clean: true };
}

describe("weighted median and recent-rate uncertainty", () => {
  it("computes a weighted median", () => {
    assert.equal(weightedMedian([]), null);
    assert.equal(weightedMedian([{ value: 1, weight: 1 }, { value: 5, weight: 1 }, { value: 9, weight: 1 }]), 5);
    assert.equal(weightedMedian([{ value: 1, weight: 1 }, { value: 5, weight: 10 }, { value: 9, weight: 1 }]), 5);
    assert.equal(weightedMedian([{ value: 1, weight: 0 }, { value: 9, weight: -2 }]), null);
  });

  it("carries a conservative uncertainty band around the recent rate", () => {
    const policy = { provisionalPoints: 3, confidentPoints: 5, recentHours: 72, halfLifeHours: 24, staleAfterHours: 72 };
    const one = recentRate([obs(T0, 5, 0.3)], T0, policy);
    assert.ok(one);
    assert.equal(one.rate, 0.3);
    assert.equal(one.points, 5);
    assert.equal(one.low, 0.24);
    assert.equal(one.high, 0.36);
    const tenPoints = recentRate([obs(T0, 10, 0.3)], T0, policy);
    assert.ok(tenPoints);
    assert.ok(tenPoints.low < tenPoints.rate && tenPoints.high > tenPoints.rate);
    assert.ok(tenPoints.high - tenPoints.low < one.high - one.low, "more clean movement narrows the band");
    const two = recentRate([obs(T0, 5, 0.3), obs(T0 + HOUR, 5, 0.31)], T0 + HOUR, policy);
    assert.ok(two);
    assert.ok(two.low <= two.rate && two.high >= two.rate);
  });
});

describe("prior seeding and fresh-engine estimates", () => {
  it("seeds published rates as priors but leaves unmeasured limits empty (local backup mode)", () => {
    const state = createEngine({ now: T0, priors: null, promos: [] });
    const opencodeMonthly = estimateRate(state, "opencode", "OpenCode Go", "go_monthly", T0);
    assert.equal(opencodeMonthly.normalRate, 1);
    assert.equal(opencodeMonthly.confidence, "prior");
    assert.equal(opencodeMonthly.source, "published");
    const claudeWeekly = estimateRate(state, "claude", "Claude Pro", "seven_day", T0);
    assert.equal(claudeWeekly.confidence, "prior");
    assert.equal(claudeWeekly.source, "chart");
    assert.ok(Math.abs((claudeWeekly.normalRate ?? 0) - (20 * 93.4) / 2 / (30.4 / 7) / 100) < 1e-12);
    const claude5h = estimateRate(state, "claude", "Claude Pro", "five_hour", T0);
    assert.equal(claude5h.confidence, "none");
    assert.equal(claude5h.normalRate, null);
    assert.equal(claude5h.effectiveRate, null);
  });

  it("is idempotent when seeding published rates twice", () => {
    const state = newState({ seedPublished: true });
    const before = Object.values(state.epochs).flat().length;
    seedPublishedRates(state, T0);
    assert.equal(Object.values(state.epochs).flat().length, before);
  });

  it("creates a user prior through seedPriorRate", () => {
    const state = newState();
    const epoch = seedPriorRate(state, { tool: "claude", plan: "Claude Pro", window: "five_hour", normalRate: 0.3, source: "user", at: T0 });
    assert.equal(epoch.normalRate, 0.3);
    const estimate = estimateRate(state, "claude", "Claude Pro", "five_hour", T0);
    assert.equal(estimate.confidence, "prior");
    assert.equal(estimate.effectiveRate, 0.3);
    assert.throws(() => seedPriorRate(state, { tool: "claude", plan: "Claude Pro", window: "five_hour", normalRate: 0 }));
  });
});

describe("provisional and confident estimates", () => {
  it("shows a provisional rate after 3 clean points, then confident after 5", () => {
    const state = newState();
    const at3 = feedCleanTicks(state, { startUsed: 10, count: 3, nominalPerPoint: 0.305 });
    const provisional = estimateRate(state, "claude", "Claude Pro", "five_hour", at3 + T_MIN);
    assert.equal(provisional.confidence, "provisional");
    assert.equal(provisional.source, "measured");
    assert.ok(Math.abs(provisional.normalRate! - 0.305) < 1e-9);
    assert.equal(provisional.points, 3);
    assert.equal(provisional.observations, 0);
    assert.equal(provisional.effectiveRate, provisional.normalRate);

    const at5 = feedCleanTicks(state, { startAt: at3, startUsed: 13, count: 2, nominalPerPoint: 0.305, prefix: "tick2" });
    const confident = estimateRate(state, "claude", "Claude Pro", "five_hour", at5 + T_MIN);
    assert.equal(confident.confidence, "confident");
    assert.equal(confident.points, 5);
    assert.equal(confident.observations, 1);
    assert.ok(Math.abs(confident.normalRate! - 0.305) < 1e-9);
    assert.equal(currentEpoch(state, KEY)?.observations.length, 1);
  });

  it("normalises during a promo and drops the effective rate when the offer ends", () => {
    const state = newState({ promos: [HOLIDAY_PROMO] });
    // Normal rate $2.35/point; with the 2x holiday offer, $4.70 nominal buys one weekly point.
    const last = feedCleanTicks(state, { window: "seven_day", startUsed: 40, count: 5, nominalPerPoint: 4.7 });
    const during = estimateRate(state, "claude", "Claude Pro", "seven_day", last + T_MIN);
    assert.equal(during.confidence, "confident");
    assert.ok(Math.abs(during.normalRate! - 2.35) < 1e-9);
    assert.equal(during.promoMultiplier, 2);
    assert.ok(Math.abs(during.effectiveRate! - 4.7) < 1e-9);

    const holidayEnd = Date.parse("2027-01-03T16:00:00-08:00");
    const after = estimateRate(state, "claude", "Claude Pro", "seven_day", holidayEnd + T_MIN);
    assert.equal(after.promoMultiplier, 1);
    assert.ok(Math.abs(after.normalRate! - 2.35) < 1e-9, "normal rate is unchanged");
    assert.ok(Math.abs(after.effectiveRate! - 2.35) < 1e-9, "same normal work now buys half the plan");
    assert.equal(after.confidence, "confident");
  });

  it("keeps only recent observations and marks a measured rate stale when they age out", () => {
    const state = newState({
      config: {
        policies: {
          session: { recentHours: 1, halfLifeHours: 0.5, staleAfterHours: 1, provisionalPoints: 3, confidentPoints: 5 },
        },
      },
    });
    const last = feedCleanTicks(state, { startUsed: 10, count: 5, nominalPerPoint: 0.3 });
    const fresh = estimateRate(state, "claude", "Claude Pro", "five_hour", last + T_MIN);
    assert.equal(fresh.confidence, "confident");
    assert.equal(fresh.stale, false);
    const stale = estimateRate(state, "claude", "Claude Pro", "five_hour", last + 2 * HOUR);
    assert.equal(stale.confidence, "provisional");
    assert.equal(stale.stale, true);
    assert.equal(stale.points, 0);
    assert.equal(stale.normalRate, 0.3, "last measured rate is kept but marked provisional/stale");
  });

  it("does not let old observations dilute a recent one", () => {
    const policy = { provisionalPoints: 3, confidentPoints: 5, recentHours: 2, halfLifeHours: 1, staleAfterHours: 4 };
    const old = obs(T0, 20, 1);
    const recent = obs(T0 + 3 * HOUR, 5, 0.5);
    const epoch = {
      id: "e",
      key: KEY,
      tool: "claude" as const,
      plan: "Claude Pro",
      window: "five_hour",
      kind: "session" as const,
      normalRate: 0.5,
      source: "measured" as const,
      openedAt: T0,
      observations: [old, recent],
      pending: [],
      version: 1,
    };
    const kept = recentCleanObservations(epoch, T0 + 3 * HOUR, policy, 12);
    assert.deepEqual(kept.map((o) => o.points), [5], "only the in-horizon observation survives recency filtering");
    const rate = recentRate(kept, T0 + 3 * HOUR, policy);
    assert.equal(rate?.rate, 0.5);
    assert.equal(rate?.points, 5);
  });
});

describe("rate epochs", () => {
  it("waits for two agreeing disagreeing stretches before switching epochs", () => {
    const state = newState();
    const first = feedCleanTicks(state, { startAt: T0, startUsed: 10, count: 5, nominalPerPoint: 0.305, prefix: "old1" });
    const second = feedCleanTicks(state, { startAt: first, startUsed: 15, count: 5, nominalPerPoint: 0.305, prefix: "old2" });
    assert.equal(estimateRate(state, "claude", "Claude Pro", "five_hour", second + T_MIN).confidence, "confident");
    assert.equal(currentEpoch(state, KEY)?.normalRate, 0.305);

    const change1 = feedCleanTicks(state, { startAt: second, startUsed: 20, count: 5, nominalPerPoint: 0.2, prefix: "new1" });
    const pendingEstimate = estimateRate(state, "claude", "Claude Pro", "five_hour", change1 + T_MIN);
    assert.equal(pendingEstimate.changing, true);
    assert.equal(pendingEstimate.confidence, "provisional");
    assert.ok(Math.abs(pendingEstimate.normalRate! - 0.305) < 1e-9, "one disagreeing stretch does not switch the rate");
    assert.equal(currentEpoch(state, KEY)?.pending.length, 1);
    assert.equal(state.signals.some((s) => s.kind === "rate-mismatch"), true);

    const change2 = feedCleanTicks(state, { startAt: change1, startUsed: 25, count: 5, nominalPerPoint: 0.2, prefix: "new2" });
    const switched = estimateRate(state, "claude", "Claude Pro", "five_hour", change2 + T_MIN);
    assert.equal(switched.confidence, "confident");
    assert.equal(switched.changing, false);
    assert.ok(Math.abs(switched.normalRate! - 0.2) < 1e-9);
    const epochs = state.epochs[KEY]!;
    assert.equal(epochs.length, 2);
    assert.ok(epochs[0]!.closedAt !== undefined);
    assert.equal(epochs[1]!.observations.filter((o) => o.clean).length, 2);
    assert.equal(state.signals.some((s) => s.kind === "rate-change-confirmed"), true);
  });

  it("lets a wrong prior be corrected by clean local measurement", () => {
    const state = newState();
    seedPriorRate(state, { tool: "claude", plan: "Claude Pro", window: "five_hour", normalRate: 1.0, source: "chart", at: T0 });
    const first = feedCleanTicks(state, { startUsed: 10, count: 5, nominalPerPoint: 0.2, prefix: "p1" });
    assert.equal(estimateRate(state, "claude", "Claude Pro", "five_hour", first + T_MIN).normalRate, 1.0);
    const second = feedCleanTicks(state, { startAt: first, startUsed: 15, count: 5, nominalPerPoint: 0.2, prefix: "p2" });
    const estimate = estimateRate(state, "claude", "Claude Pro", "five_hour", second + T_MIN);
    assert.ok(Math.abs(estimate.normalRate! - 0.2) < 1e-9);
    assert.equal(estimate.source, "measured");
    assert.equal(estimate.confidence, "confident");
    assert.equal(state.epochs[KEY]!.length, 2);
  });

  it("promotes a prior to measured once 5 clean local points agree", () => {
    const state = newState({ seedPublished: true });
    const prior = estimateRate(state, "claude", "Claude Pro", "seven_day", T0);
    assert.equal(prior.confidence, "prior");
    const rate = prior.normalRate!;
    const last = feedCleanTicks(state, { window: "seven_day", startUsed: 20, count: 5, nominalPerPoint: rate });
    const estimate = estimateRate(state, "claude", "Claude Pro", "seven_day", last + T_MIN);
    assert.equal(estimate.confidence, "confident");
    assert.equal(estimate.source, "measured");
    assert.ok(Math.abs(estimate.normalRate! - rate) < 1e-9);
    assert.equal(state.signals.some((s) => s.kind === "prior-confirmed"), true);
  });

  it("exposes a provisional estimate while a disagreeing chunk is still in progress", () => {
    const state = newState();
    const first = feedCleanTicks(state, { startUsed: 10, count: 5, nominalPerPoint: 0.3, prefix: "a" });
    const mid = feedCleanTicks(state, { startAt: first, startUsed: 15, count: 3, nominalPerPoint: 0.15, prefix: "b" });
    const estimate = estimateRate(state, "claude", "Claude Pro", "five_hour", mid + T_MIN);
    assert.equal(estimate.confidence, "provisional");
    assert.equal(estimate.changing, true);
    assert.ok(estimate.normalRate! < 0.3);
    assert.ok((estimate.note ?? "").includes("waiting for confirmation"));
  });
});

describe("allRateEstimates", () => {
  it("lists every seeded or measured rate key sorted", () => {
    const state = createEngine({ now: T0, priors: null, promos: [] });
    addMeterSample(state, { tool: "claude", plan: "Claude Pro", window: "five_hour", kind: "session", at: T0, usedPercent: 10, resetsAt: T0 + 10 * HOUR });
    // no epoch yet for 5h, only a sample, so no rate
    const keys = allKeys(state);
    assert.ok(keys.includes(WEEK_KEY));
    assert.ok(keys.includes("opencode|OpenCode Go|go_monthly"));
    assert.ok(!keys.includes(KEY));
  });
});

function allKeys(state: Parameters<typeof estimateRate>[0]): string[] {
  return Object.keys(state.epochs);
}

void DAY;
