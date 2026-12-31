#!/usr/bin/env node
// Small CLI / fixture runner for model-kit core.
import { readFileSync } from "node:fs";
import {
  addMeterSample,
  admitLease,
  allRateEstimates,
  buildEvidencePacket,
  buildInvestigationPrompt,
  createEngine,
  describeEstimate,
  estimateRate,
  evaluateLease,
  formatMixedPercent,
  planCeiling,
  recordSpend,
  releaseLease,
  scanForStaleMeters,
  budgetView,
  HOLIDAY_PROMO,
  type CreateEngineOptions,
  type EngineState,
  type MeterSample,
  type Promo,
  type SpendEvent,
} from "./index.ts";

const HELP = `model-kit core CLI

Usage:
  model-kit demo [--json]
      Replay a synthetic holiday-promo scenario and print rates, signals, budget views, ceiling and leases.

  model-kit replay <file.json> [--json]
      Replay a fixture of meter, spend, admit, evaluate and release events. Prints final estimates,
      ceilings, leases, signals and per-event results as JSON.

  model-kit help
`;

function timerLabel(at: number, base: number): string {
  const minutes = Math.round((at - base) / 60_000);
  return `${minutes >= 0 ? "+" : ""}${minutes}m`;
}

function runDemo(asJson: boolean): void {
  const T0 = Date.parse("2026-12-30T12:00:00Z");
  const state = createEngine({ now: T0, promos: [HOLIDAY_PROMO] });
  const plan = "Claude Pro";
  const resetsSession = T0 + 4 * 3_600_000;
  const resetsWeek = T0 + 4 * 24 * 3_600_000;

  // Start both windows at 20% and 60%.
  addMeterSample(state, { tool: "claude", plan, window: "five_hour", kind: "session", at: T0, usedPercent: 20, resetsAt: resetsSession, source: "demo" });
  addMeterSample(state, { tool: "claude", plan, window: "seven_day", kind: "weekly", at: T0, usedPercent: 60, resetsAt: resetsWeek, source: "demo" });

  // Each 5-minute tick costs $4.70 nominal during Claude's 2x holiday offer ($2.35 normal-rate dollars).
  // Weekly moves 1 point (normal rate $2.35/point); the 5-hour window moves $4.70 / $0.61 ≈ 7.7 points.
  for (let i = 1; i <= 6; i++) {
    const at = T0 + i * 5 * 60_000;
    const before = state.spend.length;
    recordSpend(state, {
      id: `demo-spend-${i}`,
      at,
      app: "token-solve",
      runId: "demo-run",
      tool: "claude",
      plan,
      usd: 4.7,
      model: "claude-opus-5-6",
    });
    void before;
    addMeterSample(state, { tool: "claude", plan, window: "five_hour", kind: "session", at, usedPercent: +(20 + i * 7.7).toFixed(2), resetsAt: resetsSession, source: "demo" });
    addMeterSample(state, { tool: "claude", plan, window: "seven_day", kind: "weekly", at, usedPercent: 60 + i, resetsAt: resetsWeek, source: "demo" });
  }

  const now = T0 + 6 * 5 * 60_000 + 60_000;
  const session = estimateRate(state, "claude", plan, "five_hour", now);
  const weekly = estimateRate(state, "claude", plan, "seven_day", now);
  const ceiling = planCeiling(state, "claude", plan, now);
  const capViewSession = budgetView(state, "claude", plan, "five_hour", 5, now);
  const capViewWeekly = budgetView(state, "claude", plan, "seven_day", 5, now);
  const leaseA = admitLease(state, { id: "lease-a", runId: "solve-1", app: "token-solve", tool: "claude", plan, capUsd: 20 }, now);
  const leaseB = admitLease(state, { id: "lease-b", runId: "build-1", app: "token-build", tool: "claude", plan, capUsd: 20 }, now);
  const leaseC = admitLease(state, { id: "lease-c", runId: "too-big", app: "token-build", tool: "claude", plan, capUsd: 500 }, now);

  // Spend against lease A until it reaches its dollar cap, then evaluate it.
  const spendResult = recordSpend(state, {
    id: "demo-lease-spend",
    at: now,
    app: "token-solve",
    runId: "solve-1",
    leaseId: "lease-a",
    tool: "claude",
    plan,
    usd: 20,
    model: "claude-opus-5-6",
  });
  const evaluation = evaluateLease(state, "lease-a", now);
  const packet = buildEvidencePacket(state, "claude", plan, "five_hour", now);
  const prompt = buildInvestigationPrompt(packet);

  const summary = {
    scenario: "Claude Pro during the 2x holiday offer (Dec 21 - Jan 3)",
    now,
    estimates: [session, weekly],
    ceiling,
    capViews: { five_hour: capViewSession, seven_day: capViewWeekly },
    leases: {
      leaseA,
      leaseB,
      leaseC,
      leaseAEvaluation: evaluation,
    },
    signals: state.signals,
    evidencePromptPreview: prompt.slice(0, 600) + (prompt.length > 600 ? "\n…" : ""),
  };

  if (asJson) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log(`Model Kit core demo — ${summary.scenario}\n`);
  console.log("Measured rates (recent clean movement only):");
  console.log(`  ${describeEstimate(session)}`);
  console.log(`  ${describeEstimate(weekly)}`);
  console.log(`  Signals: ${state.signals.map((s) => s.kind).join(", ") || "none"}`);
  console.log("\nDollar cap views:");
  console.log(`  $5 on 5-hour  -> ${capViewSession.percent?.toFixed(2)}% (${formatMixedPercent(capViewSession.percent ?? 0, 1)}) at $${capViewSession.effectiveRate?.toFixed(3)}/point`);
  console.log(`  $5 on weekly  -> ${capViewWeekly.percent?.toFixed(2)}% at $${capViewWeekly.effectiveRate?.toFixed(3)}/point`);
  console.log("\nPlan ceiling (tightest non-rolling limit; 5-hour rolls):");
  if (ceiling.usd === null) console.log(`  unknown (${ceiling.reason})`);
  else {
    console.log(`  up to $${ceiling.usd.toFixed(2)} (binding: ${ceiling.bindingKind} ${ceiling.bindingWindow})`);
    if (ceiling.session) {
      console.log(`  5-hour slider max: ${formatMixedPercent(ceiling.session.totalPercent, 1)} (${ceiling.session.extraWindows}× + ${ceiling.session.remainderPercent.toFixed(1)}%)`);
    }
  }
  console.log("\nAdmission:");
  console.log(`  solve-1 $20  -> ${leaseA.verdict}${leaseA.admitted ? ` (${leaseA.leaseId})` : `: ${leaseA.reasons.join(" ")}`}`);
  console.log(`  build-1 $20  -> ${leaseB.verdict}${leaseB.admitted ? ` (${leaseB.leaseId})` : `: ${leaseB.reasons.join(" ")}`}`);
  console.log(`  too-big $500 -> ${leaseC.verdict}: ${leaseC.reasons.join(" ")}${leaseC.maxCapUsd !== undefined ? ` Max cap now ~$${leaseC.maxCapUsd.toFixed(2)}.` : ""}`);
  console.log("\nLease A after recording $20 of its own spend:");
  console.log(`  ${evaluation.verdict}: ${evaluation.reasons.join(" ")} (spent $${evaluation.spentUsd.toFixed(2)} / $${evaluation.capUsd.toFixed(2)})`);
  console.log(`  lease-cap signal: ${spendResult.signals.map((s) => s.title).join(", ")}`);
  console.log("\nSignals:");
  for (const s of state.signals) console.log(`  [${s.severity}] ${s.kind}: ${s.title}`);
  console.log("\nInvestigation prompt preview:");
  console.log(prompt.split("\n").slice(0, 12).join("\n"));
  console.log("\n…run with --json for the full summary, including the evidence packet prompt prefix.");
}

