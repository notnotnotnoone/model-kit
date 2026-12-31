// Priors (mypriors.com/api/v1/subsidies) is the primary source for plan value and dated promotions.
// Local meter measurement remains as a backup and as an inconsistency sensor.
import type {
  EngineState,
  LimitKind,
  PriorsCompany,
  PriorsData,
  PriorsPlan,
  PriorsPromotion,
  Promo,
  RateEstimate,
  Tool,
} from "./types.ts";
import { PUBLISHED_WINDOWS, TOOL_COMPANY, rateKey } from "./plans.ts";
import { activeMultiplier, validatePromo } from "./promos.ts";

export const PRIORS_API_URL = "https://mypriors.com/api/v1/subsidies";
export const WEEKS_A_MONTH = 30.4 / 7;

const TOOLS: Tool[] = ["claude", "google", "opencode"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Validates the API/snapshot shape and returns a detached, typed copy. */
export function normalizePriors(raw: unknown): PriorsData {
  if (!isRecord(raw)) throw new Error("Priors data must be an object.");
  if (typeof raw.date !== "string" || !raw.date.trim()) throw new Error("Priors data needs a date.");
  if (typeof raw.version !== "string" || !raw.version.trim()) throw new Error("Priors data needs a version.");
  if (!Array.isArray(raw.companies)) throw new Error("Priors data needs companies.");
  if (!Array.isArray(raw.promotions)) throw new Error("Priors data needs promotions.");
  const companies: PriorsCompany[] = raw.companies.map((c, i) => {
    if (!isRecord(c) || typeof c.id !== "string" || typeof c.name !== "string" || !Array.isArray(c.plans)) {
      throw new Error(`Priors company ${i} is malformed.`);
    }
    const plans: PriorsPlan[] = c.plans.map((p, j) => {
      if (!isRecord(p) || typeof p.name !== "string" || !Number.isFinite(p.feeUsd) || !Array.isArray(p.models)) {
        throw new Error(`Priors plan ${i}.${j} is malformed.`);
      }
      if (p.valuePerDollar !== null && p.valuePerDollar !== undefined && (typeof p.valuePerDollar !== "number" || !Number.isFinite(p.valuePerDollar))) {
        throw new Error(`Priors plan ${i}.${j} has an invalid valuePerDollar.`);
      }
      return {
        name: p.name,
        feeUsd: p.feeUsd as number,
        valuePerDollar: (p.valuePerDollar as number | null | undefined) ?? null,
        models: p.models as PriorsPlan["models"],
      };
    });
    return {
      id: c.id,
      name: c.name,
      ...(typeof c.defaultPlan === "string" ? { defaultPlan: c.defaultPlan } : {}),
      plans,
    };
  });
  const promotions: PriorsPromotion[] = raw.promotions.map((p, i) => {
    if (!isRecord(p) || typeof p.id !== "string" || typeof p.from !== "string" || typeof p.until !== "string" || !Number.isFinite(p.multiple)) {
      throw new Error(`Priors promotion ${i} is malformed.`);
    }
    return {
      id: p.id,
      plan: typeof p.plan === "string" ? p.plan : "",
      multiple: p.multiple as number,
      from: p.from,
      until: p.until,
      ...(typeof p.scope === "string" ? { scope: p.scope } : {}),
      ...(typeof p.url === "string" ? { url: p.url } : {}),
    };
  });
  const sources = Array.isArray(raw.sources)
    ? raw.sources.filter(isRecord).map((s) => ({ name: String(s.name ?? ""), url: String(s.url ?? "") }))
    : [];
  return {
    date: raw.date.trim(),
    version: raw.version.trim(),
    ...(typeof raw.page === "string" ? { page: raw.page } : {}),
    sources,
    ...(isRecord(raw.fields) ? { fields: raw.fields as Record<string, string> } : {}),
    companies,
    promotions,
    ...(Array.isArray(raw.resets) ? { resets: raw.resets } : {}),
  };
}

export interface FetchPriorsOptions {
  url?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** Fetch the Priors subsidies API. No key required. */
export async function fetchPriors(options: FetchPriorsOptions = {}): Promise<PriorsData> {
  const url = options.url ?? PRIORS_API_URL;
  const timeoutMs = options.timeoutMs ?? 20_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("timeoutMs must be positive.");
  const fetchImpl = options.fetchImpl ?? fetch;
  const reply = await fetchImpl(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!reply.ok) throw new Error(`Priors answered HTTP ${reply.status}.`);
  return normalizePriors(await reply.json());
}

export function priorsCompanyForTool(data: PriorsData, tool: Tool): PriorsCompany | null {
  const companyName = TOOL_COMPANY[tool].toLowerCase();
  return data.companies.find((c) => c.id.toLowerCase() === companyName || c.name.toLowerCase() === companyName) ?? null;
}

function companyForPromotion(data: PriorsData, promotion: PriorsPromotion): string {
  const id = promotion.id.toLowerCase();
  const company = data.companies.find(
    (c) => c.id.toLowerCase() === id || c.name.toLowerCase() === id || promotion.plan.toLowerCase().startsWith(c.name.toLowerCase()),
  );
  if (company) return company.name;
  if (promotion.plan.toLowerCase().startsWith("claude")) return "Anthropic";
  return promotion.id;
}

/** Convert Priors promotions into dated Model Kit promos (the primary promo registry). */
export function priorsPromos(data: PriorsData): Promo[] {
  const out: Promo[] = [];
  for (const p of data.promotions) {
    const from = Date.parse(p.from);
    const to = Date.parse(p.until);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) continue;
    try {
      out.push(validatePromo({
        id: `priors:${p.id}:${p.from}`,
        company: companyForPromotion(data, p),
        times: p.multiple,
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
        ...(p.scope ? { note: p.scope } : {}),
        ...(p.url ? { source: p.url } : {}),
      }));
    } catch {
      // A malformed promotion should not break all other plans.
    }
  }
  return out;
}

export function inferLimitKind(window: string): LimitKind | null {
  const w = window.toLowerCase();
  if (w.includes("month")) return "monthly";
  if (w.includes("week") || w === "seven_day") return "weekly";
  if (w.includes("5h") || w.includes("five_hour") || w.includes("rolling") || w.includes("session")) return "session";
  return null;
}

function kindForWindow(tool: Tool, plan: string, window: string): LimitKind | null {
  return PUBLISHED_WINDOWS.find((p) => p.tool === tool && p.plan === plan && p.window === window)?.kind ?? inferLimitKind(window);
}

/**
 * Share of the plan's monthly API value that one full window of `kind` buys.
 * - OpenCode publishes the split of its monthly plan: 20% rolling, 50% weekly, 100% monthly.
 * - Claude and Google are valued monthly by Priors; a generic month is 30.4/7 weeks, and Claude's
 *   5-hour window is a fraction of its weekly window (configurable; default 0.14).
 */
export function windowShareFor(
  companyId: string,
  planName: string,
  kind: LimitKind,
  claudeSessionShareOfWeekly = 0.14,
): number | null {
  const id = companyId.toLowerCase();
  if (id === "opencode") {
    if (kind === "session") return 0.2;
    if (kind === "weekly") return 0.5;
    if (kind === "monthly") return 1;
    return null;
  }
  if (id === "anthropic") {
    if (kind === "weekly") return 1 / WEEKS_A_MONTH;
    if (kind === "session") return (1 / WEEKS_A_MONTH) * claudeSessionShareOfWeekly;
    return null;
  }
  if (id === "google") {
    if (kind === "weekly") return 1 / WEEKS_A_MONTH;
    return null;
  }
  void planName;
  return null;
}

export interface PriorsPlanMatch {
  company: PriorsCompany;
  plan: PriorsPlan;
  tool: Tool;
  kind: LimitKind;
  share: number;
  /** End of the snapshot's date, used to remove a promo that was already counted into valuePerDollar. */
  snapshotAt: number;
  promoAtSnapshot: number;
  /** Normal-rate value per dollar (snapshot promo divided out). */
  normalValuePerDollar: number;
  normalMonthlyUsd: number;
  normalWindowUsd: number;
  /** Normal-rate dollars per 1 meter point. */
  normalRate: number;
  priorsDate: string;
  priorsVersion: string;
}

/** Resolve a Priors plan/window into a normal-rate dollars-per-point prior. */
export function priorsPlanMatch(
  data: PriorsData | null,
  tool: Tool,
  plan: string,
  window: string,
  claudeSessionShareOfWeekly = 0.14,
): PriorsPlanMatch | null {
  if (!data) return null;
  const company = priorsCompanyForTool(data, tool);
  if (!company) return null;
  const wanted = plan.trim().toLowerCase();
  const found = company.plans.find((p) => p.name.trim().toLowerCase() === wanted);
  if (!found || !(found.feeUsd > 0) || found.valuePerDollar === null || !(found.valuePerDollar > 0)) return null;
  const kind = kindForWindow(tool, found.name, window);
  if (!kind) return null;
  const share = windowShareFor(company.id, found.name, kind, claudeSessionShareOfWeekly);
  if (share === null || !(share > 0)) return null;

  const snapshotAt = Date.parse(`${data.date}T23:59:59Z`);
  if (!Number.isFinite(snapshotAt)) return null;
  const promoAtSnapshot = activeMultiplier(priorsPromos(data), company.name, snapshotAt);
  const normalValuePerDollar = found.valuePerDollar / promoAtSnapshot;
  const normalMonthlyUsd = found.feeUsd * normalValuePerDollar;
  const normalWindowUsd = normalMonthlyUsd * share;
  const normalRate = normalWindowUsd / 100;
  return {
    company,
    plan: found,
    tool,
    kind,
    share,
    snapshotAt,
    promoAtSnapshot,
    normalValuePerDollar,
    normalMonthlyUsd,
    normalWindowUsd,
    normalRate,
    priorsDate: data.date,
    priorsVersion: data.version,
  };
}

/** Primary rate estimate from Priors, or null when this plan/window is not covered. */
export function priorsRateEstimate(
  state: EngineState,
  tool: Tool,
  plan: string,
  window: string,
  now: number,
): RateEstimate | null {
  const match = priorsPlanMatch(state.priors, tool, plan, window, state.config.claudeSessionShareOfWeekly);
  if (!match) return null;
  const promoMultiplier = activeMultiplier(state.promos, TOOL_COMPANY[tool], now);
  const rate = match.normalRate;
  const err = state.config.priorUncertaintyRatio;
  const low = rate * (1 - err);
  const high = rate * (1 + err);
  return {
    key: rateKey(tool, plan, window),
    tool,
    plan,
    window,
    kind: match.kind,
    normalRate: rate,
    rateLow: low,
    rateHigh: high,
    promoMultiplier,
    effectiveRate: rate * promoMultiplier,
    effectiveLow: low * promoMultiplier,
    effectiveHigh: high * promoMultiplier,
    reservationRate: low * promoMultiplier,
    source: "priors",
    confidence: "primary",
    stale: false,
    changing: false,
    points: 0,
    observations: 0,
    lastObservationAt: null,
    spread: null,
    note: `Priors ${match.priorsDate} (v ${match.priorsVersion}): ${match.company.name} ${match.plan.name} at $${match.plan.feeUsd}/mo × ${match.plan.valuePerDollar}x = $${match.plan.feeUsd * match.plan.valuePerDollar!}/mo with offer; normal $${match.normalMonthlyUsd.toFixed(2)}/mo, ${(match.share * 100).toFixed(2)}% of month for this window.`,
  };
}

/** Short label for a Priors plan row, used in evidence/UI. */
export function priorsPlanLabel(tool: Tool, plan: string): string {
  return `${TOOL_COMPANY[tool]} ${plan}`;
}

export { TOOLS as PRIORS_TOOLS };
