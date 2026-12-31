// Re-normalise stored observations, pending spend and live chunks after the promo registry changes.
import type { EngineState } from "./types.ts";
import { TOOL_COMPANY } from "./plans.ts";
import { repriceChunk, repricePending } from "./reconcile.ts";
import { epochReferenceRate, repriceObservation } from "./rates.ts";
import { touch } from "./state.ts";

export function repricePromos(state: EngineState, now: number): void {
  for (const list of Object.values(state.epochs)) {
    for (const epoch of list) {
      epoch.observations = epoch.observations.map((o) => repriceObservation(o, state.promos, epoch.tool));
      epoch.pending = epoch.pending.map((o) => repriceObservation(o, state.promos, epoch.tool));
      if (epoch.source === "measured" && epoch.closedAt === undefined) {
        const reference = epochReferenceRate(state, epoch, now);
        if (Number.isFinite(reference) && reference > 0) epoch.normalRate = reference;
      }
    }
  }
  for (const tracker of Object.values(state.trackers)) {
    const company = TOOL_COMPANY[tracker.tool];
    if (tracker.chunk) repriceChunk(tracker.chunk, state.promos, company);
    repricePending(tracker.pending, state.promos, company);
  }
  touch(state);
}
