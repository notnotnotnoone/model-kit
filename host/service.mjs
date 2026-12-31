// Model Kit reference host: one owning process for the budget broker.
//
// - Serialises every mutation through a single in-process writer and persists an atomic
//   SQLite snapshot + activity event per operation (rollback on failure).
// - Polls Priors on a regular interval (and on demand), applying newer snapshots under the
//   engine's own rules while keeping the previous snapshot on failure.
// - Runs a scheduler loop that expires leases and raises stale-meter signals from nextWakeups.
// - Simulates providers and the Token Suite apps so the Flight Deck demo needs no credentials.
import * as mk from "../src/index.ts";
import { Store } from "./store.mjs";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export const DEMO_CLOCK0 = Date.parse("2026-12-31T12:00:00.000Z");
export const DEFAULT_CAP_USD = 8;
export const PRIORS_POLL_MS = 6 * HOUR;
export const PRIORS_POLL_MIN_MS = 5_000;
export const SIM_STEP_MS = 60_000;
const MAX_ADVANCE_MS = 45 * DAY;
const WINDOW_LENGTH = mk.WINDOW_LENGTH_MS;

/** Simulated compute pace of each Token Suite app, in API-list-price dollars per simulated minute. */
export const APP_PACES = Object.freeze({
  "token-build": 0.6,
  "token-solve": 1.0,
  "token-share": 0.35,
});

export const APPS = [
  { id: "token-build", name: "Token Build", paceUsdPerMin: APP_PACES["token-build"] },
  { id: "token-solve", name: "Token Solve", paceUsdPerMin: APP_PACES["token-solve"] },
  { id: "token-share", name: "Token Share", paceUsdPerMin: APP_PACES["token-share"] },
];

/** The windows the simulated plans expose. Rates and promos still come from the engine + Priors. */
export const DEMO_WINDOWS = [
  { tool: "claude", plan: "Claude Pro", window: "five_hour", kind: "session", initialUsed: 58, resetsInMs: 2 * HOUR, note: "5h share is configurable (default 14% of weekly)" },
  { tool: "claude", plan: "Claude Pro", window: "seven_day", kind: "weekly", initialUsed: 35, resetsInMs: 3 * DAY },
  { tool: "opencode", plan: "OpenCode Go", window: "go_rolling", kind: "session", initialUsed: 30, resetsInMs: 2 * HOUR },
  { tool: "opencode", plan: "OpenCode Go", window: "go_weekly", kind: "weekly", initialUsed: 42, resetsInMs: 3 * DAY },
  { tool: "opencode", plan: "OpenCode Go", window: "go_monthly", kind: "monthly", initialUsed: 22, resetsInMs: 20 * DAY },
  { tool: "google", plan: "Google AI Pro", window: "gemini-weekly", kind: "weekly", initialUsed: 20, resetsInMs: 3 * DAY },
];

const WINDOW_NAMES = new Map(DEMO_WINDOWS.map((w) => [`${w.tool}|${w.plan}|${w.window}`, w]));
const TOOLS = mk.PRIORS_TOOLS;

