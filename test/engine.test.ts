import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  HOLIDAY_PROMO,
  addMeterSample,
  admitLease,
  buildEvidencePacket,
  buildInvestigationPrompt,
  createEngine,
  deserializeState,
  estimateRate,
  investigationTitle,
  recordSpend,
  serializeState,
  type EngineState,
} from "../src/index.ts";
import { HOUR, T0, T_MIN, claudeSample, newState, spend } from "./helpers.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("engine setup", () => {
  it("merges config policies without dropping other defaults", () => {
    const state = createEngine({
      now: T0,
      config: { policies: { session: { provisionalPoints: 2 } }, staleMeterMs: 60_000 },
    });
    assert.equal(state.config.policies.session.provisionalPoints, 2);
    assert.equal(state.config.policies.session.confidentPoints, 5);
    assert.equal(state.config.policies.weekly.confidentPoints, 5);
    assert.equal(state.config.staleMeterMs, 60_000);
    assert.equal(state.config.safetyMarginPoints, 5);
  });

  it("defaults to the Priors snapshot and its dated promotions; local-only mode is explicit", () => {
    const state = createEngine({ now: T0 });
    assert.ok(state.priors !== null);
    assert.equal(state.priors!.date, "2026-12-31");
    assert.ok(state.promos.some((p) => p.id.startsWith("priors:anthropic") && p.times === 2));
    const local = createEngine({ now: T0, priors: null });
    assert.equal(local.priors, null);
    assert.deepEqual(local.promos.map((p) => p.id), [HOLIDAY_PROMO.id]);
    assert.ok(Object.keys(local.epochs).length > 0);
    const empty = createEngine({ now: T0, priors: null, promos: [], seedPublished: false });
    assert.deepEqual(empty.promos, []);
    assert.deepEqual(empty.epochs, {});
  });

  it("round-trips state through JSON", () => {
    const state = newState({ seedPublished: true });
    addMeterSample(state, claudeSample("five_hour", T0, 10));
    const restored = deserializeState(serializeState(state));
    assert.deepEqual(restored, state);
    assert.throws(() => deserializeState("{}"));
    assert.throws(() => deserializeState("not json"));
  });
});

