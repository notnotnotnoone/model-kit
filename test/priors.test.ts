import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  PRIORS_API_URL,
  PRIORS_SNAPSHOT,
  WEEKS_A_MONTH,
  addMeterSample,
  applyPriorsSnapshot,
  buildEvidencePacket,
  createEngine,
  estimateRate,
  fetchPriors,
  normalizePriors,
  priorsPlanMatch,
  priorsPromos,
  reservationRate,
  windowShareFor,
  type PriorsData,
} from "../src/index.ts";
import { T0, T_MIN, feedCleanTicks } from "./helpers.ts";

const NOW = Date.parse("2026-12-31T12:00:00Z");
const PROMO_END = Date.parse("2027-01-04T00:00:00Z");
const HOUR = 3_600_000;

describe("Priors snapshot and API client", () => {
  it("bundles the live-shaped snapshot with Claude's 2x holiday promotion", () => {
    assert.equal(PRIORS_SNAPSHOT.date, "2026-12-31");
    assert.equal(PRIORS_SNAPSHOT.version, "fb97a4d645de");
    const anthropic = PRIORS_SNAPSHOT.companies.find((c) => c.id === "anthropic");
    assert.ok(anthropic);
    const pro = anthropic!.plans.find((p) => p.name === "Claude Pro");
    assert.equal(pro?.feeUsd, 20);
    assert.equal(pro?.valuePerDollar, 93.4);
    const promo = PRIORS_SNAPSHOT.promotions.find((p) => p.id === "anthropic");
    assert.equal(promo?.multiple, 2);
    assert.equal(promo?.from, "2026-12-21T19:00:00.000Z");
    assert.equal(promo?.until, "2027-01-04T00:00:00.000Z");
  });

  it("converts Priors promotions into dated Model Kit promos", () => {
    const promos = priorsPromos(PRIORS_SNAPSHOT);
    assert.equal(promos.length, 1);
    assert.equal(promos[0]!.company, "Anthropic");
    assert.equal(promos[0]!.times, 2);
    assert.equal(promos[0]!.source, "https://support.claude.com/en/articles/19096155");
  });

  it("fetches and validates from the API URL with an injected fetch", async () => {
    let called = "";
    const data = await fetchPriors({
      fetchImpl: (async (url: string) => {
        called = url;
        return new Response(JSON.stringify(PRIORS_SNAPSHOT), { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch,
    });
    assert.equal(called, PRIORS_API_URL);
    assert.equal(data.companies.length, PRIORS_SNAPSHOT.companies.length);
    await assert.rejects(
      () => fetchPriors({ fetchImpl: (async () => new Response("nope", { status: 503 })) as typeof fetch }),
      /Priors answered HTTP 503/,
    );
  });

  it("rejects malformed snapshots", () => {
    assert.throws(() => normalizePriors(null));
    assert.throws(() => normalizePriors({}));
    assert.throws(() => normalizePriors({ date: "2026-12-31", version: "v", companies: "no", promotions: [] }));
    assert.throws(() => normalizePriors({ date: "2026-12-31", version: "v", companies: [{ id: "x", name: "X", plans: [{ name: "P", feeUsd: 10, valuePerDollar: 2, models: "no" }] }], promotions: [] }));
  });

  it("has published window splits for the three Token Suite tools", () => {
    assert.equal(windowShareFor("opencode", "OpenCode Go", "session"), 0.2);
    assert.equal(windowShareFor("opencode", "OpenCode Go", "weekly"), 0.5);
    assert.equal(windowShareFor("opencode", "OpenCode Go", "monthly"), 1);
    assert.equal(windowShareFor("anthropic", "Claude Pro", "weekly"), 1 / WEEKS_A_MONTH);
    assert.equal(windowShareFor("anthropic", "Claude Pro", "session", 0.14), (1 / WEEKS_A_MONTH) * 0.14);
    assert.equal(windowShareFor("anthropic", "Claude Pro", "session", 0.2), (1 / WEEKS_A_MONTH) * 0.2);
    assert.equal(windowShareFor("anthropic", "Claude Pro", "monthly"), null);
    assert.equal(windowShareFor("google", "Google AI Pro", "weekly"), 1 / WEEKS_A_MONTH);
    assert.equal(windowShareFor("google", "Google AI Pro", "session"), null);
    assert.equal(windowShareFor("other", "X", "weekly"), null);
  });
});

describe("Priors as the primary rate source", () => {
  it("derives Claude Pro normal and effective rates from Priors value and promotion", () => {
    const state = createEngine({ now: NOW });
    assert.ok(state.priors);
    assert.ok(state.promos.some((p) => p.company === "Anthropic" && p.times === 2));
    const session = estimateRate(state, "claude", "Claude Pro", "five_hour", NOW);
    const weekly = estimateRate(state, "claude", "Claude Pro", "seven_day", NOW);
    const normalMonthly = 20 * (93.4 / 2); // 93.4x includes the 2x offer
    const sessionNormal = normalMonthly * (1 / WEEKS_A_MONTH) * 0.14 / 100;
    const weeklyNormal = normalMonthly * (1 / WEEKS_A_MONTH) / 100;

    assert.equal(session.source, "priors");
    assert.equal(session.confidence, "primary");
    assert.ok(Math.abs(session.normalRate! - sessionNormal) < 1e-12);
    assert.equal(session.promoMultiplier, 2);
    assert.ok(Math.abs(session.effectiveRate! - sessionNormal * 2) < 1e-12);
    assert.ok(Math.abs(session.reservationRate! - sessionNormal * 0.75 * 2) < 1e-12);
    assert.equal(reservationRate(session), session.reservationRate);
    assert.match(session.note ?? "", /Priors 2026-12-31/);
    assert.match(session.note ?? "", /Claude Pro/);

    assert.ok(Math.abs(weekly.normalRate! - weeklyNormal) < 1e-12);
    assert.ok(Math.abs(weekly.effectiveRate! - weeklyNormal * 2) < 1e-12);

    // After the Priors promotion ends the normal rate is unchanged and effective returns to normal.
    const after = estimateRate(state, "claude", "Claude Pro", "seven_day", PROMO_END);
    assert.equal(after.promoMultiplier, 1);
    assert.ok(Math.abs(after.normalRate! - weeklyNormal) < 1e-12);
    assert.ok(Math.abs(after.effectiveRate! - weeklyNormal) < 1e-12);
  });

  it("derives OpenCode Go image rates from its published 20/50/100 window split and Priors value", () => {
    const state = createEngine({ now: NOW });
    const value = PRIORS_SNAPSHOT.companies.find((c) => c.id === "opencode")!.plans.find((p) => p.name === "OpenCode Go")!;
    const normalMonthly = value.feeUsd * value.valuePerDollar!;
    const session = estimateRate(state, "opencode", "OpenCode Go", "go_rolling", NOW);
    const weekly = estimateRate(state, "opencode", "OpenCode Go", "go_weekly", NOW);
    const monthly = estimateRate(state, "opencode", "OpenCode Go", "go_monthly", NOW);
    assert.ok(Math.abs(session.normalRate! - normalMonthly * 0.2 / 100) < 1e-12);
    assert.ok(Math.abs(weekly.normalRate! - normalMonthly * 0.5 / 100) < 1e-12);
    assert.ok(Math.abs(monthly.normalRate! - normalMonthly * 1 / 100) < 1e-12);
    assert.equal(monthly.promoMultiplier, 1);
  });

  it("uses Priors for Google weekly and falls back to the local estimator when Priors has no window share", () => {
    const state = createEngine({ now: NOW });
    const weekly = estimateRate(state, "google", "Google AI Pro", "gemini-weekly", NOW);
    assert.equal(weekly.source, "priors");
    assert.ok(weekly.normalRate! > 0);
    // Google 5-hour has no Prior window share -> no local rate either -> none.
    const session = estimateRate(state, "google", "Google AI Pro", "gemini-5h", NOW);
    assert.equal(session.confidence, "none");
    assert.equal(session.normalRate, null);
  });

  it("falls back to local epochs when Priors is disabled or the plan is unknown", () => {
    const local = createEngine({ now: NOW, priors: null, promos: [], seedPublished: true });
    const claudeWeekly = estimateRate(local, "claude", "Claude Pro", "seven_day", NOW);
    assert.equal(claudeWeekly.source, "chart");
    assert.equal(claudeWeekly.confidence, "prior");
    const unknown = estimateRate(createEngine({ now: NOW }), "claude", "Some New Plan", "five_hour", NOW);
    assert.equal(unknown.confidence, "none");
  });
});

describe("priors plans, snapshots and the inconsistency sensor", () => {
  it("matches plans and computes normal value per dollar by dividing out the snapshot promo", () => {
    const match = priorsPlanMatch(PRIORS_SNAPSHOT, "claude", "Claude Pro", "seven_day");
    assert.ok(match);
    assert.equal(match!.promoAtSnapshot, 2);
    assert.equal(match!.normalValuePerDollar, 93.4 / 2);
    assert.equal(match!.normalMonthlyUsd, 20 * 46.7);
    assert.equal(match!.normalRate, (20 * 46.7 * (1 / WEEKS_A_MONTH)) / 100);
    assert.equal(priorsPlanMatch(PRIORS_SNAPSHOT, "claude", "Claude Pro", "go_monthly"), null, "Claude has no monthly window");
    assert.equal(priorsPlanMatch(PRIORS_SNAPSHOT, "claude", "Unknown", "five_hour"), null);
  });

  it("applies a new Priors snapshot as primary and adopts its promos", () => {
    const state = createEngine({ now: NOW });
    const before = estimateRate(state, "claude", "Claude Pro", "seven_day", NOW);
    const custom: PriorsData = {
      date: "2027-01-05",
      version: "test",
      sources: [],
      promotions: [],
      companies: [
        {
          id: "anthropic",
          name: "Anthropic",
          plans: [{ name: "Claude Pro", feeUsd: 20, valuePerDollar: 50, models: [] }],
        },
      ],
    };
    applyPriorsSnapshot(state, custom, NOW);
    assert.equal(state.priors!.version, "test");
    assert.equal(state.promos.length, 0);
    const after = estimateRate(state, "claude", "Claude Pro", "seven_day", NOW);
    assert.equal(after.source, "priors");
    assert.equal(after.promoMultiplier, 1);
    assert.ok(Math.abs(after.effectiveRate! - (20 * 50 * (1 / WEEKS_A_MONTH)) / 100) < 1e-12);
    assert.notEqual(after.normalRate, before.normalRate);
  });

  it("raises a prior-mismatch signal from a clean local stretch without changing the Priors rate", () => {
    const state = createEngine({ now: NOW });
    const expected = estimateRate(state, "claude", "Claude Pro", "five_hour", NOW);
    const resetAt = NOW + 4 * HOUR;
    // Local meter moves 5 points while spending $6 nominal ($3 normalised at 2x) -> observed $0.60/pt normal,
    // roughly double Priors' normal ~$0.301/pt.
    const last = feedCleanTicks(state, {
      startAt: NOW,
      startUsed: 10,
      count: 5,
      nominalPerPoint: 1.2,
      resetsAt: resetAt,
      prefix: "mismatch",
    });
    assert.ok(last > NOW);
    const signal = state.signals.find((s) => s.kind === "prior-mismatch" && s.window === "five_hour");
    assert.ok(signal, "prior-mismatch signal should exist");
    assert.equal(signal!.severity, "warning");
    assert.ok(Math.abs((signal!.evidence?.expectedNormalRate as number) - expected.normalRate!) < 1e-12);
    assert.ok(Math.abs((signal!.evidence?.observedNormalRate as number) - 0.6) < 1e-9);
    assert.match(signal!.detail, /Priors remains primary/);
    assert.equal(signal!.evidence?.priorsVersion, "fb97a4d645de");
    const after = estimateRate(state, "claude", "Claude Pro", "five_hour", last + T_MIN);
    assert.equal(after.source, "priors");
    assert.equal(after.confidence, "primary");
    assert.ok(Math.abs(after.normalRate! - expected.normalRate!) < 1e-12, "local sensor must not rewrite Priors");
  });

  it("does not raise prior-mismatch for normal noise within tolerance", () => {
    const state = createEngine({ now: NOW });
    const expected = estimateRate(state, "claude", "Claude Pro", "five_hour", NOW);
    const nominalPerPoint = expected.normalRate! * 1.05 * 2; // 5% off, under the 25% tolerance, during 2x
    feedCleanTicks(state, {
      startAt: NOW,
      startUsed: 10,
      count: 5,
      nominalPerPoint,
      resetsAt: NOW + 4 * HOUR,
      prefix: "noise",
    });
    assert.equal(state.signals.some((s) => s.kind === "prior-mismatch"), false);
  });

  it("can use the local sensor as backup while Priors is primary and include it in evidence", () => {
    const state = createEngine({ now: NOW });
    addMeterSample(state, { tool: "claude", plan: "Claude Pro", window: "five_hour", kind: "session", at: NOW, usedPercent: 10, resetsAt: NOW + 4 * HOUR });
    const last = feedCleanTicks(state, { startAt: NOW, startUsed: 10, count: 5, nominalPerPoint: 1.2, resetsAt: NOW + 4 * HOUR, prefix: "sensor" });
    const packet = buildEvidencePacket(state, "claude", "Claude Pro", "five_hour", last + T_MIN);
    assert.equal(packet.estimates[0]!.source, "priors");
    assert.ok(packet.openAnomalies.some((s) => s.kind === "prior-mismatch"));
  });
});
