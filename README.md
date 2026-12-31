# Model Kit

**The plan-aware usage math behind the Token Suite.** Model Kit is a pure TypeScript library for measuring what an AI subscription's percentage actually buys, reconciling meter movement with tracked spend, and admitting or stopping dollar-capped runs without overspending the plan.

It answers four questions for a host app (TokenSolve, Token Build, TokenShare, or a future Model Kit dashboard):

1. **What is 1% of this plan worth right now?** A recent-epoch rate in normal-rate API dollars, adjusted by dated promotional multipliers.
2. **Who spent the plan movement?** Tracked spend events are attributed to a run/app; the remainder is surfaced as unattributed usage instead of silently averaged into the rate.
3. **How much may this run spend?** A lease with a canonical dollar cap, converted live to conservative percent reservations on every plan limit.
4. **When should we wake up or ask a human?** Refill estimates, meter staleness, promo boundaries, lease expiry, anomaly signals and an evidence packet for a T3 Code investigation thread.

No desktop UI, Electron, network or credentials are required for the core.

![Model Kit explainer — hero](docs/assets/explainer-hero.png)

---

## Quick start

Requires Node 22.19+ (native TypeScript execution is used for tests and the source CLI).

```bash
npm install
npm test            # unit + regression tests (Node's built-in test runner)
npm run build       # emit dist/*.js + .d.ts
npm run demo        # synthetic Claude Pro / 2x holiday offer scenario
node dist/cli.js demo
node dist/cli.js replay fixtures/opencode-admission.json --json
```

Open `explainer/index.html` in a browser for the visual explainer: it walks through the math, includes an interactive dollar-cap / 5-hour rollover demo, and records what the three independent audits found.

![Model Kit interactive linked-slider lab](docs/assets/explainer-lab.png)

---

## The idea in one paragraph

A subscription plan does not bill per token. Its dashboard reports **meter points** (percent of a 5-hour, weekly or monthly limit used). A dollar figure is only a conversion: *how many API-list-price dollars of model work does one meter point buy?* That conversion is an estimate and can go stale or change with promotions, so Model Kit splits the two:

- **Meter points are the truth.** They decide when a plan has room and when a run must stop, wait or switch.
- **Dollars are the budget you set.** They are the canonical value for linked sliders and caps, converted to conservative meter points for reservations and re-checked on every meter reading.