type ReplayEvent =
  | ({ type: "meter" } & MeterSample)
  | ({ type: "spend" } & SpendEvent)
  | { type: "admit"; at: number; id?: string; runId: string; app: string; tool: "claude" | "google" | "opencode"; plan: string; capUsd: number; ttlMs?: number }
  | { type: "evaluate"; at: number; leaseId: string }
  | { type: "release"; at?: number; leaseId: string };

interface ReplayFile {
  now?: number;
  promos?: Promo[];
  config?: CreateEngineOptions["config"];
  seedPublished?: boolean;
  events: ReplayEvent[];
}

function runReplay(file: string, asJson: boolean): void {
  const spec = JSON.parse(readFileSync(file, "utf8")) as ReplayFile;
  if (!spec || !Array.isArray(spec.events)) throw new Error("Fixture needs an events array.");
  const state: EngineState = createEngine({
    now: spec.now,
    promos: spec.promos,
    config: spec.config,
    seedPublished: spec.seedPublished,
  });

  const results: unknown[] = [];
  for (const event of spec.events) {
    if (event.type === "meter") {
      const { type: _type, ...sample } = event;
      const result = addMeterSample(state, sample);
      results.push({ type: "meter", key: result.key, kind: result.kind, deltaPoints: result.deltaPoints, signals: result.signals.map((s) => s.kind), observation: result.observation ? { points: result.observation.points, rate: result.observation.rate } : null });
    } else if (event.type === "spend") {
      const { type: _type, ...spend } = event;
      const result = recordSpend(state, spend);
      results.push({ type: "spend", id: result.event.id, leaseFound: result.leaseFound, signals: result.signals.map((s) => s.kind) });
    } else if (event.type === "admit") {
      const { type: _type, at, ...request } = event;
      const result = admitLease(state, request, at);
      results.push({ type: "admit", runId: request.runId, ...result });
    } else if (event.type === "evaluate") {
      const result = evaluateLease(state, event.leaseId, event.at);
      results.push({ type: "evaluate", ...result });
    } else if (event.type === "release") {
      const lease = releaseLease(state, event.leaseId, event.at);
      results.push({ type: "release", leaseId: event.leaseId, released: Boolean(lease) });
    } else {
      throw new Error(`Unknown replay event: ${JSON.stringify(event)}`);
    }
  }

  const now = spec.now ?? state.samples.at(-1)?.at ?? 0;
  const plans = [...new Set(state.samples.map((s) => `${s.tool}|${s.plan}`))].map((key) => {
    const [tool, ...rest] = key.split("|");
    const plan = rest.join("|");
    return { tool, plan, ceiling: planCeiling(state, tool as "claude", plan, now) };
  });
  const summary = {
    now,
    estimates: allRateEstimates(state, now),
    ceilings: plans,
    leases: Object.values(state.leases),
    signals: state.signals,
    stale: scanForStaleMeters(state, now),
    results,
  };
  console.log(JSON.stringify(summary, null, asJson ? 2 : 2));
}

const args = process.argv.slice(2);
const command = args[0] ?? "help";
const asJson = args.includes("--json");
try {
  if (command === "demo") runDemo(asJson);
  else if (command === "replay") {
    const file = args.find((a) => !a.startsWith("--") && a !== "replay");
    if (!file) throw new Error("replay needs a fixture path.");
    runReplay(file, asJson);
  } else if (command === "help" || command === "--help" || command === "-h") {
    console.log(HELP);
  } else {
    console.error(`Unknown command: ${command}\n`);
    console.log(HELP);
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}
