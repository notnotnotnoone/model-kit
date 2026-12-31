// Dated promotional multipliers. A promo is active from its start (inclusive) to its end (exclusive).
import type { Promo, SpendSlice } from "./types.ts";

export const HOLIDAY_PROMO: Promo = {
  id: "claude-holiday-2026",
  company: "Anthropic",
  times: 2,
  from: "2026-12-21T11:00:00-08:00",
  to: "2027-01-03T16:00:00-08:00",
  note: "Claude holiday offer: usage counted half.",
  source: "https://support.claude.com/en/articles/19096155",
};

function boundaryMs(date: string, edge: "start" | "end"): number {
  const trimmed = date.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    // Date-only promos are UTC days so behaviour does not depend on the host's timezone.
    return Date.parse(`${trimmed}T${edge === "start" ? "00:00:00.000" : "23:59:59.999"}Z`);
  }
  return Date.parse(trimmed);
}

export function promoStart(p: Pick<Promo, "from">): number {
  return boundaryMs(p.from, "start");
}

export function promoEnd(p: Pick<Promo, "to">): number {
  return boundaryMs(p.to, "end");
}

/** Validates and returns a cleaned-up promo. Throws with a readable reason. */
export function validatePromo(input: Promo): Promo {
  const company = input.company?.trim();
  if (!company) throw new Error("A promo needs a company.");
  if (!Number.isFinite(input.times) || input.times < 0.1 || input.times > 20) {
    throw new Error("A promo multiplier must be between 0.1 and 20.");
  }
  const start = promoStart(input);
  const end = promoEnd(input);
  if (!Number.isFinite(start) || !Number.isFinite(end)) throw new Error("A promo date doesn't read.");
  if (start >= end) throw new Error("The offer ends before it starts.");
  const from = input.from.trim();
  const day = /^\d{4}-\d{2}-\d{2}/.test(from) ? from.slice(0, 10) : new Date(start).toISOString().slice(0, 10);
  return {
    ...input,
    id: input.id?.trim() || `${company.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${day}-${input.times}`,
    company,
    times: input.times,
    from: input.from.trim(),
    to: input.to.trim(),
  };
}

export function validatePromos(promos: readonly Promo[]): Promo[] {
  const ids = new Set<string>();
  const signatures = new Set<string>();
  return promos.map((promo) => {
    const clean = validatePromo(promo);
    if (ids.has(clean.id)) throw new Error(`Duplicate promo id: ${clean.id}`);
    ids.add(clean.id);
    // The same offer entered twice under two ids must not multiply to 4x.
    const signature = [clean.company.trim().toLowerCase(), clean.times, promoStart(clean), promoEnd(clean)].join("|");
    if (signatures.has(signature)) throw new Error(`Duplicate promo offer for ${clean.company}: ${clean.id}`);
    signatures.add(signature);
    return clean;
  });
}

export function isPromoActive(p: Promo, at: number): boolean {
  return at >= promoStart(p) && at < promoEnd(p);
}

/** Companies are matched case-insensitively and trimmed; "Anthropic" and "anthropic" are the same. */
export function sameCompany(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** Product of every active promo's multiplier for a company at one instant. */
export function activeMultiplier(promos: readonly Promo[], company: string, at: number): number {
  return promos
    .filter((p) => sameCompany(p.company, company) && isPromoActive(p, at))
    .reduce((total, p) => total * p.times, 1);
}

export function activePromos(promos: readonly Promo[], company: string, at: number): Promo[] {
  return promos.filter((p) => sameCompany(p.company, company) && isPromoActive(p, at));
}

/** Nominal dollars divided by the multiplier active for each slice's own instant. */
export function slicesNormalizedUsd(slices: readonly SpendSlice[], promos: readonly Promo[], company: string): number {
  let total = 0;
  for (const slice of slices) {
    if (!Number.isFinite(slice.usd) || slice.usd <= 0) continue;
    total += slice.usd / activeMultiplier(promos, company, slice.at);
  }
  return total;
}

export function slicesNominalUsd(slices: readonly SpendSlice[]): number {
  return slices.reduce((sum, s) => (Number.isFinite(s.usd) && s.usd > 0 ? sum + s.usd : sum), 0);
}

/** Start and end instants of every promo for a company. */
export function promoBoundaries(promos: readonly Promo[], company: string): number[] {
  return promos
    .filter((p) => sameCompany(p.company, company))
    .flatMap((p) => [promoStart(p), promoEnd(p)])
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
}

/** True when a known offer boundary sits within `graceMs` of the interval. */
export function hasPromoBoundaryNear(
  promos: readonly Promo[],
  company: string,
  from: number,
  to: number,
  graceMs: number,
): boolean {
  return promoBoundaries(promos, company).some((b) => b >= from - graceMs && b <= to + graceMs);
}