Promotions multiply the value of a point (Claude's holiday offer counts usage half, so `times: 2`). Tracked spend is recorded in nominal API dollars and normalised by the multiplier active at each event's instant; the effective $/point = normal rate × active promo multiplier. Silent changes are detected by comparing recent meter movement with tracked spend, without contaminating the calibration.

---

## Core API tour

```ts
import {
  createEngine,
  addMeterSample,
  recordSpend,
  admitLease,
  evaluateLease,
  estimateRate,
  planCeiling,
  budgetView,
  buildEvidencePacket,
  buildInvestigationPrompt,
  type EngineState,
} from "model-kit";

const state: EngineState = createEngine({ now: Date.now() }); // seeds published priors, Holiday promo

// 1. Meter readings: 5-hour + weekly for Claude Pro
addMeterSample(state, {
  tool: "claude", plan: "Claude Pro", window: "five_hour", kind: "session",
  at: now, usedPercent: 42, resetsAt: reset5h, source: "t3",
});

// 2. Spend reported by an app (nominal API-list-price dollars)
recordSpend(state, {
  id: "evt-1", at: now, app: "token-solve", runId: "proof-7",
  tool: "claude", plan: "Claude Pro", usd: 1.85, model: "claude-opus-5-6",
});

// 3. What is the plan worth right now?
const rate = estimateRate(state, "claude", "Claude Pro", "five_hour", now);
// rate.normalRate, rate.effectiveRate (× active promo), rate.rateLow/High, rate.confidence...

// 4. What may the next run hold?
const ceiling = planCeiling(state, "claude", "Claude Pro", now);
const admission = admitLease(state, {
  id: "lease-1", runId: "proof-7", app: "token-solve",
  tool: "claude", plan: "Claude Pro", capUsd: 5,
}, now);
if (admission.admitted) {
  // ... run work, reporting its own spend against the lease ...
  const verdict = evaluateLease(state, "lease-1", Date.now());
  // "continue" | "wait" | "stop" with reasons
}

// 5. Linked slider view of the dollar cap on any limit (5-hour includes the mixed badge)
budgetView(state, "claude", "Claude Pro", "five_hour", 5, now);
// { points, percent, extraWindows, remainderPercent, effectiveRate, confidence... }

// 6. Something looks odd? Build the evidence packet for a T3 Code investigation thread
const packet = buildEvidencePacket(state, "claude", "Claude Pro", "five_hour", now);
const prompt = buildInvestigationPrompt(packet);
```

### Main exports

| Area | Functions |
| --- | --- |
| Engine | `createEngine`, `resolveConfig`, `serializeState`, `deserializeState`, `recordSpend`, `addMeterSample`, `scanForStaleMeters` |
| Promos / plans | `HOLIDAY_PROMO`, `activeMultiplier`, `activePromos`, `promoBoundaries`, `validatePromo`, `validatePromos`, `splitRollover`, `formatMixedPercent`, `PUBLISHED_WINDOWS`, `publishedNormalRate` |
| Rates | `estimateRate`, `allRateEstimates`, `seedPriorRate`, `seedPublishedRates`, `recentRate`, `weightedMedian`, `recentCleanObservations`, `recentRepricedObservations`, `repriceObservation`, `epochReferenceRate`, `reservationRate` |
| Reconciliation | `processMeterSample`, `classifyMeterDelta`, `learnObservation`, `latestSamplesForPlan`, `latestSampleForWindow`, `staleMeterSignals`, `detectStaleMeters`, `repricePending`, `repriceChunk` |
| Budget | `planCeiling`, `budgetView`, `admitLease`, `evaluateLease`, `switchLease`, `releaseLease`, `renewLease`, `expireLeases`, `reservedPointsForWindow`, `activeLeases` |
| Investigation | `buildEvidencePacket`, `buildInvestigationPrompt`, `investigationTitle`, `parseInvestigationVerdict`, `applyInvestigationVerdict`, `acknowledgeSignal`, `resolveSignal` |
| Ops | `repricePromos`, `nextWakeups` |

---

## How the math works

### 1. Recent-epoch rate estimation

A rate is **normal-rate API dollars per meter point**.

- Spend events are added to each matching plan window's `pending` bucket as raw nominal slices.
- A meter reading is compared with the previous one: normal rise, reset, unexplained drop/adjustment, or jitter.
- Meter movement accumulates in a **chunk** with the spend that was pending for it. Zero-delta readings keep pending spend for the next visible tick. A chunk closes into a clean observation at `confidentPoints` (5 by default).
- **Provisional** estimates are shown from `provisionalPoints` (3) while a chunk is still open.
- Each observation is `normalizedUsd / points`, where every spend slice was divided by the promo multiplier active at that slice's timestamp.
- Only clean observations inside the limit's recency horizon count: last 72h for 5-hour, 14 days for weekly, 30 days for monthly (configurable). They are weighted by movement × exponential recency (`halfLifeHours`).

Uncertainty band: rounding, independent stretches and spread:

```
roundingError = sqrt(observationCount) / totalPoints
spreadError   = (maxRate - minRate) / (2 * weightedMedianRate)
error         = min(0.9, max(roundingError, spreadError))
band          = [min(rate * (1 - error), minObservedRate), max(rate * (1 + error), maxObservedRate)]
```

A prior (chart / published / shared / user) is labelled `prior` until `confidentPoints` of recent clean movement agree, at which point the epoch becomes `measured`.

### 2. Promotions and silent changes

- Known promos are dated multipliers: on → off automatically by timestamp. Claude's 2026 holiday offer is `times: 2` (usage counted half).
- Promo normalisation happens per spend slice; `effectiveRate = normalRate × activeMultiplier`.
- Observations keep raw nominal slices. Editing the promo registry (or applying an investigation verdict with `applyInvestigationVerdict`) calls `repricePromos`, which re-normalises every stored observation, pending slice and open chunk. An estimate computed later also reprices on the fly, so even a raw registry edit is reflected.
- **Epoch changes:** a clean stretch further than `changeTolerance` (25%) from the current reference rate becomes a pending vote. Two agreeing pending votes within the recency horizon close the old epoch and open a new one from the first vote. Pending votes expire when they fall outside the recency horizon.
- **Unattributed usage:** if a measured epoch's recent chunk moved significantly more points than tracked spend explains (positive gap above tolerance or ratio), an `unattributed-usage` warning is raised. Persistent gaps still become pending observations, so a real rate cut, promo extension or persistent hidden usage cannot hide forever; it is visibly confirmed as a new epoch and treated conservatively.
- **Reset classification:** a later reset time counts only when the old reset has passed or usage dropped. Missing `resetsAt` is supported: a material drop or a gap longer than the window is treated as a reset; tiny drops (≤ `meterJitterPoints`, default 0.25) are ignored as jitter. A drop without reset evidence is an `unexpected-drop` adjustment, never negative spend.
- **Staleness / clock:** wall-clock passing `resetsAt` never zeros usage; a post-reset sample must confirm it. Samples older than `staleMeterMs` or further in the future than `maxFutureSkewMs` (when the host passes its clock to `addMeterSample`) fail closed. `usedNow` always returns the last observed usage.

### 3. Dollar caps, linked views, 5-hour rollover

A cap is stored once in **nominal API-list-price dollars** (work dollars). Every percent view is derived live:

```
points(limit) = capUsd / (normalRate(limit) × activePromoMultiplier)
```

- If the promo ends, the same dollars correspond to more points; the sliders move, the dollar cap does not.
- The 5-hour slider is a mixed number: `159% → 1× + 59%`; `200% → 1× + 100%`; `100% → 100%`. `splitRollover` handles floating-point snapping at exact multiples.
- `planCeiling` is the same math as admission: for each limit, subtract the safety margin (default 5 points), active lease reservations and pending spend, then convert the remaining points using the **conservative low** rate (`effectiveLow` / reservation rate). Non-rolling weekly/monthly limits bound the dollar cap; the 5-hour session rolls over and displays the ceiling as a mixed badge. If any non-rolling limit has no rate, or a meter is missing/stale, the ceiling is `null` (unknown), never guessed.
- Weekly/monthly limits never roll. A session-only plan is capped at the current session's room (no unlimited rollover).

### 4. Leases, reservations and enforcement

`admitLease` answers `start` / `wait` / `deny`:

- Validates the request; expires old leases; idempotent replay of the same id/request returns the existing active lease; a retry with a fresh id for the same run/app/plan returns the existing lease (same cap) or denies (different cap).
- Fails closed with no meter reading, stale/future-skewed readings, or a limit with no rate.
- For every non-rolling limit: `used + reservedByActiveLeases + pendingSpend + requested ≤ 100 − safetyMargin`, using the conservative reservation rate.
- The rolling 5-hour limit may exceed current room (it will wait for future windows) but cannot start while current room is at/below zero: the result is `wait` with a refill estimate (works even when `resetsAt` is `null`, using the last observed reset or now + one window).
- Reservations count each active lease's remaining cap (`capUsd − spentUsd`) plus the tracker's pending spend; expired/released leases free room immediately.

`recordSpend`:

- Rejects duplicate ids against a durable prefixed `spendIds` map (the bounded history ring can trim old events without forgetting ids).
- Validates lease linkage loudly: an unknown `leaseId` throws; a lease belonging to another run/app or plan throws. If `leaseId` is omitted and the run/app holds exactly one active lease on that plan, the event is attributed to it automatically.
- Updates that lease's own `spentUsd`; returns `remainingUsd` and `overCap`, and raises one `lease-cap` signal when crossed.

`evaluateLease` returns `continue` / `wait` / `stop` for a running lease:

- Stop at the dollar cap (from the run's own spend).
- Stop when a non-rolling limit's projected usage (`used + others' reservations/pending + this lease's remaining cap converted at today's conservative rate`) would exceed the safety line. This re-checks the admission contract when a promo ends mid-lease or a rate is revised down.
- Wait for the 5-hour refill when the current session has no room (again `resetsAt` or estimate).
- Fail closed on stale/missing meter or missing rate.
- `switchLease` atomically admits a backup lease while excluding the old one, and only releases the old lease if the replacement succeeds.

### 5. Anomaly signals and the T3 investigation loop

Signals include `unattributed-usage`, `rate-mismatch`, `promo-boundary-mismatch`, `unexpected-drop`, `stale-meter`, `epoch-opened`, `prior-confirmed`, `rate-change-confirmed`, `lease-cap`.

- Chunk-level anomaly checks avoid per-tick false positives on lumpy but clean spend.
- `buildEvidencePacket` includes estimates (including provisional/live chunks), observations, `liveChunks`, recent samples, recent spend (run ids pseudonymised by default), active promos, and actionable unresolved anomalies. `acknowledgeSignal` / `resolveSignal` remove resolved noise from `openAnomalies`.
- `buildInvestigationPrompt` produces a self-contained T3 Code thread prompt; the agent replies with a JSON verdict.
- `parseInvestigationVerdict` extracts that verdict from bare JSON, fenced blocks, or surrounding prose.
- `applyInvestigationVerdict` is for a **user-confirmed** verdict: adds validated promos and reprices stored observations, or applies `suggestedNormalRate` as a user correction.

### 6. Clock and wakeups

`nextWakeups(state, now)` lists sorted future deadlines: lease expiries, meter staleness, 5-hour refill estimates, promo starts and ends. Hosts should pass their clock to `addMeterSample` so future-skewed samples are rejected; state stores a monotonic `revision` so derived views can be cached.

---

## What the audits changed

The first implementation passed its own tests and still had real flaws. Three independent subagent audits were run under an adversarial "assume it is naive and has failure modes" brief; reports are kept in [`docs/audits/`](docs/audits/) and fixes/remaining gaps are tracked in [`docs/AUDIT-RESPONSE.md`](docs/AUDIT-RESPONSE.md).

Highlights fixed after the audits:

- Rate increases (negative gaps) are no longer discarded as contamination; both directions can confirm a new epoch.
- Hidden usage raises a chunk-level anomaly; lumpy clean spend no longer false-positives on single ticks.
- Pending epoch votes expire with the recency horizon.
- `resetsAt: null` resets, long-gap rollovers and tiny meter jitter are classified correctly.
- Short 3-point stretches no longer become full observations on reset; opening usage/spend of the new window is attributed when the old reset time is known.
- Spend reconciliation uses pending buckets populated at `recordSpend` time, so late/boundary-timestamp spend is never lost and bounded history trimming never breaks learning, reservations or dedupe.
- Durable `spendIds` dedupe survives ring trimming; lease-id typos / foreign-run spend fail loud.
- `evaluateLease` revalidates the safety margin when promos end or rates fall mid-lease.
- Wall-clock passing `resetsAt` no longer zeros usage; future-skewed samples are rejected with a host clock; stale displays do not block forever.
- Ceilings, admission and evaluation share one conservative reservation math and include active leases/pending spend.
- Promo edits / investigation verdicts reprice raw slices; companies match case-insensitively; duplicate identical offers are rejected; date-only promos are UTC days.
- Idempotent admission, one active lease per run/app/plan, collision-free auto ids, prototype-safe lease ids, config/snapshot validation and bounded signal history.
- Evidence packets include provisional chunks and live estimates, pseudonymise run ids, support ack/resolve, and have a verdict parser/applier.

Remaining architectural limits are listed at the end of [`docs/AUDIT-RESPONSE.md`](docs/AUDIT-RESPONSE.md); the most important is that this is a pure in-process library — a single owning local service/transactional store is still needed to coordinate three Electron apps simultaneously.

## Project layout

```
src/
  types.ts        JSON-serialisable shapes + defaults/validation
  promos.ts       dated promo multipliers, slice normalisation
  plans.ts        plan/limit helpers, published priors, 5-hour mixed rollover
  rates.ts        recent-epoch estimator, uncertainty bands, priors
  reconcile.ts    meter delta classification, streaming chunks, learning, stale signals
  budget.ts       ceilings, linked cap views, leases, reservations, evaluate/switch
  evidence.ts     evidence packets, prompts, signal ack/resolve, verdict parse/apply
  repricing.ts    re-normalise stored observations after promo edits
  schedule.ts     next-wakeup planner
  engine.ts       createEngine, recordSpend, addMeterSample, serialization
  cli.ts          demo + fixture replay CLI
  state.ts        revision/prototype-safe helpers
test/             unit + audit regression tests
fixtures/         replay fixture
docs/audits/      three independent audit reports
explainer/        self-contained HTML explainer
```

## License

MIT (see `LICENSE`). Published plan figures are prior estimates; see the original data sources cited in `plans.ts` and `promos.ts`.