function iso(ms) {
  return new Date(ms).toISOString();
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function round4(n) {
  return Math.round(n * 10_000) / 10_000;
}

function shortVersion(v) {
  return typeof v === "string" && v.length > 14 ? `${v.slice(0, 12)}…` : String(v ?? "");
}

function truncate(text, n) {
  const s = String(text ?? "");
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function usd(n) {
  return `$${Number(n).toFixed(2)}`;
}

function paceFor(app) {
  return APP_PACES[app] ?? 0.5;
}

function formatDuration(ms) {
  const abs = Math.abs(ms);
  if (abs < MIN) return `${Math.round(abs / 1000)}s`;
  if (abs < HOUR) return `${Math.round(abs / MIN)} min`;
  if (abs < DAY) {
    const h = Math.floor(abs / HOUR);
    const m = Math.round((abs - h * HOUR) / MIN);
    return m ? `${h}h ${m}m` : `${h}h`;
  }
  const d = Math.floor(abs / DAY);
  const h = Math.round((abs - d * DAY) / HOUR);
  return h ? `${d}d ${h}h` : `${d}d`;
}

function requireTool(tool, label = "tool") {
  if (!TOOLS.includes(tool)) throw new Error(`Unknown ${label}: ${String(tool)}. Expected one of ${TOOLS.join(", ")}.`);
  return tool;
}

function requireString(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} must be a non-empty string.`);
  return value.trim();
}

function requirePlan(state, tool, plan) {
  const known = [
    ...DEMO_WINDOWS.map((w) => `${w.tool}|${w.plan}`),
    ...Object.values(state.trackers).map((t) => `${t.tool}|${t.plan}`),
    ...Object.values(state.leases).map((l) => `${l.tool}|${l.plan}`),
  ];
  if (!known.includes(`${tool}|${plan}`)) {
    throw new Error(`Unknown plan "${plan}" for ${tool}. The simulated world knows: ${[...new Set(known)].join(", ")}.`);
  }
  return plan;
}

function emptyPollStatus() {
  return {
    lastAttemptAt: null,
    lastPollAt: null,
    lastOk: null,
    lastStatus: null,
    lastError: null,
    lastDurationMs: null,
    lastVersion: null,
    lastDate: null,
    consecutiveFailures: 0,
    totalPolls: 0,
    okPolls: 0,
    failedPolls: 0,
  };
}

function buildFreshState(clock) {
  const state = mk.createEngine({ now: clock });
  for (const w of DEMO_WINDOWS) {
    mk.addMeterSample(
      state,
      {
        tool: w.tool,
        plan: w.plan,
        window: w.window,
        kind: w.kind,
        at: clock,
        usedPercent: w.initialUsed,
        resetsAt: clock + w.resetsInMs,
        source: "seed",
      },
      clock,
    );
  }
  return state;
}

function normalizeHidden(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error("hidden must be an array of { tool, plan, window, nominalUsd }.");
  return raw
    .map((h, i) => {
      if (!h || typeof h !== "object") throw new Error(`hidden[${i}] must be an object.`);
      const tool = requireTool(h.tool, `hidden[${i}].tool`);
      const plan = requireString(h.plan, `hidden[${i}].plan`);
      const window = requireString(h.window, `hidden[${i}].window`);
      const known = WINDOW_NAMES.get(`${tool}|${plan}|${window}`);
      if (!known) throw new Error(`hidden[${i}] targets an unknown simulated window: ${tool}|${plan}|${window}.`);
      const nominalUsd = Number(h.nominalUsd);
      if (!Number.isFinite(nominalUsd) || nominalUsd <= 0 || nominalUsd > 1_000_000_000) {
        throw new Error(`hidden[${i}].nominalUsd must be a positive finite number.`);
      }
      return { tool, plan, window, nominalUsd };
    })
    .filter((h) => h.nominalUsd > 0);
}

export class BrokerService {
  constructor(options = {}) {
    this.store = new Store(options.dbPath ?? ":memory:");
    this.dbPath = options.dbPath ?? ":memory:";
    this.bootWall = Date.now();
    this.pollEnabled = options.pollEnabled !== false;
    this.pollMs = options.pollMs ?? PRIORS_POLL_MS;
    if (!Number.isFinite(this.pollMs) || this.pollMs < 10) throw new Error("pollMs must be at least 10ms.");
    this.schedulerMs = options.schedulerMs ?? 5_000;
    if (!Number.isFinite(this.schedulerMs) || this.schedulerMs < 10) throw new Error("schedulerMs must be at least 10ms.");
    this.priorsUrl = options.priorsUrl ?? mk.PRIORS_API_URL;
    this.pollTimeoutMs = options.pollTimeoutMs ?? 20_000;
    this.fetchImpl = options.fetchImpl ?? fetch;

    this.listeners = new Set();
    this.started = false;
    this.pollTimer = null;
    this.schedulerTimer = null;
    this.pollInFlight = null;
    this.pollDueAt = null;

    const clockMeta = this.store.getMeta("deck.clockMs", null);
    const capMeta = this.store.getMeta("deck.capUsd", null);
    const modeMeta = this.store.getMeta("deck.priorsMode", "priors");
    const spendMeta = this.store.getMeta("deck.spendSeq", 0);
    this.clockMs = Number.isFinite(clockMeta) ? clockMeta : (options.clockMs ?? DEMO_CLOCK0);
    this.capUsd = Number.isFinite(capMeta) ? capMeta : DEFAULT_CAP_USD;
    this.priorsMode = modeMeta === "local" ? "local" : "priors";
    this.spendSeq = Number.isFinite(spendMeta) ? spendMeta : 0;
    this.lastPriors = this.store.getMeta("deck.lastPriors", null);
    this.pollStatus = { ...emptyPollStatus(), ...(this.store.getMeta("deck.poll", {}) ?? {}) };

    const row = this.store.readState();
    if (row) {
      this.state = mk.deserializeState(row.json);
    } else {
      this.state = mk.priorsMode === "local" ? this._localFreshState(this.clockMs) : buildFreshState(this.clockMs);
      const wallAt = Date.now();
      this.store.commit({
        json: mk.serializeState(this.state),
        revision: this.state.revision,
        wallAt,
        event: { at: this.clockMs, wallAt, type: "reset", summary: "Fresh deck created with the bundled Priors snapshot and seeded meters.", detail: null },
        meta: {
          "deck.clockMs": this.clockMs,
          "deck.capUsd": this.capUsd,
          "deck.priorsMode": this.priorsMode,
          "deck.spendSeq": 0,
        },
      });
    }

    if (options.autoStart !== false) this.start();
  }

  // ---------------------------------------------------------------- lifecycle

  start() {
    if (this.started) return;
    this.started = true;
    this.schedulerTimer = setInterval(() => {
      try {
        this.runSchedulerTick();
      } catch (err) {
        console.error("[deck] scheduler tick failed:", err?.message ?? err);
      }
    }, this.schedulerMs);
    this.schedulerTimer.unref?.();
    if (this.pollEnabled) {
      const delay = Math.min(this.pollMs, 1_000);
      this.pollDueAt = Date.now() + delay;
      this.pollTimer = setTimeout(() => this._autoPoll(), delay);
      this.pollTimer.unref?.();
    }
  }

  stop() {
    this.started = false;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.schedulerTimer) clearInterval(this.schedulerTimer);
    this.pollTimer = null;
    this.schedulerTimer = null;
  }

  async close() {
    this.stop();
    if (this.pollInFlight) {
      try {
        await this.pollInFlight;
      } catch {
        // Already recorded by the poll itself.
      }
    }
    this.listeners.clear();
    this.store.close();
  }

  onChange(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  _emit(payload) {
    for (const listener of this.listeners) {
      try {
        listener(payload);
      } catch {
        // A broken subscriber (e.g. a closed SSE response) must never affect the writer.
      }
    }
  }

  // ---------------------------------------------------------------- persistence helpers

  _commitEngine(event, meta = {}, pollRow = null) {
    const wallAt = Date.now();
    this.store.commit({
      json: mk.serializeState(this.state),
      revision: this.state.revision,
      wallAt,
      event: event
        ? {
            at: event.at ?? this.clockMs,
            wallAt,
            type: event.type,
            summary: event.summary,
            detail: event.detail === undefined || event.detail === null ? null : JSON.stringify(event.detail),
          }
        : null,
      meta,
      poll: pollRow,
    });
    if (event) this._emit({ type: "change", reason: event.type, revision: this.state.revision });
  }

  /**
   * Run a state mutation with all-or-nothing semantics: if the engine function or the SQLite
   * commit throws, the in-memory state is restored from the pre-mutation snapshot.
   */
  _mutate(type, summary, fn, opts = {}) {
    const before = mk.serializeState(this.state);
    let result;
    try {
      result = fn(this.state);
    } catch (err) {
      this.state = mk.deserializeState(before);
      throw err;
    }
    const event = opts.event ? opts.event(result) : { type, summary, detail: opts.detail === undefined ? null : opts.detail };
    const meta = typeof opts.meta === "function" ? opts.meta(result) : (opts.meta ?? {});
    try {
      this._commitEngine(event, meta, opts.pollRow ?? null);
    } catch (err) {
      this.state = mk.deserializeState(before);
      throw err;
    }
    return result;
  }

  _metaOnly(type, summary, meta = {}, detail = null, extra = {}) {
    const wallAt = Date.now();
    this.store.commitMeta({
      meta,
      event: { at: extra.at ?? this.clockMs, wallAt, type, summary, detail: detail === null ? null : JSON.stringify(detail) },
      poll: extra.poll ?? null,
    });
    this._emit({ type: "change", reason: type });
  }

  _localFreshState(clock) {
    const state = mk.createEngine({ priors: null, now: clock });
    for (const w of DEMO_WINDOWS) {
      mk.addMeterSample(
        state,
        { tool: w.tool, plan: w.plan, window: w.window, kind: w.kind, at: clock, usedPercent: w.initialUsed, resetsAt: clock + w.resetsInMs, source: "seed" },
        clock,
      );
    }
    return state;
  }

  // ---------------------------------------------------------------- host controls

  now() {
    return this.clockMs;
  }

  setCap(capUsdRaw) {
    const capUsd = Number(capUsdRaw);
    if (!Number.isFinite(capUsd) || capUsd < 0 || capUsd > 1_000_000) throw new Error("capUsd must be a finite dollar amount between $0 and $1,000,000.");
    this.capUsd = round2(capUsd);
    this._metaOnly("cap", `Dollar cap set to ${usd(this.capUsd)} (one canonical cap; every slider is derived from it).`, { "deck.capUsd": this.capUsd }, { capUsd: this.capUsd });
    return { capUsd: this.capUsd };
  }

  reset() {
    const clock = DEMO_CLOCK0;
    this.clockMs = clock;
    this.capUsd = DEFAULT_CAP_USD;
    this.priorsMode = "priors";
    this.spendSeq = 0;
    this.lastPriors = null;
    this.state = buildFreshState(clock);
    const totals = this.pollStatus;
    this.pollStatus = { ...emptyPollStatus(), totalPolls: totals.totalPolls ?? 0, okPolls: totals.okPolls ?? 0, failedPolls: totals.failedPolls ?? 0 };
    this.store.clearHistory();
    const wallAt = Date.now();
    this.store.commit({
      json: mk.serializeState(this.state),
      revision: this.state.revision,
      wallAt,
      event: {
        at: clock,
        wallAt,
        type: "reset",
        summary: "Deck reset: fresh engine, bundled Priors snapshot, seeded meters, $8 cap, clock at 2026-12-31 12:00 UTC.",
        detail: null,
      },
      meta: {
        "deck.clockMs": clock,
        "deck.capUsd": this.capUsd,
        "deck.priorsMode": "priors",
        "deck.spendSeq": 0,
        "deck.lastPriors": null,
        "deck.poll": this.pollStatus,
      },
    });
    this._emit({ type: "change", reason: "reset", revision: this.state.revision });
    return { ok: true, clock: clock, iso: iso(clock) };
  }

  // ---------------------------------------------------------------- engine operations

  addMeterSample(body = {}) {
    const tool = requireTool(body.tool);
    const plan = requireString(body.plan, "plan");
    const window = requireString(body.window, "window");
    const kind = body.kind ?? WINDOW_NAMES.get(`${tool}|${plan}|${window}`)?.kind;
    const sample = {
      tool,
      plan,
      window,
      kind,
      at: body.at === undefined ? this.clockMs : Number(body.at),
      usedPercent: Number(body.usedPercent),
      resetsAt: body.resetsAt === undefined || body.resetsAt === null ? null : Number(body.resetsAt),
      ...(body.source ? { source: String(body.source) } : { source: "host" }),
    };
    return this._mutate("meter", "", (state) => mk.addMeterSample(state, sample, this.clockMs), {
      event: (r) => ({
        type: "meter",
        summary: `Meter ${plan} · ${window} at ${sample.usedPercent}% (${r.kind}${r.deltaPoints ? `, +${r.deltaPoints.toFixed(2)} pts` : ""})`,
        detail: { sample, result: { kind: r.kind, deltaPoints: r.deltaPoints, reason: r.reason ?? null, signals: r.signals.map((s) => s.id) } },
      }),
    });
  }

  recordSpend(body = {}) {
    const explicitId = typeof body.id === "string" && body.id.trim() ? body.id.trim() : null;
    const input = {
      id: explicitId ?? `manual-${this.clockMs}-${this.spendSeq}`,
      at: body.at === undefined ? this.clockMs : Number(body.at),
      app: String(body.app ?? ""),
      runId: String(body.runId ?? ""),
      tool: body.tool,
      plan: String(body.plan ?? ""),
      usd: Number(body.usd),
      ...(body.leaseId ? { leaseId: String(body.leaseId) } : {}),
      ...(body.model ? { model: String(body.model) } : {}),
    };
    const seqAfter = explicitId ? this.spendSeq : this.spendSeq + 1;
    const result = this._mutate("spend", "", (state) => mk.recordSpend(state, input), {
      event: (r) => ({
        type: "spend",
        summary: `Spend ${usd(input.usd)} · ${input.app} ${input.runId} on ${input.plan}${r.event.leaseId ? ` → ${r.event.leaseId}` : " (unleased)"}`,
        detail: { event: r.event, leaseFound: r.leaseFound, remainingUsd: r.remainingUsd, overCap: r.overCap },
      }),
      meta: explicitId ? {} : { "deck.spendSeq": seqAfter },
    });
    if (!explicitId) this.spendSeq = seqAfter;
    return result;
  }

  _leaseRequest(body) {
    const tool = requireTool(body.tool);
    const plan = requireString(body.plan, "plan");
    const request = {
      ...(body.id ? { id: requireString(body.id, "id") } : {}),
      runId: String(body.runId ?? ""),
      app: String(body.app ?? ""),
      tool,
      plan,
      capUsd: Number(body.capUsd),
      ...(body.ttlMs !== undefined && body.ttlMs !== null ? { ttlMs: Number(body.ttlMs) } : {}),
    };
    if (!request.runId.trim()) throw new Error("A lease needs a runId.");
    if (!request.app.trim()) throw new Error("A lease needs an app.");
    if (!Number.isFinite(request.capUsd) || request.capUsd <= 0) throw new Error("A lease cap must be a positive dollar amount.");
    return request;
  }

  admitLease(body = {}) {
    const request = this._leaseRequest(body);
    return this._mutate("admit", "", (state) => mk.admitLease(state, request, this.clockMs), {
      event: (r) => ({
        type: "admit",
        summary: `Admit ${request.app} ${request.runId} ${usd(request.capUsd)} on ${request.plan} → ${r.verdict}${r.leaseId ? ` (${r.leaseId})` : ""}`,
        detail: { request, result: { verdict: r.verdict, admitted: r.admitted, leaseId: r.leaseId ?? null, reasons: r.reasons, waitUntil: r.waitUntil ?? null, maxCapUsd: r.maxCapUsd ?? null, bindingWindow: r.bindingWindow ?? null } },
      }),
    });
  }

  evaluateLease(leaseId) {
    const id = requireString(leaseId, "leaseId");
    return this._mutate("evaluate", "", (state) => mk.evaluateLease(state, id, this.clockMs), {
      event: (r) => ({
        type: "evaluate",
        summary: `Evaluate ${id} → ${r.verdict}${r.reasons[0] ? `: ${truncate(r.reasons[0], 120)}` : ""}`,
        detail: r,
      }),
    });
  }

  switchLease(leaseId, body = {}) {
    const from = requireString(leaseId, "leaseId");
    const request = this._leaseRequest(body);
    return this._mutate("switch", "", (state) => mk.switchLease(state, from, request, this.clockMs), {
      event: (r) => ({
        type: "switch",
        summary: r.switched
          ? `Switch ${from} → ${request.plan} ${usd(request.capUsd)}: switched to ${r.admission.leaseId}; released ${r.releasedLeaseId}`
          : `Switch ${from} → ${request.plan} ${usd(request.capUsd)}: not switched — ${truncate(r.reasons[0] ?? "denied", 110)}`,
        detail: { from, request, result: r },
      }),
    });
  }

  renewLease(leaseId, ttlMs) {
    const id = requireString(leaseId, "leaseId");
    return this._mutate("renew", "", (state) => mk.renewLease(state, id, this.clockMs, ttlMs === undefined ? state.config.leaseTtlMs : Number(ttlMs)), {
      event: (r) => ({
        type: "renew",
        summary: r ? `Renew ${id} → expires ${iso(r.expiresAt).slice(0, 16).replace("T", " ")} UTC` : `Renew ${id} → not renewable (already expired or released)`,
        detail: { leaseId: id, renewed: Boolean(r), expiresAt: r?.expiresAt ?? null },
      }),
    });
  }

  releaseLease(leaseId) {
    const id = requireString(leaseId, "leaseId");
    return this._mutate("release", "", (state) => {
      const lease = mk.releaseLease(state, id, this.clockMs);
      if (!lease) throw new Error(`Unknown lease ${id}.`);
      return lease;
    }, {
      event: (r) => ({
        type: "release",
        summary: `Release ${id} → ${r.status}${r.status === "active" ? " (already inactive)" : ""}`,
        detail: { leaseId: id, status: r.status },
      }),
    });
  }

  acknowledgeSignal(signalId) {
    const id = requireString(signalId, "signalId");
    return this._mutate("signal-ack", "", (state) => {
      const signal = mk.acknowledgeSignal(state, id, this.clockMs);
      if (!signal) throw new Error(`Unknown signal ${id}.`);
      return signal;
    }, {
      event: (r) => ({ type: "signal-ack", summary: `Acknowledged signal: ${r.title}`, detail: { signalId: id } }),
    });
  }

  resolveSignal(signalId) {
    const id = requireString(signalId, "signalId");
    return this._mutate("signal-resolve", "", (state) => {
      const signal = mk.resolveSignal(state, id, this.clockMs);
      if (!signal) throw new Error(`Unknown signal ${id}.`);
      return signal;
    }, {
      event: (r) => ({ type: "signal-resolve", summary: `Resolved signal: ${r.title}`, detail: { signalId: id } }),
    });
  }

  investigate(body = {}) {
    const tool = requireTool(body.tool);
    const plan = requireString(body.plan, "plan");
    const window = body.window ? String(body.window) : null;
    const packet = mk.buildEvidencePacket(this.state, tool, plan, window, this.clockMs);
    return {
      packet,
      prompt: mk.buildInvestigationPrompt(packet),
      title: mk.investigationTitle(packet),
      generatedAt: this.clockMs,
    };
  }

  applyVerdict(body = {}) {
    if (body.confirm !== true) throw new Error("A verdict must be explicitly confirmed by the user (confirm: true) before it is applied.");
    const tool = requireTool(body.tool);
    const plan = requireString(body.plan, "plan");
    const window = body.window ? String(body.window) : null;
    const verdict = body.text !== undefined ? mk.parseInvestigationVerdict(String(body.text)) : body.verdict;
    if (!verdict) {
      throw new Error("Could not parse a verdict. Expected JSON with a verdict field (promo | limit-change | meter | normal | unknown).");
    }
    const target = { tool, plan, window, now: this.clockMs };
    const result = this._mutate("verdict", "", (state) => mk.applyInvestigationVerdict(state, verdict, target), {
      event: (r) => ({
        type: "verdict",
        summary: `Verdict applied (${verdict.verdict}) for ${plan}${window ? ` · ${window}` : ""}: ${r.notes.join(" ")}`,
        detail: { verdict, target, notes: r.notes, promosAdded: r.promosAdded.length, rateApplied: r.rateApplied },
      }),
    });
    return {
      verdict: verdict.verdict,
      notes: result.notes,
      promosAdded: result.promosAdded,
      rateApplied: result.rateApplied,
    };
  }

  // ---------------------------------------------------------------- Priors lifecycle

  /**
   * Switch between Priors-primary and the local-only backup estimator. The latest Priors
   * snapshot is always kept so switching back is immediate and dated promos are restored.
   */
  setPriorsMode(mode) {
    if (mode !== "priors" && mode !== "local") throw new Error("mode must be 'priors' or 'local'.");
    if (mode === this.priorsMode) return { mode, unchanged: true };
    if (mode === "local") {
      const stash = this.state.priors ?? this.lastPriors;
      this._mutate("priors-mode", "", (state) => {
        state.priors = null;
        state.promos = [{ ...mk.HOLIDAY_PROMO }];
        mk.seedPublishedRates(state, this.clockMs);
        mk.repricePromos(state, this.clockMs);
      }, {
        event: () => ({
          type: "priors-mode",
          summary: "Priors switched off: the local backup estimator, seeded published rates and the local promo fallback now price every limit.",
          detail: { mode: "local", seeded: mk.PUBLISHED_WINDOWS?.length ?? null },
        }),
        meta: { "deck.priorsMode": "local", ...(stash ? { "deck.lastPriors": stash } : {}) },
      });
      if (stash) this.lastPriors = stash;
      this.priorsMode = "local";
    } else {
      const data = this.lastPriors ?? this.state.priors ?? mk.PRIORS_SNAPSHOT;
      this._mutate("priors-mode", "", (state) => mk.applyPriorsSnapshot(state, data, this.clockMs), {
        event: () => ({
          type: "priors-mode",
          summary: `Priors switched back on: snapshot ${data.date} (v ${shortVersion(data.version)}) is primary again and dated promos are repriced.`,
          detail: { mode: "priors", date: data.date, version: data.version },
        }),
        meta: { "deck.priorsMode": "priors" },
      });
      this.priorsMode = "priors";
    }
    return { mode, unchanged: false };
  }

  _autoPoll() {
    this.pollPriorsNow()
      .catch(() => {})
      .finally(() => {
        if (!this.started) return;
        this.pollDueAt = Date.now() + this.pollMs;
        this.pollTimer = setTimeout(() => this._autoPoll(), this.pollMs);
        this.pollTimer.unref?.();
        this._emit({ type: "change", reason: "priors-schedule" });
      });
  }

  /** Poll Priors once. Concurrent callers share the in-flight request. */
  pollPriorsNow() {
    if (this.pollInFlight) return this.pollInFlight;
    this.pollInFlight = this._doPoll().finally(() => {
      this.pollInFlight = null;
    });
    return this.pollInFlight;
  }

  async _doPoll() {
    const startedWall = Date.now();
    const prev = this.pollStatus;
    let data;
    try {
      data = await mk.fetchPriors({ url: this.priorsUrl, timeoutMs: this.pollTimeoutMs, fetchImpl: this.fetchImpl });
    } catch (err) {
      const durationMs = Date.now() - startedWall;
      const message = err?.message ? String(err.message) : String(err);
      const status = {
        ...prev,
        lastAttemptAt: startedWall,
        lastOk: false,
        lastStatus: "failed",
        lastError: message,
        lastDurationMs: durationMs,
        consecutiveFailures: (prev.consecutiveFailures ?? 0) + 1,
        totalPolls: (prev.totalPolls ?? 0) + 1,
        failedPolls: (prev.failedPolls ?? 0) + 1,
      };
      this.pollStatus = status;
      const poll = { at: startedWall, ok: false, status: "failed", version: null, date: null, error: message, durationMs };
      this.store.commitMeta({ meta: { "deck.poll": status }, poll });
      this._emit({ type: "change", reason: "priors-poll-failed" });
      return { ok: false, status: "failed", error: message, durationMs };
    }

    const durationMs = Date.now() - startedWall;
    const current = this.state.priors;
    const sameAsCurrent =
      Boolean(current) &&
      current.version === data.version &&
      current.date === data.date &&
      JSON.stringify(mk.priorsPromos(current)) === JSON.stringify(mk.priorsPromos(data));

    let status = "unchanged";
    if (this.priorsMode === "local") status = "stored";
    else if (!sameAsCurrent) status = "updated";

    const nextStatus = {
      ...prev,
      lastAttemptAt: startedWall,
      lastPollAt: Date.now(),
      lastOk: true,
      lastStatus: status,
      lastError: null,
      lastDurationMs: durationMs,
      lastVersion: data.version,
      lastDate: data.date,
      consecutiveFailures: 0,
      totalPolls: (prev.totalPolls ?? 0) + 1,
      okPolls: (prev.okPolls ?? 0) + 1,
    };
    const poll = { at: startedWall, ok: true, status, version: data.version, date: data.date, error: null, durationMs };
    const meta = { "deck.lastPriors": data, "deck.poll": nextStatus };

    if (status === "updated") {
      this._mutate("priors-applied", "", (state) => mk.applyPriorsSnapshot(state, data, this.clockMs), {
        event: (r) => ({
          type: "priors-applied",
          summary: `Priors poll: snapshot ${data.date} (v ${shortVersion(data.version)}) applied — ${mk.priorsPromos(data).length} promotion(s) in the registry.`,
          detail: { date: data.date, version: data.version, promotions: data.promotions.map((p) => `${p.id} ${p.plan} x${p.multiple}`), reps: r?.revision ?? this.state.revision },
        }),
        meta,
        pollRow: poll,
      });
    } else {
      this.store.commitMeta({ meta, poll });
      if (status === "stored") {
        // The polled snapshot is cached for the next time Priors is switched on.
      }
    }
    this.lastPriors = data;
    this.pollStatus = nextStatus;
    this._emit({ type: "change", reason: "priors-poll", status });

    return {
      ok: true,
      status,
      date: data.date,
      version: data.version,
      promotions: data.promotions.length,
      durationMs,
    };
  }

  // ---------------------------------------------------------------- scheduler

  /**
   * Run one scheduler pass: expire leases and raise stale-meter signals. Only writes when
   * there is something to record, so a 5-second loop does not spam the activity log.
   */
  runSchedulerTick() {
    const now = this.clockMs;
    const hasExpiring = Object.values(this.state.leases).some((l) => l.status === "active" && l.expiresAt <= now);
    const pendingStale = mk.staleMeterSignals(this.state, now).filter(
      (sig) => !this.state.signals.some((s) => s.kind === "stale-meter" && s.key === sig.key && s.evidence?.sampleAt === sig.evidence?.sampleAt),
    );
    if (!hasExpiring && !pendingStale.length) return { expired: [], stale: [] };
    return this._mutate("scheduler", "", (state) => ({ expired: mk.expireLeases(state, now), stale: mk.scanForStaleMeters(state, now) }), {
      event: (r) => ({
        type: "scheduler",
        summary: `Scheduler: ${[r.expired.length ? `${r.expired.length} lease(s) expired` : "", r.stale.length ? `${r.stale.length} stale meter(s)` : ""].filter(Boolean).join(" · ")}`,
        detail: { expired: r.expired, stale: r.stale.map((s) => s.title) },
      }),
    });
  }

  // ---------------------------------------------------------------- simulation clock

  _knownWindows(state) {
    const seen = new Map();
    for (const w of DEMO_WINDOWS) seen.set(`${w.tool}|${w.plan}|${w.window}`, { tool: w.tool, plan: w.plan, window: w.window, kind: w.kind });
    for (const tracker of Object.values(state.trackers)) {
      const key = `${tracker.tool}|${tracker.plan}|${tracker.window}`;
      if (!seen.has(key)) seen.set(key, { tool: tracker.tool, plan: tracker.plan, window: tracker.window, kind: tracker.kind });
    }
    return [...seen.values()];
  }

  /** The normal $/point at which the simulated provider counts usage for a window. */
  _simNormalRate(state, tool, plan, window) {
    const match = mk.priorsPlanMatch(state.priors, tool, plan, window, state.config.claudeSessionShareOfWeekly);
    if (match && match.normalRate > 0) return match.normalRate;
    const epoch = mk.currentEpoch(state, mk.rateKey(tool, plan, window));
    if (epoch && epoch.normalRate > 0) return epoch.normalRate;
    const published = mk.publishedNormalRate(tool, plan, window);
    return published && published > 0 ? published : null;
  }

  /**
   * Emit one fresh meter reading per window at `at`. Meter growth equals pending tracked spend
   * (in normal-rate dollars) divided by the window's normal rate, plus optional hidden usage.
   * Windows whose resetsAt passed are reset first, so a post-reset reading is always explicit.
   */
  _emitSamplesAt(state, at, hidden) {
    const hiddenByKey = new Map();
    for (const h of hidden ?? []) {
      const mult = mk.activeMultiplier(state.promos, mk.TOOL_COMPANY[h.tool], at);
      const key = `${h.tool}|${h.plan}|${h.window}`;
      hiddenByKey.set(key, (hiddenByKey.get(key) ?? 0) + h.nominalUsd / Math.max(mult, 1e-9));
    }
    const pendingBefore = new Map();
    for (const w of this._knownWindows(state)) {
      const key = mk.rateKey(w.tool, w.plan, w.window);
      const tracker = state.trackers[key] ?? null;
      const prev = mk.latestSampleForWindow(state, w.tool, w.plan, w.window, at) ?? tracker?.prev ?? null;
      const kind = tracker?.kind ?? w.kind;
      const length = WINDOW_LENGTH[kind];
      const rate = this._simNormalRate(state, w.tool, w.plan, w.window);
      const trackedNorm = tracker ? tracker.pending.normalizedUsd : 0;
      const hiddenNorm = hiddenByKey.get(`${w.tool}|${w.plan}|${w.window}`) ?? 0;
      const growth = rate && rate > 0 ? (trackedNorm + hiddenNorm) / rate : 0;

      let resetsAt = prev?.resetsAt ?? at + length;
      let crossed = false;
      let guard = 0;
      while (resetsAt !== null && resetsAt <= at && guard++ < 200_000) {
        resetsAt += length;
        crossed = true;
      }
      const base = !prev || crossed ? 0 : prev.usedPercent;
      const usedPercent = Math.min(100, round4(base + growth));
      mk.addMeterSample(
        state,
        { tool: w.tool, plan: w.plan, window: w.window, kind, at, usedPercent, resetsAt, source: "sim" },
        at,
      );
      pendingBefore.set(key, trackedNorm);
    }
  }

  _advanceInState(state, fromNow, toNow, hidden, ctx) {
    const spendLog = [];
    const totalMs = toNow - fromNow;
    let cursor = fromNow;
    let guard = 0;
    while (cursor < toNow) {
      if (++guard > 100_000) throw new Error("Simulation exceeded the step limit.");
      let continuing = [];
      try {
        continuing = mk.activeLeases(state, cursor).filter((l) => mk.evaluateLease(state, l.id, cursor).verdict === "continue");
      } catch {
        continuing = [];
      }
      const stepEnd = continuing.length ? Math.min(toNow, cursor + SIM_STEP_MS) : toNow;
      const stepMs = stepEnd - cursor;
      const minutes = stepMs / MIN;
      // Hidden usage (e.g. another device) is spread evenly across the simulated interval.
      const hiddenForStep = hidden.length ? hidden.map((h) => ({ ...h, nominalUsd: h.nominalUsd * (stepMs / totalMs) })) : [];
      for (const lease of continuing) {
        const remaining = Math.max(0, lease.capUsd - lease.spentUsd);
        if (remaining < 0.005) continue;
        const raw = paceFor(lease.app) * minutes;
        const amount = raw >= remaining - 1e-9 ? round2(remaining) : Math.floor(raw * 100) / 100;
        if (!(amount > 0)) continue;
        mk.recordSpend(state, {
          id: `sim-${stepEnd}-${lease.id}-${ctx.spendSeq++}`,
          at: stepEnd,
          app: lease.app,
          runId: lease.runId,
          leaseId: lease.id,
          tool: lease.tool,
          plan: lease.plan,
          usd: amount,
        });
        spendLog.push({ leaseId: lease.id, app: lease.app, runId: lease.runId, tool: lease.tool, plan: lease.plan, usd: amount, at: stepEnd });
      }
      this._emitSamplesAt(state, stepEnd, hiddenForStep);
      cursor = stepEnd;
    }
    const expired = mk.expireLeases(state, toNow);
    return { spendLog, expired };
  }

  /**
   * Advance the simulated clock. While an app holds a "continue" lease it spends at its pace
   * each minute, the lease is charged first and meters tick from that spend. With no runnable
   * lease the clock jumps straight to the target, refreshing every meter at the new time (with
   * explicit resets). `hidden` adds usage the tracked apps did not report.
   */
  advance(body = {}) {
    const ms = body.ms !== undefined ? Number(body.ms) : Number(body.minutes) * MIN;
    if (!Number.isFinite(ms) || ms <= 0) throw new Error("advance needs positive minutes (or ms).");
    if (ms > MAX_ADVANCE_MS) throw new Error("advance is limited to 45 days per call.");
    const hidden = normalizeHidden(body.hidden);
    const fromNow = this.clockMs;
    const toNow = fromNow + ms;
    const ctx = { spendSeq: this.spendSeq };
    const result = this._mutate("advance", "", (state) => this._advanceInState(state, fromNow, toNow, hidden, ctx), {
      event: (r) => {
        const totalUsd = round2(r.spendLog.reduce((sum, s) => sum + s.usd, 0));
        const hiddenUsd = round2(hidden.reduce((sum, h) => sum + h.nominalUsd, 0));
        const spent = [...new Set(r.spendLog.map((s) => `${s.app} ${usd(sumOf(r.spendLog, s))}`))]
        return {
          type: "advance",
          summary: `Advanced ${formatDuration(ms)} to ${iso(toNow).slice(0, 16).replace("T", " ")} UTC` +
            (totalUsd > 0 ? ` · ${usd(totalUsd)} spent by tracked apps` : "") +
            (hiddenUsd > 0 ? ` · ${usd(hiddenUsd)} usage from outside the tracked apps` : ""),
          detail: { from: fromNow, to: toNow, totalUsd, hiddenUsd, spend: r.spendLog, expired: r.expired, byApp: spent },
        };
      },
      meta: { "deck.clockMs": toNow, "deck.spendSeq": ctx.spendSeq },
    });
    this.clockMs = toNow;
    this.spendSeq = ctx.spendSeq;
    return { from: fromNow, to: toNow, ms, ...result };
  }

  setClock(body = {}) {
    const at = Number(body.at);
    if (!Number.isFinite(at) || at <= 0) throw new Error("at must be a finite epoch-millisecond timestamp.");
    if (at === this.clockMs) return { clock: this.clockMs, unchanged: true };
    const from = this.clockMs;
    this.clockMs = at;
    this._metaOnly("clock", `Clock set to ${iso(at).slice(0, 16).replace("T", " ")} UTC (was ${iso(from).slice(0, 16).replace("T", " ")} UTC).`, { "deck.clockMs": at }, { from, to: at });
    const tick = this.runSchedulerTick();
    return { clock: at, from, scheduler: tick };
  }

  // ---------------------------------------------------------------- state transfer

  exportState() {
    const json = mk.serializeState(this.state);
    return { json, revision: this.state.revision, bytes: json.length, exportedAt: this.clockMs, clock: this.clockMs, capUsd: this.capUsd, priorsMode: this.priorsMode };
  }

  importState(body = {}) {
    if (typeof body.json !== "string" || !body.json.trim()) throw new Error("Import needs the serialized state JSON.");
    const next = mk.deserializeState(body.json);
    // The engine JSON carries no host clock, so align the simulated clock with the newest
    // timestamp inside the imported world (samples, signals, lease edges). A caller may override.
    const stamps = [
      ...next.samples.map((s) => s.at),
      ...next.signals.map((s) => s.at),
      ...next.spend.map((s) => s.at),
      ...Object.values(next.leases).map((l) => l.createdAt),
    ].filter((n) => Number.isFinite(n));
    const inferredClock = stamps.length ? Math.max(...stamps) : this.clockMs;
    const requestedClock = Number(body.clock);
    const newClock = Number.isFinite(requestedClock) && requestedClock > 0 ? requestedClock : inferredClock;
    const before = this.state;
    const beforeClock = this.clockMs;
    this.state = next;
    try {
      this._commitEngine(
        {
          type: "import",
          summary: `State imported: revision ${next.revision}, ${Object.keys(next.leases).length} lease(s), ${next.signals.length} signal(s), ${next.spend.length} spend event(s); clock aligned to ${iso(newClock).slice(0, 16).replace("T", " ")} UTC.`,
          detail: { revision: next.revision, priors: Boolean(next.priors), clock: newClock },
        },
        { "deck.clockMs": newClock },
      );
    } catch (err) {
      this.state = before;
      throw err;
    }
    this.clockMs = newClock;
    if (newClock !== beforeClock) this._emit({ type: "change", reason: "clock" });
    return { ok: true, revision: next.revision, clock: newClock };
  }

  // ---------------------------------------------------------------- read views

  _planViews(now, capUsd) {
    const groups = new Map();
    const ensure = (tool, plan) => {
      const key = `${tool}|${plan}`;
      if (!groups.has(key)) groups.set(key, { key, tool, plan, company: mk.TOOL_COMPANY[tool] ?? tool, windows: [], seen: new Set() });
      return groups.get(key);
    };
    for (const w of DEMO_WINDOWS) {
      const group = ensure(w.tool, w.plan);
      group.windows.push({ tool: w.tool, plan: w.plan, window: w.window, kind: w.kind });
      group.seen.add(w.window);
    }
    for (const tracker of Object.values(this.state.trackers)) {
      const group = ensure(tracker.tool, tracker.plan);
      if (!group.seen.has(tracker.window)) {
        group.windows.push({ tool: tracker.tool, plan: tracker.plan, window: tracker.window, kind: tracker.kind });
        group.seen.add(tracker.window);
      }
    }

    const out = [];
    for (const group of groups.values()) {
      const { tool, plan } = group;
      const ceiling = mk.planCeiling(this.state, tool, plan, now);
      const windows = group.windows.map((w) => {
        const key = mk.rateKey(tool, plan, w.window);
        const estimate = mk.estimateRate(this.state, tool, plan, w.window, now);
        let view = null;
        try {
          view = mk.budgetView(this.state, tool, plan, w.window, capUsd, now);
        } catch {
          view = null;
        }
        const latest = mk.latestSampleForWindow(this.state, tool, plan, w.window, now);
        const tracker = this.state.trackers[key] ?? null;
        const epoch = mk.currentEpoch(this.state, key);
        const chunk = tracker?.chunk ?? null;
        const ceilingWindow = ceiling.windows.find((cw) => cw.window === w.window) ?? null;
        return {
          tool,
          plan,
          company: group.company,
          window: w.window,
          kind: w.kind,
          kindLabel: mk.KIND_LABEL[w.kind] ?? w.kind,
          note: w.note ?? null,
          rate: {
            effectiveRate: estimate.effectiveRate,
            normalRate: estimate.normalRate,
            reservationRate: estimate.reservationRate,
            effectiveLow: estimate.effectiveLow,
            effectiveHigh: estimate.effectiveHigh,
            promoMultiplier: estimate.promoMultiplier,
            source: estimate.source,
            confidence: estimate.confidence,
            stale: estimate.stale,
            changing: estimate.changing,
            points: estimate.points,
            observations: estimate.observations,
            note: estimate.note ?? null,
          },
          capView: view
            ? {
                percent: view.percent,
                points: view.points,
                mixed: view.mixed,
                extraWindows: view.extraWindows,
                remainderPercent: view.remainderPercent,
                mixedLabel: view.percent === null ? null : mk.formatMixedPercent(view.percent, 1),
              }
            : null,
          meter: latest
            ? {
                usedPercent: latest.usedPercent,
                at: latest.at,
                atIso: iso(latest.at),
                resetsAt: latest.resetsAt,
                resetsAtIso: latest.resetsAt === null ? null : iso(latest.resetsAt),
                stale: mk.isMeterStale(this.state, latest, now),
                ageMs: now - latest.at,
              }
            : null,
          chunk: chunk
            ? {
                points: round4(chunk.points),
                nominalUsd: round4(chunk.nominalUsd),
                normalizedUsd: round4(chunk.normalizedUsd),
                contaminated: chunk.contaminated,
                events: chunk.events,
                rate: chunk.points > 0 ? round4(chunk.normalizedUsd / chunk.points) : null,
              }
            : null,
          localEpoch: epoch
            ? {
                source: epoch.source,
                normalRate: epoch.normalRate,
                version: epoch.version,
                observations: epoch.observations.length,
                pending: epoch.pending.length,
                closed: epoch.closedAt !== undefined,
              }
            : null,
          ceilingWindow,
        };
      });

      out.push({
        key: group.key,
        tool,
        company: group.company,
        plan,
        windows,
        ceiling: {
          usd: ceiling.usd,
          bindingWindow: ceiling.bindingWindow,
          bindingKind: ceiling.bindingKind,
          unknownWindows: ceiling.unknownWindows,
          reason: ceiling.reason ?? null,
          session: ceiling.session,
          sessionLabel: ceiling.session ? mk.formatMixedPercent(ceiling.session.totalPercent, 1) : null,
        },
      });
    }
    return out;
  }

  _pollView() {
    const status = this.pollStatus;
    const wallNow = Date.now();
    return {
      enabled: this.pollEnabled,
      intervalMs: this.pollMs,
      nextPollAt: this.pollEnabled && this.pollDueAt !== null ? this.pollDueAt : null,
      msToNextPoll: this.pollEnabled && this.pollDueAt !== null ? Math.max(0, this.pollDueAt - wallNow) : null,
      wallNow,
      ...status,
    };
  }

  health() {
    return {
      ok: true,
      service: "model-kit-flight-deck",
      version: "0.2.0",
      uptimeMs: Date.now() - this.bootWall,
      wallNow: Date.now(),
      clock: { now: this.clockMs, iso: iso(this.clockMs) },
      revision: this.state.revision,
      priors: {
        mode: this.priorsMode,
        pollEnabled: this.pollEnabled,
        intervalMs: this.pollMs,
        nextPollAt: this.pollEnabled ? this.pollDueAt : null,
        lastOk: this.pollStatus.lastOk,
        lastStatus: this.pollStatus.lastStatus,
        lastPollAt: this.pollStatus.lastPollAt,
        consecutiveFailures: this.pollStatus.consecutiveFailures,
      },
    };
  }

  snapshot() {
    const state = this.state;
    const now = this.clockMs;
    const capUsd = this.capUsd;
    const plans = this._planViews(now, capUsd);

    const leases = Object.values(state.leases)
      .sort((a, b) => (a.status === "active" ? 0 : 1) - (b.status === "active" ? 0 : 1) || b.createdAt - a.createdAt || a.id.localeCompare(b.id))
      .map((lease) => {
        let evaluation = null;
        try {
          const ev = mk.evaluateLease(state, lease.id, now);
          evaluation = { ...ev, waitUntilIso: ev.waitUntil ? iso(ev.waitUntil) : null };
        } catch {
          evaluation = null;
        }
        return {
          ...lease,
          createdAtIso: iso(lease.createdAt),
          expiresAtIso: iso(lease.expiresAt),
          expiresInMs: lease.expiresAt - now,
          paceUsdPerMin: paceFor(lease.app),
          evaluation,
        };
      });

    const signalsNewestFirst = [...state.signals].reverse();
    const signals = signalsNewestFirst.slice(0, 150).map((s) => ({ ...s, atIso: iso(s.at) }));
    const openSignals = state.signals.filter((s) => s.resolvedAt === undefined);
    const openWarnings = openSignals.filter((s) => s.severity !== "info");

    let wakeups = [];
    try {
      wakeups = mk.nextWakeups(state, now, 18).map((w) => ({ ...w, atIso: iso(w.at), inMs: w.at - now, inLabel: formatDuration(w.at - now) }));
    } catch {
      wakeups = [];
    }

    const promos = state.promos.map((p) => ({
      ...p,
      active: mk.isPromoActive(p, now),
      startsAt: mk.promoStart(p),
      endsAt: mk.promoEnd(p),
    }));
    const activePromos = promos.filter((p) => p.active);
    const nextPromoEdge = promos
      .flatMap((p) => [p.startsAt > now ? { at: p.startsAt, kind: "starts", id: p.id, company: p.company, times: p.times } : null, p.endsAt > now ? { at: p.endsAt, kind: "ends", id: p.id, company: p.company, times: p.times } : null])
      .filter(Boolean)
      .sort((a, b) => a.at - b.at)[0] ?? null;

    return {
      product: "model-kit-flight-deck",
      clock: { now, iso: iso(now), wallNow: Date.now() },
      revision: state.revision,
      seq: state.seq,
      capUsd,
      priors: {
        mode: this.priorsMode,
        poll: this._pollView(),
        current: state.priors
          ? {
              date: state.priors.date,
              version: state.priors.version,
              versionShort: shortVersion(state.priors.version),
              companies: state.priors.companies.length,
              promotions: state.priors.promotions.length,
              page: state.priors.page ?? null,
            }
          : null,
        lastPriors: this.lastPriors
          ? { date: this.lastPriors.date, version: this.lastPriors.version, versionShort: shortVersion(this.lastPriors.version), promotions: this.lastPriors.promotions.length }
          : null,
        polls: this.store.recentPolls(10),
      },
      plans,
      leases,
      signals,
      signalStats: {
        total: state.signals.length,
        open: openSignals.length,
        openWarnings: openWarnings.length,
        openCritical: openSignals.filter((s) => s.severity === "critical").length,
      },
      promos,
      activePromos,
      nextPromoEdge: nextPromoEdge ? { ...nextPromoEdge, atIso: iso(nextPromoEdge.at) } : null,
      wakeups,
      activity: this.store.recentEvents(70),
      apps: APPS,
      windows: DEMO_WINDOWS.map((w) => ({ tool: w.tool, plan: w.plan, window: w.window, kind: w.kind, initialUsed: w.initialUsed })),
      assumptions: {
        claudeSessionShareOfWeekly: state.config.claudeSessionShareOfWeekly,
        safetyMarginPoints: state.config.safetyMarginPoints,
        staleMeterMs: state.config.staleMeterMs,
        leaseTtlMs: state.config.leaseTtlMs,
        inconsistencyTolerance: state.config.inconsistencyTolerance,
        priorUncertaintyRatio: state.config.priorUncertaintyRatio,
        changeTolerance: state.config.changeTolerance,
        changeConfirmations: state.config.changeConfirmations,
        simStepMs: SIM_STEP_MS,
        priorsPollDefaultMs: PRIORS_POLL_MS,
      },
      stateInfo: {
        samples: state.samples.length,
        spendEvents: state.spend.length,
        trackers: Object.keys(state.trackers).length,
        epochs: Object.values(state.epochs).flat().length,
        leases: Object.keys(state.leases).length,
        signals: state.signals.length,
        priors: Boolean(state.priors),
      },
    };
  }
}

function sumOf(list, match) {
  return list.filter((s) => s.leaseId === match.leaseId).reduce((sum, s) => sum + s.usd, 0);
}
