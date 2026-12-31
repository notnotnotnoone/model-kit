// Engine facade: state creation, spend recording and convenience exports.
import type { EngineConfig, EngineState, LimitPolicy, PriorsData, Promo, Signal, SpendEvent } from "./types.ts";
import { DEFAULT_CONFIG } from "./types.ts";
import { HOLIDAY_PROMO, validatePromos } from "./promos.ts";
import { normalizePriors, priorsPromos } from "./priors.ts";
import { PRIORS_SNAPSHOT } from "./priors-snapshot.ts";
import { seedPublishedRates } from "./rates.ts";
import { repricePromos } from "./repricing.ts";
import {
  detectStaleMeters,
  normalizedSpend,
  processMeterSample,
  pushSignal,
  rememberSpendInTrackers,
  type MeterResult,
} from "./reconcile.ts";
import { getLease, own, touch } from "./state.ts";

export interface CreateEngineOptions {
  now?: number;
  /** Overrides Priors' promotion list. Omit to use Priors' dated promotions (the primary registry). */
  promos?: readonly Promo[];
  /** Priors snapshot/API data. Undefined = bundled snapshot; null = local backup mode only. */
  priors?: PriorsData | null;
  /** Deep-ish merge for config: top-level keys replace defaults; `policies` merges per limit kind. */
  config?: Partial<Omit<EngineConfig, "policies">> & { policies?: Partial<Record<keyof EngineConfig["policies"], Partial<LimitPolicy>>> };
  /** Seed the old chart/published fallback rates as local priors. Defaults true only when Priors is absent. */
  seedPublished?: boolean;
}

export function resolveConfig(overrides: CreateEngineOptions["config"] = {}): EngineConfig {
  const policies = { ...DEFAULT_CONFIG.policies };
  if (overrides.policies) {
    for (const kind of Object.keys(overrides.policies) as Array<keyof EngineConfig["policies"]>) {
      policies[kind] = { ...DEFAULT_CONFIG.policies[kind], ...overrides.policies[kind] };
    }
  }
  const { policies: _ignored, ...rest } = overrides;
  const config: EngineConfig = { ...DEFAULT_CONFIG, ...rest, policies };
  validateConfig(config);
  return config;
}

function validateConfig(config: EngineConfig): void {
  const finite = (name: string, value: number, test: (n: number) => boolean, description: string) => {
    if (!Number.isFinite(value) || !test(value)) throw new Error(`Invalid config ${name}: expected ${description}, got ${String(value)}.`);
  };
  for (const kind of ["session", "weekly", "monthly"] as const) {
    const p = config.policies[kind];
    if (!p) throw new Error(`Invalid config: policy for ${kind} is missing.`);
    finite(`policies.${kind}.provisionalPoints`, p.provisionalPoints, (n) => n > 0, "a positive number");
    finite(`policies.${kind}.confidentPoints`, p.confidentPoints, (n) => n >= p.provisionalPoints, "at least provisionalPoints");
    finite(`policies.${kind}.recentHours`, p.recentHours, (n) => n > 0, "a positive number");
    finite(`policies.${kind}.halfLifeHours`, p.halfLifeHours, (n) => n > 0, "a positive number");
    finite(`policies.${kind}.staleAfterHours`, p.staleAfterHours, (n) => n > 0, "a positive number");
  }
  finite("changeTolerance", config.changeTolerance, (n) => n > 0 && n <= 1, "a number in (0, 1]");
  finite("changeConfirmations", config.changeConfirmations, (n) => Number.isInteger(n) && n >= 1, "a positive integer");
  finite("cleanGapTolerancePoints", config.cleanGapTolerancePoints, (n) => n > 0, "a positive number");
  finite("cleanGapToleranceRatio", config.cleanGapToleranceRatio, (n) => n >= 0 && n <= 1, "a number in [0, 1]");
  finite("unattributedMinPoints", config.unattributedMinPoints, (n) => n > 0, "a positive number");
  finite("unattributedMinRatio", config.unattributedMinRatio, (n) => n >= 0 && n <= 1, "a number in [0, 1]");
  finite("resetsAtWobbleMs", config.resetsAtWobbleMs, (n) => n >= 0, "a non-negative number");
  finite("meterJitterPoints", config.meterJitterPoints, (n) => n >= 0, "a non-negative number");
  finite("maxFutureSkewMs", config.maxFutureSkewMs, (n) => n >= 0, "a non-negative number");
  finite("staleMeterMs", config.staleMeterMs, (n) => n > 0, "a positive number");
  finite("safetyMarginPoints", config.safetyMarginPoints, (n) => n >= 0 && n <= 50, "a number in [0, 50]");
  finite("leaseTtlMs", config.leaseTtlMs, (n) => n > 0, "a positive number");
  finite("promoBoundaryGraceMs", config.promoBoundaryGraceMs, (n) => n >= 0, "a non-negative number");
  finite("maxRecentObservations", config.maxRecentObservations, (n) => Number.isInteger(n) && n >= 1, "a positive integer");
  finite("maxObservationsPerEpoch", config.maxObservationsPerEpoch, (n) => Number.isInteger(n) && n >= 1, "a positive integer");
  finite("priorUncertaintyRatio", config.priorUncertaintyRatio, (n) => n >= 0 && n < 1, "a number in [0, 1)");
  finite("inconsistencyTolerance", config.inconsistencyTolerance, (n) => n > 0 && n <= 1, "a number in (0, 1]");
  finite("claudeSessionShareOfWeekly", config.claudeSessionShareOfWeekly, (n) => n > 0 && n <= 1, "a number in (0, 1]");
  finite("maxStoredSamplesPerKey", config.maxStoredSamplesPerKey, (n) => Number.isInteger(n) && n >= 1, "a positive integer");
  finite("maxStoredSpendEvents", config.maxStoredSpendEvents, (n) => Number.isInteger(n) && n >= 1, "a positive integer");
  finite("maxStoredSignals", config.maxStoredSignals, (n) => Number.isInteger(n) && n >= 1, "a positive integer");
}

