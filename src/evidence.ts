// Evidence packets, signal acknowledgement and the "Investigate in T3 Code" verdict loop.
import type { EngineState, MeterSample, Promo, RateEpoch, RateEstimate, Signal, SpendEvent, Tool } from "./types.ts";
import { TOOL_COMPANY, rateKey, KIND_LABEL } from "./plans.ts";
import { activePromos, promoEnd, promoStart, sameCompany, slicesNominalUsd, slicesNormalizedUsd, validatePromos } from "./promos.ts";
import { allRateEstimates, currentEpoch, estimateRate, repriceObservation, seedPriorRate } from "./rates.ts";
import { latestSamplesForPlan } from "./reconcile.ts";
import { repricePromos } from "./repricing.ts";
import { touch } from "./state.ts";

export interface EvidenceOptions {
  /** Pseudonymise run ids before the packet goes to an agent. Default true. */
  redact?: boolean;
}

export interface LiveChunkEvidence {
  window: string;
  kind: string;
  points: number;
  nominalUsd: number;
  normalizedUsd: number;
  rate: number;
  from: number;
  to: number;
  events: number;
  contaminated: boolean;
}

export interface EvidencePacket {
  version: 1;
  generatedAt: number;
  tool: Tool;
  plan: string;
  company: string;
  /** The limit this packet is about, when narrowed to one. */
  window: string | null;
  estimates: RateEstimate[];
  activePromos: Array<Promo & { startsAt: number; endsAt: number }>;
  promos: Array<Promo & { startsAt: number; endsAt: number }>;
  observations: Array<{
    window: string;
    id: string;
    from: number;
    to: number;
    points: number;
    nominalUsd: number;
    normalizedUsd: number;
    rate: number;
    clean: boolean;
    epochVersion: number;
  }>;
  liveChunks: LiveChunkEvidence[];
  recentSamples: MeterSample[];
  recentSpend: Array<Pick<SpendEvent, "at" | "app" | "runId" | "usd" | "model">>;
  recentSignals: Signal[];
  openAnomalies: Signal[];
  redaction: "run-ids-pseudonymised" | "none";
}

function enrichPromo(p: Promo): Promo & { startsAt: number; endsAt: number } {
  return { ...p, startsAt: promoStart(p), endsAt: promoEnd(p) };
}

const ACTIONABLE: ReadonlySet<Signal["kind"]> = new Set([
  "unattributed-usage",
  "rate-mismatch",
  "promo-boundary-mismatch",
  "unexpected-drop",
  "stale-meter",
  "prior-mismatch",
]);

function latestSignalSampleAt(state: EngineState, tool: Tool, plan: string, window: string | null, now: number): Map<string, number> {
  const map = new Map<string, number>();
  for (const w of latestSamplesForPlan(state, tool, plan, now)) {
    if (!window || w.window === window) map.set(w.window, w.sample.at);
  }
  return map;
}

/**
 * Everything an investigating agent needs about one plan, without prompts, file paths or secrets.
 * Samples are bounded to the last 16 per window and spend to the last 100 events for this plan.
 * Run ids are pseudonymised by default; pass `{ redact: false }` only for a trusted local consumer.
 */