describe("recording spend", () => {
  it("rejects invalid or duplicate spend events", () => {
    const state = newState();
    assert.throws(() => spend(state, "", T0, 1));
    assert.throws(() => spend(state, "e1", Number.NaN, 1));
    assert.throws(() => spend(state, "e1", T0, 0));
    assert.throws(() => spend(state, "e1", T0, -2));
    spend(state, "e1", T0, 1);
    assert.throws(() => spend(state, "e1", T0, 1));
    assert.equal(state.spend.length, 1);
  });

  it("rejects a spend event whose plan does not match its lease, without storing it", () => {
    const state = newState({ seedPublished: true });
    for (const [window, kind] of [["go_rolling", "session"], ["go_weekly", "weekly"], ["go_monthly", "monthly"]] as const) {
      addMeterSample(state, { tool: "opencode", plan: "OpenCode Go", window, kind, at: T0, usedPercent: 10, resetsAt: T0 + HOUR });
    }
    const admitted = admitLease(state, { id: "lease-x", runId: "r", app: "a", tool: "opencode", plan: "OpenCode Go", capUsd: 1 }, T0 + T_MIN);
    assert.equal(admitted.admitted, true);
    assert.throws(() => spend(state, "bad", T0 + T_MIN, 1, { leaseId: "lease-x", tool: "claude", plan: "Claude Pro", runId: "r", app: "a" }));
    assert.equal(state.spend.length, 0);
    assert.equal(state.leases["lease-x"]!.spentUsd, 0);
  });

  it("adds to the matching lease's own spend and raises one cap signal", () => {
    const state = newState({ seedPublished: true });
    for (const [window, kind] of [["go_rolling", "session"], ["go_weekly", "weekly"], ["go_monthly", "monthly"]] as const) {
      addMeterSample(state, { tool: "opencode", plan: "OpenCode Go", window, kind, at: T0, usedPercent: 10, resetsAt: T0 + HOUR });
    }
    admitLease(state, { id: "lease-x", runId: "r", app: "a", tool: "opencode", plan: "OpenCode Go", capUsd: 2 }, T0 + T_MIN);
    const first = spend(state, "s1", T0 + T_MIN, 1.5, { leaseId: "lease-x", tool: "opencode", plan: "OpenCode Go", runId: "r", app: "a" });
    assert.equal(first.leaseFound, true);
    assert.equal(first.signals.length, 0);
    assert.equal(state.leases["lease-x"]!.spentUsd, 1.5);
    const second = spend(state, "s2", T0 + T_MIN, 0.5, { leaseId: "lease-x", tool: "opencode", plan: "OpenCode Go", runId: "r", app: "a" });
    assert.equal(second.signals.length, 1);
    assert.equal(second.signals[0]!.kind, "lease-cap");
    const third = spend(state, "s3", T0 + T_MIN, 1, { leaseId: "lease-x", tool: "opencode", plan: "OpenCode Go", runId: "r", app: "a" });
    assert.equal(third.signals.length, 0, "cap signal is not repeated");
    assert.equal(state.signals.filter((s) => s.kind === "lease-cap").length, 1);
  });

  it("bounds stored spend history while still updating the lease", () => {
    const state = newState({ config: { maxStoredSpendEvents: 2 } });
    for (let i = 0; i < 3; i++) spend(state, `b-${i}`, T0 + i, 0.1);
    assert.deepEqual(state.spend.map((e) => e.id), ["b-1", "b-2"]);
  });

  it("records unleased spend without touching any lease", () => {
    const state = newState();
    const result = spend(state, "free", T0, 0.4, { app: "token-build" });
    assert.equal(result.leaseFound, false);
    assert.equal(state.spend.length, 1);
    assert.equal(state.leases["free"], undefined);
  });
});

describe("evidence packets and investigation prompts", () => {
  function scenario(): EngineState {
    const state = newState({ seedPublished: false });
    addMeterSample(state, claudeSample("five_hour", T0, 10));
    let at = T0;
    for (let i = 1; i <= 5; i++) {
      at += T_MIN;
      spend(state, `s-${i}`, at, 0.305, { app: "token-solve", runId: "run-1", model: "claude-opus-5-6" });
      addMeterSample(state, claudeSample("five_hour", at, 10 + i));
    }
    // Three hidden points raise the chunk-level anomaly.
    let sawAnomaly = false;
    for (let i = 1; i <= 3; i++) {
      const result = addMeterSample(state, claudeSample("five_hour", at + i * T_MIN, 15 + i));
      sawAnomaly ||= result.signals.some((s) => s.kind === "unattributed-usage");
    }
    assert.equal(sawAnomaly, true);
    return state;
  }

  it("collects estimates, observations, active promos, samples, spend and anomalies", () => {
    const state = scenario();
    const packet = buildEvidencePacket(state, "claude", "Claude Pro", "five_hour", T0 + 8 * T_MIN);
    assert.equal(packet.version, 1);
    assert.equal(packet.tool, "claude");
    assert.equal(packet.plan, "Claude Pro");
    assert.equal(packet.company, "Anthropic");
    assert.equal(packet.window, "five_hour");
    assert.equal(packet.estimates.length, 1);
    assert.equal(packet.estimates[0]!.confidence, "confident");
    assert.ok(packet.observations.length >= 1);
    assert.ok(packet.recentSamples.length >= 6);
    assert.ok(packet.recentSamples.length <= 16);
    assert.ok(packet.recentSpend.length <= 100);
    assert.equal(packet.recentSpend[0]!.runId, "run-1");
    assert.equal(Object.hasOwn(packet.recentSpend[0]!, "id"), false, "spend ids are not leaked into the packet");
    assert.ok(packet.openAnomalies.some((s) => s.kind === "unattributed-usage"));
    assert.deepEqual(packet.promos, [], "this scenario's state has an empty promo registry");
    assert.equal(packet.activePromos.length, 0);
  });

  it("marks the holiday promo active in the packet when it is in the registry", () => {
    const state = createEngine({ now: T0, promos: [HOLIDAY_PROMO], seedPublished: true });
    const packet = buildEvidencePacket(state, "claude", "Claude Pro", null, T0);
    assert.equal(packet.activePromos.length, 1);
    assert.equal(packet.activePromos[0]!.times, 2);
    assert.ok(packet.promos[0]!.startsAt < packet.promos[0]!.endsAt);
    assert.ok(packet.estimates.some((e) => e.window === "seven_day"));
    assert.equal(packet.window, null);
  });

  it("builds a self-contained prompt and title without prompts or file names", () => {
    const state = scenario();
    const packet = buildEvidencePacket(state, "claude", "Claude Pro", "five_hour", T0 + 8 * T_MIN);
    const prompt = buildInvestigationPrompt(packet);
    assert.match(prompt, /Do not change any budgets/);
    assert.match(prompt, /Evidence packet \(JSON\)/);
    assert.match(prompt, /Claude Pro/);
    assert.match(prompt, /"verdict"/);
    assert.ok(prompt.includes(JSON.stringify(packet, null, 2)));
    assert.equal(investigationTitle(packet), "Model Kit: unusual rate for 5-hour on Claude Pro");
  });

  it("bounds recent samples to the last 16 per window", () => {
    const state = newState();
    for (let i = 0; i < 30; i++) addMeterSample(state, claudeSample("five_hour", T0 + i * T_MIN, 10 + i * 0.1));
    const packet = buildEvidencePacket(state, "claude", "Claude Pro", "five_hour", T0 + 30 * T_MIN);
    assert.equal(packet.recentSamples.length, 16);
    assert.equal(packet.recentSamples.at(-1)!.at, T0 + 29 * T_MIN);
  });
});