export function createEngine(options: CreateEngineOptions = {}): EngineState {
  const now = options.now ?? 0;
  const priors = options.priors === null ? null : normalizePriors(options.priors ?? PRIORS_SNAPSHOT);
  const promos = options.promos ? validatePromos(options.promos) : priors ? priorsPromos(priors) : [HOLIDAY_PROMO];
  const state: EngineState = {
    version: 1,
    revision: 0,
    seq: 0,
    config: resolveConfig(options.config),
    priors,
    promos,
    samples: [],
    spend: [],
    spendIds: {},
    epochs: {},
    trackers: {},
    leases: {},
    signals: [],
  };
  if (options.seedPublished ?? (priors === null)) seedPublishedRates(state, now);
  return state;
}

/**
 * Replace the primary Priors snapshot (e.g. after fetchPriors() on a schedule), adopt its dated
 * promotions and reprice local backup observations. The meter remains the final brake.
 */
export function applyPriorsSnapshot(state: EngineState, data: PriorsData, now = Date.now()): void {
  const next = normalizePriors(data);
  state.priors = next;
  state.promos = priorsPromos(next);
  repricePromos(state, now);
  touch(state);
}

export interface RecordSpendResult {
  event: SpendEvent;
  leaseFound: boolean;
  signals: Signal[];
  /** For a leased event: dollars left before this event, and whether it ended over the cap. */
  remainingUsd: number | null;
  overCap: boolean;
}

/**
 * Record API-list-price work paid for by a run/app. If `leaseId` points at a lease, that lease's
 * own spend grows by the same amount — the per-run cap is enforced from this number, not from the
 * global meter.
 */