export function buildEvidencePacket(
  state: EngineState,
  tool: Tool,
  plan: string,
  window: string | null,
  now: number,
  options: EvidenceOptions = {},
): EvidencePacket {
  const redact = options.redact !== false;
  const company = TOOL_COMPANY[tool];
  const latest = latestSamplesForPlan(state, tool, plan, now);

  const windowByKey = new Map<string, string>();
  for (const w of latest) {
    if (!window || w.window === window) windowByKey.set(rateKey(tool, plan, w.window), w.window);
  }
  if (window) windowByKey.set(rateKey(tool, plan, window), window);
  for (const tracker of Object.values(state.trackers)) {
    if (tracker.tool !== tool || tracker.plan !== plan) continue;
    if (window && tracker.window !== window) continue;
    windowByKey.set(tracker.key, tracker.window);
  }
  for (const estimate of allRateEstimates(state, now)) {
    if (estimate.tool !== tool || estimate.plan !== plan) continue;
    if (window && estimate.window !== window) continue;
    windowByKey.set(estimate.key, estimate.window);
  }

  const estimates: RateEstimate[] = [];
  for (const [key, win] of windowByKey) {
    const estimate = estimateRate(state, tool, plan, win, now);
    if (estimate.confidence !== "none") estimates.push(estimate);
    void key;
  }
  estimates.sort((a, b) => a.key.localeCompare(b.key));

  const observations: EvidencePacket["observations"] = [];
  for (const [key, win] of windowByKey) {
    const epoch = currentEpoch(state, key);
    if (!epoch) continue;
    for (const raw of epoch.observations.slice(-12)) {
      const o = repriceObservation(raw, state.promos, tool);
      observations.push({
        window: win,
        id: o.id,
        from: o.from,
        to: o.to,
        points: o.points,
        nominalUsd: o.nominalUsd,
        normalizedUsd: o.normalizedUsd,
        rate: o.rate,
        clean: o.clean,
        epochVersion: epoch.version,
      });
    }
    for (const raw of epoch.pending) {
      const o = repriceObservation(raw, state.promos, tool);
      observations.push({
        window: win,
        id: o.id,
        from: o.from,
        to: o.to,
        points: o.points,
        nominalUsd: o.nominalUsd,
        normalizedUsd: o.normalizedUsd,
        rate: o.rate,
        clean: o.clean,
        epochVersion: epoch.version,
      });
    }
  }
  observations.sort((a, b) => a.to - b.to);

  // Live, not-yet-closed chunks are exactly what a provisional estimate is made from; include them.
  const liveChunks: LiveChunkEvidence[] = [];
  for (const tracker of Object.values(state.trackers)) {
    if (tracker.tool !== tool || tracker.plan !== plan) continue;
    if (window && tracker.window !== window) continue;
    const chunk = tracker.chunk;
    if (!chunk || chunk.points <= 0) continue;
    const hasSlices = Boolean(chunk.slices?.length);
    const normalizedUsd = hasSlices ? slicesNormalizedUsd(chunk.slices!, state.promos, company) : chunk.normalizedUsd;
    const nominalUsd = hasSlices ? slicesNominalUsd(chunk.slices!) : chunk.nominalUsd;
    liveChunks.push({
      window: tracker.window,
      kind: tracker.kind,
      points: chunk.points,
      nominalUsd,
      normalizedUsd,
      rate: chunk.points > 0 ? normalizedUsd / chunk.points : 0,
      from: chunk.fromAt,
      to: chunk.toAt,
      events: chunk.events,
      contaminated: chunk.contaminated,
    });
  }

  const samplesForPlan = state.samples
    .filter((s) => s.tool === tool && s.plan === plan && (!window || s.window === window) && s.at <= now + state.config.maxFutureSkewMs)
    .sort((a, b) => a.at - b.at);
  const byWindow = new Map<string, MeterSample[]>();
  for (const s of samplesForPlan) {
    const list = byWindow.get(s.window) ?? [];
    list.push(s);
    byWindow.set(s.window, list);
  }
  const recentSamples = [...byWindow.values()].flatMap((list) => list.slice(-16));

  const runAliases = new Map<string, string>();
  let aliasCount = 0;
  const recentSpendRaw = state.spend
    .filter((e) => e.tool === tool && e.plan === plan)
    .sort((a, b) => a.at - b.at)
    .slice(-100);
  const recentSpend = recentSpendRaw.map((e) => {
    let runId = e.runId;
    if (redact) {
      if (!runAliases.has(e.runId)) runAliases.set(e.runId, `run-${++aliasCount}`);
      runId = runAliases.get(e.runId)!;
    }
    return { at: e.at, app: e.app, runId, usd: e.usd, ...(e.model ? { model: e.model } : {}) };
  });

  const companyPromos = state.promos.filter((p) => sameCompany(p.company, company)).map(enrichPromo);
  const inScope = (s: Signal) =>
    s.tool === tool && s.plan === plan && (!window || s.window === window || s.window === undefined);
  const recentSignals = state.signals.filter(inScope).slice(-20);

  const latestAtByWindow = latestSignalSampleAt(state, tool, plan, window, now);
  const openAnomalies = state.signals
    .filter((s) => {
      if (!inScope(s) || s.severity === "info" || s.acknowledgedAt !== undefined || s.resolvedAt !== undefined) return false;
      if (!ACTIONABLE.has(s.kind)) return false;
      if (s.at < now - 24 * 3_600_000) return false;
      if (s.kind === "stale-meter") {
        const latestAt = s.window ? latestAtByWindow.get(s.window) : undefined;
        if (latestAt !== undefined && s.evidence?.sampleAt !== latestAt) return false;
      }
      return true;
    })
    .slice(-20);

  return {
    version: 1,
    generatedAt: now,
    tool,
    plan,
    company,
    window,
    estimates,
    activePromos: activePromos(state.promos, company, now).map(enrichPromo),
    promos: companyPromos,
    observations,
    liveChunks,
    recentSamples,
    recentSpend,
    recentSignals,
    openAnomalies,
    redaction: redact ? "run-ids-pseudonymised" : "none",
  };
}

