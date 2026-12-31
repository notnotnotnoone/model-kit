import {
  addMeterSample,
  createEngine,
  recordSpend,
  type EngineState,
  type MeterSample,
  type SpendEvent,
} from "../src/index.ts";

export const T0 = Date.parse("2026-12-30T12:00:00Z");
export const T_MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export function newState(options: Parameters<typeof createEngine>[0] = {}): EngineState {
  // These helpers exercise the local-backup / inconsistency-sensor path with Priors disabled.
  return createEngine({ now: T0, priors: null, promos: [], seedPublished: false, ...options });
}

export function claudeSample(
  window: "five_hour" | "seven_day",
  at: number,
  usedPercent: number,
  resetsAt: number | null = T0 + 10 * HOUR,
): MeterSample {
  return {
    tool: "claude",
    plan: "Claude Pro",
    window,
    kind: window === "five_hour" ? "session" : "weekly",
    at,
    usedPercent,
    resetsAt,
    source: "test",
  };
}

export function addClaude(state: EngineState, sample: MeterSample) {
  return addMeterSample(state, sample);
}

export function spend(
  state: EngineState,
  id: string,
  at: number,
  usd: number,
  options: Partial<Pick<SpendEvent, "app" | "runId" | "tool" | "plan" | "leaseId" | "model">> = {},
) {
  return recordSpend(state, {
    id,
    at,
    app: options.app ?? "test-app",
    runId: options.runId ?? "run",
    tool: options.tool ?? "claude",
    plan: options.plan ?? "Claude Pro",
    usd,
    ...(options.leaseId ? { leaseId: options.leaseId } : {}),
    ...(options.model ? { model: options.model } : {}),
  });
}

/**
 * Feed `count` 1-percentage-point ticks on Claude's 5-hour limit, each attached to `nominalPerPoint`
 * dollars of spend, starting at `startAt`. Events are recorded before their sample at the same instant.
 * Returns the timestamp of the last sample.
 */
export function feedCleanTicks(
  state: EngineState,
  options: {
    startAt?: number;
    startUsed?: number;
    count: number;
    nominalPerPoint: number;
    stepMs?: number;
    resetsAt?: number;
    window?: "five_hour" | "seven_day";
    plan?: string;
    prefix?: string;
  },
): number {
  const startAt = options.startAt ?? T0;
  const stepMs = options.stepMs ?? T_MIN;
  const window = options.window ?? "five_hour";
  const plan = options.plan ?? "Claude Pro";
  const prefix = options.prefix ?? "tick";
  let used = options.startUsed ?? 20;
  let at = startAt;
  if (!state.samples.some((s) => s.tool === "claude" && s.plan === plan && s.window === window)) {
    addMeterSample(state, {
      tool: "claude",
      plan,
      window,
      kind: window === "five_hour" ? "session" : "weekly",
      at,
      usedPercent: used,
      resetsAt: options.resetsAt ?? T0 + 10 * HOUR,
      source: "test",
    });
  }
  for (let i = 1; i <= options.count; i++) {
    at = startAt + i * stepMs;
    used += 1;
    recordSpend(state, {
      id: `${prefix}-spend-${i}-${at}`,
      at,
      app: "test-app",
      runId: "run",
      tool: "claude",
      plan,
      usd: options.nominalPerPoint,
    });
    addMeterSample(state, {
      tool: "claude",
      plan,
      window,
      kind: window === "five_hour" ? "session" : "weekly",
      at,
      usedPercent: used,
      resetsAt: options.resetsAt ?? T0 + 10 * HOUR,
      source: "test",
    });
  }
  return at;
}