describe("CLI smoke test", () => {
  it("runs the synthetic demo", () => {
    const out = execFileSync(process.execPath, ["src/cli.ts", "demo"], { cwd: ROOT, encoding: "utf8" });
    assert.match(out, /Model Kit core demo/);
    assert.match(out, /Priors snapshot 2026-12-31/);
    assert.match(out, /primary/);
    assert.match(out, /× \+/);
    assert.match(out, /Dollar cap reached/);
  });

  it("prints help for unknown commands", () => {
    const out = execFileSync(process.execPath, ["src/cli.ts", "help"], { cwd: ROOT, encoding: "utf8" });
    assert.match(out, /model-kit demo/);
    assert.match(out, /model-kit replay/);
  });

  it("replays a fixture and reports lease/admission results", () => {
    const out = execFileSync(process.execPath, ["src/cli.ts", "replay", "fixtures/opencode-admission.json", "--json"], { cwd: ROOT, encoding: "utf8" });
    const parsed = JSON.parse(out);
    assert.equal(parsed.leases.length, 1);
    assert.equal(parsed.leases[0].id, "lease-1");
    assert.equal(parsed.leases[0].spentUsd, 4);
    assert.equal(parsed.results[0].type, "meter");
    assert.equal(parsed.results[3].type, "admit");
    assert.equal(parsed.results[3].admitted, true);
    assert.equal(parsed.results[5].type, "evaluate");
    assert.equal(parsed.results[5].verdict, "continue");
    const opencodeCeiling = parsed.ceilings.find((c: { plan: string }) => c.plan === "OpenCode Go").ceiling;
    // Priors OpenCode Go: $60/month value (10 × 6x), weekly window 50% -> $0.30/point normal,
    // conservative low ×0.75 = $0.225/point. Lease-1 reserves its full $10 economically
    // (remaining $6 + pending $4 = 10 / 0.225 = 44.444 pts), leaving 95 - 20 - 44.444 = 30.556 pts × 0.225 = $6.875.
    assert.ok(Math.abs(opencodeCeiling.usd - 6.875) < 1e-9);
  });
});