/** Prompt for a new T3 Code thread. The agent investigates and reports; it does not change budgets. */
export function buildInvestigationPrompt(packet: EvidencePacket): string {
  const target = packet.window ? `${packet.plan} · ${packet.window}` : packet.plan;
  const anomalies = packet.openAnomalies.length
    ? packet.openAnomalies.map((s) => `- ${s.title}: ${s.detail}`).join("\n")
    : "- (none attached; the user opened this from the rate dashboard)";
  return `You are investigating an unusual usage-rate signal for Model Kit. Do not change any budgets, leases, code or settings in this thread; investigate and report back.

Plan: ${target} (${packet.company})
Time: ${new Date(packet.generatedAt).toISOString()}
Privacy: ${packet.redaction === "run-ids-pseudonymised" ? "run ids in the packet are pseudonyms; app and model names are real." : "raw local identifiers included."}

What happened:
${anomalies}

What to do:
1. Read the evidence packet below. Check whether the change lines up with a provider promotion or offer starting, ending or changing terms. Search the web / provider docs and status pages if useful, and cite what you find with dates.
2. If no announced offer fits, consider a silent limit/counting change, a meter lag or bug, usage outside the tracked apps, or a stale/incorrect promo entry.
3. Return a short verdict as JSON in a fenced code block:
   {"verdict":"promo"|"limit-change"|"meter"|"normal"|"unknown","confidence":"high"|"medium"|"low","explanation":"...","suggestedPromos":[{"company":"...","times":2,"from":"ISO","to":"ISO","source":"url"}],"suggestedNormalRate":number|null}
4. In plain words, say whether the dollar figure is still trustworthy or should be treated as provisional, and what the user should change (if anything).

Evidence packet (JSON):
\`\`\`json
${JSON.stringify(packet, null, 2)}
\`\`\`

Notes: the packet contains local meter samples, API-list-price spend totals and promo metadata only — no prompts, file names, account ids or secrets. A meter point is 1% of one plan limit. "Normal rate" is dollars per point with promos divided out; "effective rate" is normal rate × the active promo multiplier. "liveChunks" are in-progress stretches; "observations" are closed clean stretches.`;
}

/** Convenience: a compact subject line for a generated T3 Code thread title. */
export function investigationTitle(packet: EvidencePacket): string {
  if (!packet.estimates[0]) {
    return `Model Kit: unusual rate for ${packet.window ? `${packet.window} on ${packet.plan}` : packet.plan}`;
  }
  return `Model Kit: unusual rate for ${packet.window ? `${KIND_LABEL[packet.estimates[0].kind]} on ${packet.plan}` : packet.plan}`;
}

export function acknowledgeSignal(state: EngineState, signalId: string, at: number): Signal | null {
  const signal = state.signals.find((s) => s.id === signalId);
  if (!signal) return null;
  signal.acknowledgedAt = at;
  touch(state);
  return signal;
}

export function resolveSignal(state: EngineState, signalId: string, at: number): Signal | null {
  const signal = state.signals.find((s) => s.id === signalId);
  if (!signal) return null;
  signal.acknowledgedAt ??= at;
  signal.resolvedAt = at;
  touch(state);
  return signal;
}

export type VerdictKind = "promo" | "limit-change" | "meter" | "normal" | "unknown";

export interface InvestigationVerdict {
  verdict: VerdictKind;
  confidence?: "high" | "medium" | "low";
  explanation?: string;
  suggestedPromos?: Array<{
    id?: string;
    company: string;
    times: number;
    from: string;
    to: string;
    source?: string;
  }>;
  suggestedNormalRate?: number | null;
}

