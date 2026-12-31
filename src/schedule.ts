// Clock surface: tell a host when it next needs to wake up (lease expiry, stale meter, refill, promo edge).
import type { EngineState } from "./types.ts";
import { WINDOW_LENGTH_MS, rateKey } from "./plans.ts";
import { promoEnd, promoStart } from "./promos.ts";
import { latestSamplesForPlan, usedNow, isMeterStale } from "./reconcile.ts";
import { own } from "./state.ts";

export type WakeupKind = "lease-expiry" | "meter-stale" | "session-refill" | "promo-start" | "promo-end";

export interface Wakeup {
  at: number;
  kind: WakeupKind;
  leaseId?: string;
  tool?: EngineState["samples"][number]["tool"];
  plan?: string;
  window?: string;
  promoId?: string;
  label: string;
}

/**
 * Future deadlines relevant to the broker, sorted and deduplicated. A host can sleep until the
 * first one instead of polling blindly. Past deadlines are not returned (run expiry/detection now).
 */
export function nextWakeups(state: EngineState, now: number, limit = 100): Wakeup[] {
  const out: Wakeup[] = [];

  for (const lease of Object.values(state.leases)) {
    if (lease.status !== "active") continue;
    const at = lease.expiresAt;
    if (at > now) {
      out.push({
        at,
        kind: "lease-expiry",
        leaseId: lease.id,
        tool: lease.tool,
        plan: lease.plan,
        label: `Lease ${lease.id} (${lease.runId}) expires`,
      });
    }
  }

  const plans = new Map<string, { tool: EngineState["samples"][number]["tool"]; plan: string }>();
  for (const sample of state.samples) plans.set(`${sample.tool}|${sample.plan}`, { tool: sample.tool, plan: sample.plan });
  for (const { tool, plan } of plans.values()) {
    for (const { window, kind, sample } of latestSamplesForPlan(state, tool, plan, now)) {
      const staleAt = sample.at + state.config.staleMeterMs;
      if (staleAt > now) {
        out.push({
          at: staleAt,
          kind: "meter-stale",
          tool,
          plan,
          window,
          label: `${plan} ${window} meter goes stale`,
        });
      } else if (isMeterStale(state, sample, now)) {
        out.push({
          at: now,
          kind: "meter-stale",
          tool,
          plan,
          window,
          label: `${plan} ${window} meter is stale`,
        });
      }
      if (kind === "session") {
        const tracker = own(state.trackers, rateKey(tool, plan, window));
        const resetAt = sample.resetsAt !== null && sample.resetsAt > now
          ? sample.resetsAt
          : Math.max(now + WINDOW_LENGTH_MS.session, (tracker?.lastResetAt ?? now) + WINDOW_LENGTH_MS.session);
        if (usedNow(sample, now) >= 100 - state.config.safetyMarginPoints || sample.resetsAt !== null) {
          if (resetAt > now) {
            out.push({
              at: resetAt,
              kind: "session-refill",
              tool,
              plan,
              window,
              label: `${plan} ${window} refill estimate`,
            });
          }
        }
      }
    }
  }

  for (const promo of state.promos) {
    const start = promoStart(promo);
    const end = promoEnd(promo);
    if (start > now) out.push({ at: start, kind: "promo-start", promoId: promo.id, label: `Promo ${promo.id} starts` });
    if (end > now) out.push({ at: end, kind: "promo-end", promoId: promo.id, label: `Promo ${promo.id} ends` });
  }

  out.sort((a, b) => a.at - b.at || a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label));
  return out.slice(0, Math.max(0, limit));
}