export function recordSpend(state: EngineState, input: SpendEvent): RecordSpendResult {
  if (!input.id?.trim()) throw new Error("A spend event needs an id.");
  if (!Number.isFinite(input.at)) throw new Error("A spend event needs a finite timestamp.");
  if (!Number.isFinite(input.usd) || input.usd <= 0 || input.usd > 1_000_000_000) {
    throw new Error("A spend event needs a positive finite usd amount (at most $1B).");
  }
  if (!input.runId?.trim()) throw new Error("A spend event needs a runId.");
  if (!input.app?.trim()) throw new Error("A spend event needs an app.");
  // Dedupe against a durable, prefixed id map: the bounded spend ring may have evicted the event.
  const dedupeKey = `$${input.id}`;
  if (own(state.spendIds, dedupeKey)) throw new Error(`Duplicate spend event id: ${input.id}`);
  if (!["claude", "google", "opencode"].includes(input.tool)) throw new Error(`Unknown tool: ${String(input.tool)}`);
  if (typeof input.plan !== "string" || !input.plan.trim()) throw new Error("A spend event needs a plan.");

  // Lease linkage fails loud and closed: a typo, another run's id, or a mismatched app is an
  // error, never silently unleased spend. Omitting leaseId attributes to the run's one active
  // lease on this plan when it has one.
  let leaseId = input.leaseId;
  let targetLease = null as ReturnType<typeof getLease>;
  if (leaseId) {
    targetLease = getLease(state, leaseId);
    if (!targetLease) throw new Error(`Unknown lease id: ${leaseId}`);
    if (targetLease.runId !== input.runId || targetLease.app !== input.app) {
      throw new Error(`Spend event ${input.id} belongs to run ${input.runId}/${input.app}, not lease ${leaseId} (${targetLease.runId}/${targetLease.app}).`);
    }
    if (targetLease.tool !== input.tool || targetLease.plan !== input.plan) {
      throw new Error(`Spend event ${input.id} plan does not match lease ${targetLease.id}.`);
    }
  } else {
    const active = Object.values(state.leases).filter(
      (l) =>
        l.status === "active" &&
        l.expiresAt > input.at &&
        l.runId === input.runId &&
        l.app === input.app &&
        l.tool === input.tool &&
        l.plan === input.plan,
    );
    if (active.length > 1) {
      throw new Error(`Run ${input.runId}/${input.app} holds ${active.length} active leases on ${input.plan}; a spend event needs leaseId.`);
    }
    if (active.length === 1) {
      targetLease = active[0]!;
      leaseId = targetLease.id;
    }
  }

  // Validate pending-bucket arithmetic before mutating anything.
  const normalizedUsd = normalizedSpend(input, state.promos);
  for (const tracker of Object.values(state.trackers)) {
    if (tracker.tool !== input.tool || tracker.plan !== input.plan) continue;
    if (!Number.isFinite(tracker.pending.nominalUsd + input.usd) || !Number.isFinite(tracker.pending.normalizedUsd + normalizedUsd)) {
      throw new Error("Spend accumulation would overflow.");
    }
  }

  Object.defineProperty(state.spendIds, dedupeKey, { value: true, writable: true, enumerable: true, configurable: true });
  const event: SpendEvent = { ...input, ...(leaseId ? { leaseId } : {}) };
  state.spend.push(event);
  if (state.spend.length > state.config.maxStoredSpendEvents) {
    state.spend = state.spend.slice(-state.config.maxStoredSpendEvents);
  }
  rememberSpendInTrackers(state, event);

  let leaseFound = false;
  let remainingUsd: number | null = null;
  let overCap = false;
  if (targetLease) {
    const lease = targetLease;
    {
      lease.spentUsd += event.usd;
      leaseFound = true;
      remainingUsd = Math.max(0, lease.capUsd - lease.spentUsd);
      overCap = lease.spentUsd >= lease.capUsd && lease.capUsd > 0;
      // If spend crosses the dollar cap, surface it once as an info signal; the app still has to
      // ask evaluateLease (or act on its stop result) to stop the turn.
      if (overCap) {
        const already = state.signals.some((s) => s.kind === "lease-cap" && s.evidence?.leaseId === lease.id);
        if (!already) {
          const signal = pushSignal(state, {
            kind: "lease-cap",
            severity: "info",
            at: event.at,
            tool: lease.tool,
            plan: lease.plan,
            key: lease.id,
            title: "Lease dollar cap reached",
            detail: `Run ${lease.runId} has spent $${lease.spentUsd.toFixed(2)} of its $${lease.capUsd.toFixed(2)} cap. Stop or switch it to its backup.`,
            evidence: { leaseId: lease.id, runId: lease.runId, app: lease.app, spentUsd: lease.spentUsd, capUsd: lease.capUsd },
          });
          return { event, leaseFound, signals: [signal], remainingUsd, overCap };
        }
      }
    }
  }
  touch(state);
  return { event, leaseFound, signals: [], remainingUsd, overCap };
}

export function addMeterSample(
  state: EngineState,
  sample: Parameters<typeof processMeterSample>[1],
  clockNow?: number,
): MeterResult {
  return processMeterSample(state, sample, clockNow);
}

export function scanForStaleMeters(state: EngineState, now: number): Signal[] {
  return detectStaleMeters(state, now);
}

export function serializeState(state: EngineState): string {
  return JSON.stringify(state);
}

export function deserializeState(json: string): EngineState {
  const parsed = JSON.parse(json) as Partial<EngineState> | null;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Not a model-kit engine state.");
  if (parsed.version !== 1) throw new Error("Unsupported model-kit state version.");
  if (!Number.isFinite(parsed.seq) || !parsed.config || typeof parsed.config !== "object") {
    throw new Error("Malformed model-kit engine state.");
  }
  if (!Array.isArray(parsed.promos) || !Array.isArray(parsed.samples) || !Array.isArray(parsed.spend) || !Array.isArray(parsed.signals)) {
    throw new Error("Malformed model-kit engine state: arrays missing.");
  }
  for (const key of ["epochs", "trackers", "leases"] as const) {
    const value = parsed[key];
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Malformed model-kit engine state: ${key} missing.`);
  }
  for (const kind of ["session", "weekly", "monthly"] as const) {
    const policy = parsed.config.policies?.[kind];
    if (!policy || !Number.isFinite(policy.confidentPoints) || !Number.isFinite(policy.provisionalPoints)) {
      throw new Error(`Malformed model-kit engine state: ${kind} policy missing.`);
    }
  }
  // Older snapshots from before durable dedupe still load; rebuild the id set from the spend ring.
  const state = parsed as EngineState;
  state.config = resolveConfig(state.config as CreateEngineOptions["config"]);
  state.priors = state.priors ? normalizePriors(state.priors) : null;
  state.promos = validatePromos(state.promos);
  if (!state.revision || !Number.isFinite(state.revision)) state.revision = 0;
  if (!state.spendIds || typeof state.spendIds !== "object") {
    state.spendIds = {};
    for (const e of state.spend) Object.defineProperty(state.spendIds, `$${e.id}`, { value: true, writable: true, enumerable: true, configurable: true });
  }
  return state;
}