/** Extract the JSON verdict from an agent reply (bare JSON, fenced block, or embedded object). */
export function parseInvestigationVerdict(text: string): InvestigationVerdict | null {
  const tryParse = (candidate: string): unknown => {
    try {
      return JSON.parse(candidate);
    } catch {
      return null;
    }
  };
  const candidates: string[] = [text.trim()];
  const fences = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (const fence of fences) if (fence[1]) candidates.push(fence[1].trim());
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));

  const allowed = new Set(["promo", "limit-change", "meter", "normal", "unknown"]);
  for (const candidate of candidates) {
    if (!candidate) continue;
    const parsed = tryParse(candidate) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    if (typeof parsed.verdict !== "string" || !allowed.has(parsed.verdict)) continue;
    const result: InvestigationVerdict = { verdict: parsed.verdict as VerdictKind };
    if (parsed.confidence === "high" || parsed.confidence === "medium" || parsed.confidence === "low") {
      result.confidence = parsed.confidence;
    }
    if (typeof parsed.explanation === "string") result.explanation = parsed.explanation;
    if (Array.isArray(parsed.suggestedPromos)) {
      result.suggestedPromos = (parsed.suggestedPromos as Record<string, unknown>[]).flatMap((p) => {
        if (!p || typeof p.company !== "string" || typeof p.times !== "number" || typeof p.from !== "string" || typeof p.to !== "string") return [];
        return [{
          ...(typeof p.id === "string" ? { id: p.id } : {}),
          company: p.company,
          times: p.times,
          from: p.from,
          to: p.to,
          ...(typeof p.source === "string" ? { source: p.source } : {}),
        }];
      });
    }
    if (typeof parsed.suggestedNormalRate === "number" || parsed.suggestedNormalRate === null) {
      result.suggestedNormalRate = parsed.suggestedNormalRate as number | null;
    }
    return result;
  }
  return null;
}

export interface ApplyVerdictTarget {
  tool: Tool;
  plan: string;
  window?: string | null;
  now: number;
}

export interface ApplyVerdictResult {
  promosAdded: Promo[];
  rateApplied: number | null;
  epoch: RateEpoch | null;
  notes: string[];
}

/**
 * Apply a *user-confirmed* investigation verdict. Adds suggested promos (validated, deduped),
 * reprises stored observations so past spend is reinterpreted under the corrected promo table,
 * and treats suggestedNormalRate as a user correction on the target limit.
 */
export function applyInvestigationVerdict(
  state: EngineState,
  verdict: InvestigationVerdict,
  target: ApplyVerdictTarget,
): ApplyVerdictResult {
  const notes: string[] = [];
  let promosAdded: Promo[] = [];
  if (verdict.suggestedPromos?.length) {
    const existingKeys = new Set(state.promos.map((p) => p.id));
    const candidates = verdict.suggestedPromos.map((p) =>
      validatePromoRaw({ ...p, id: p.id ?? "" }),
    );
    const merged = validatePromos([...state.promos, ...candidates]);
    promosAdded = merged.filter((p) => !existingKeys.has(p.id));
    if (promosAdded.length) {
      state.promos = merged;
      repricePromos(state, target.now);
      notes.push(`Added ${promosAdded.length} promo(s) and repriced stored observations.`);
    }
  }

  let rateApplied: number | null = null;
  let epoch: RateEpoch | null = null;
  const suggested = verdict.suggestedNormalRate;
  if (suggested !== undefined && suggested !== null) {
    if (!Number.isFinite(suggested) || suggested <= 0) throw new Error("suggestedNormalRate must be a positive number.");
    if (!target.window) {
      notes.push("suggestedNormalRate ignored: no limit window was supplied.");
    } else {
      const key = rateKey(target.tool, target.plan, target.window);
      const active = currentEpoch(state, key);
      if (active) {
        active.normalRate = suggested;
        active.source = "user";
        active.pending = [];
        touch(state);
        epoch = active;
      } else {
        epoch = seedPriorRate(state, {
          tool: target.tool,
          plan: target.plan,
          window: target.window,
          normalRate: suggested,
          source: "user",
          at: target.now,
        });
      }
      rateApplied = suggested;
      repricePromos(state, target.now);
      notes.push(`Applied user-confirmed normal rate $${suggested.toFixed(4)}/point.`);
    }
  }
  if (!notes.length) notes.push("Verdict had no actionable changes.");
  return { promosAdded, rateApplied, epoch, notes };
}

function validatePromoRaw(p: { id?: string; company: string; times: number; from: string; to: string; source?: string }): Promo {
  // validatePromos enforces company/times/dates/duplicates; fill the id before validation.
  const raw = { id: p.id ?? "", company: p.company, times: p.times, from: p.from, to: p.to, ...(p.source ? { source: p.source } : {}) };
  return validatePromos([raw])[0]!;
}
