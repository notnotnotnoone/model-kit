# Model Kit

**The linked budget control and plan-rate engine behind the Token Suite.** Model Kit gives Token Build and Token Solve one shared way to answer: *how much may this run spend, and what does that mean on each plan limit?*

The user-facing piece is the **linked budget control**: one canonical dollar cap, with every slider showing the same value in a different unit — `% of 5-hour`, `% of weekly`, `% of monthly` — moving together as you drag. The 5-hour slider is a mixed number (`159% → 1× + 59%`). Underneath it is the **budget broker**: plan rates, dollar caps, conservative reservations, leases, concurrent-run accounting, stop/wait/switch decisions, 5-hour rollover, and a lease ledger for every run/app.

**Priors (`mypriors.com/api/v1/subsidies`) is the primary source for plan value and dated promotions.** Local meter measurement stays as a backup (for plans Priors doesn't cover or when it is unavailable) and as an inconsistency sensor: if a clean local stretch disagrees with Priors, it raises a signal and evidence for a T3 Code agent instead of rewriting the rate.

No desktop UI, Electron, network or credentials are required for the core.

![Model Kit explainer — hero](docs/assets/explainer-hero.png)

---

## Quick start

Requires Node 22.19+ (native TypeScript execution is used for tests and the source CLI).

```bash
npm install
npm test            # unit + regression + host tests (Node's built-in test runner)
npm run build       # emit dist/*.js + .d.ts
npm run sync-priors # refresh src/priors-snapshot.ts from mypriors.com (optional, network)
npm run deck        # reference host + guided Flight Deck at http://127.0.0.1:4317
npm run demo        # Priors-primary Claude Pro / 2x holiday offer scenario
node dist/cli.js demo
node dist/cli.js replay fixtures/opencode-admission.json --json
```

Open `explainer/index.html` for the visual explainer.

![Model Kit interactive linked-slider lab](docs/assets/explainer-lab.png)

---

## Flight Deck — reference host and demo

`npm run deck` starts the **reference host** and serves the **Flight Deck** at <http://127.0.0.1:4317>. It is a complete day inside the budget broker: meters, spend, the Token Suite apps and the T3 Code agent are simulated, while the engine, SQLite persistence, single-writer service, scheduler, SSE stream and Priors poller are real. No credentials or wallet are needed. The host polls the live Priors API every 6 hours (first poll on start) and keeps the bundled snapshot if the network is unavailable.

- **Guided tour (8 beats):** morning rates → linked cap → start/wait/deny → the day spends → the promo cliff at midnight → meter vs. tracker mismatch with an evidence packet, T3 prompt and confirmed verdict → switch/renew/release/expire handoff → local backup mode and back. Every public feature is exercised; then free play unlocks the same controls the API exposes.
- **Host capabilities:** SQLite-backed engine state, meta and activity log; all-or-nothing mutations; Priors polled on a regular interval with poll history, failure streak and last-good snapshot; scheduler loop for lease expiry and stale meters; Server-Sent Events so the UI refreshes when the background poller writes.
- **Docs:** [`docs/HOST.md`](docs/HOST.md) covers the API, environment variables, persistence model, poll semantics and simulation rules.

```bash
npm run deck                                  # http://127.0.0.1:4317, db at host/data/deck.sqlite
npm run deck -- --port 4400 --no-poll         # args pass through to host/server.mjs
DECK_PRIORS_POLL_MS=900000 npm run deck       # poll Priors every 15 minutes (env, min 5 s)
```

![Model Kit Flight Deck — after Beat 4, the day spends](docs/assets/flight-deck.png)

### How it works, in plain terms

Priors supplies the price side (what a plan is worth, and which dated offers change it). Meters and app spend reports supply the usage side. The broker turns a price into a dollar cap, a cap into percent on each plan limit, and a percent into a yes/no answer for each run.

The one-page map:

```mermaid
flowchart TD
  PRICE["1 · PRICE SIDE<br/>Priors: what is a plan worth?<br/>Out: dollars per point + low/high band"]
  METER["METER READINGS<br/>how full is each plan limit right now?"]
  SPEND["SPEND REPORTS<br/>what do the apps say they used?"]
  START["2 · MAY THIS RUN START?<br/>Out: START · WAIT · DENY"]
  LEASE["3 · RUN PERMIT (lease)<br/>dollar cap · spent so far · expiry"]
  EVAL["4 · IS THIS RUN STILL SAFE?<br/>Out: CONTINUE · WAIT · STOP"]
  RECON["5 · RECONCILE<br/>waiting spend + meter movement<br/>→ clean price observations"]
  SURP["6 · SURPRISE CHECK<br/>Does the meter agree with the price?<br/>Does tracked spend explain the meter?"]
  ASK["7 · ASK A PERSON OR AGENT<br/>evidence packet + prompt → verdict.<br/>Only a confirmed verdict changes prices."]
  HOUSE["8 · HOUSEKEEPING<br/>renew · release · switch · expire<br/>wake at resets, expiries, offer edges"]

  PRICE --> START
  PRICE --> EVAL
  PRICE --> HOUSE
  METER --> START
  METER --> EVAL
  METER --> RECON
  SPEND --> RECON
  START -->|"START"| LEASE
  LEASE --> EVAL
  EVAL -->|"CONTINUE"| SPEND
  EVAL --> HOUSE
  RECON --> SURP
  SURP -->|"all agrees"| PRICE
  SURP -->|"something looks off"| ASK
  ASK -->|"after a confirmed fix"| PRICE
```

**The full logic — every rule and every branch, written as plain-language pseudocode inside flowcharts — is in [`docs/FLOWCHART.md`](docs/FLOWCHART.md).**

---

## Priors is primary

`createEngine()` starts with the bundled Priors snapshot (`src/priors-snapshot.ts`, generated by `scripts/sync-priors.mjs`). A live host can refresh it on its own schedule:

```ts
import { fetchPriors, applyPriorsSnapshot } from "model-kit";

const fresh = await fetchPriors();       // https://mypriors.com/api/v1/subsidies
applyPriorsSnapshot(state, fresh, Date.now());
```

What Priors supplies:

- `companies[].plans[]`: `{ name, feeUsd, valuePerDollar, models[] }`
- `promotions[]`: dated multipliers — e.g. `anthropic`, `multiple: 2`, `from: 2026-12-21T19:00:00Z`, `until: 2027-01-04T00:00:00Z`, scope `Pro, Max, Ultra, Team + seat-based Enterprise`
- `resets[]`, `sources`, `fields`, `date`, `version`

How Model Kit turns that into dollars per point:

```
normalValuePerDollar = valuePerDollar / activePromoAtSnapshotDate
normalMonthlyUsd     = feeUsd × normalValuePerDollar
normalRate           = normalMonthlyUsd × windowShare / 100
effectiveRate(now)   = normalRate × activePromo(now)
```

`windowShare` is how much of the plan's monthly value one full window of a limit buys:

| Plan family | 5-hour session | Weekly | Monthly |
| --- | --- | --- | --- |
| OpenCode Go / Go Plus | 20% | 50% | 100% |
| Claude plans | `claudeSessionShareOfWeekly` × weekly share (default 0.14) | 1 / 4.345 | — |
| Google AI plans | — (not published) | 1 / 4.345 | — |

Priors gives plan-level monthly value, not a 5-hour/weekly split, so the Claude 5-hour share is an explicit configurable approximation (`claudeSessionShareOfWeekly`); everything else is derived from Priors or published plan splits. Update that one number if you have a better window ratio.

Snapshot example (`2026-12-31`, version `fb97a4d645de`): Claude Pro is `$20/mo × 93.4x = $1868/mo` with the 2× offer counted → normal `$934/mo`:

- weekly normal: `$2.151/1%`; effective during the offer `$4.301/1%`
- 5-hour normal: `$0.301/1%`; effective during the offer `$0.602/1%`

When the Priors promotion ends, `promoMultiplier` drops to 1 automatically: the same dollar cap becomes more percent points, and `planCeiling()` re-evaluates at the new rate.

`estimateRate()` returns `source: "priors"`, `confidence: "primary"`, the active `promoMultiplier`, effective and low/high bands (using `priorUncertaintyRatio` for conservative reservation), and a note explaining the conversion.

### Local backup and inconsistency sensor

If `state.priors` is `null` (explicit local-only mode) or Priors has no figure for that plan/window, `estimateRate()` falls back to the audited local estimator: recent clean meter movement vs tracked token spend, dated promo normalisation, confidence tiers and epoch switching. `seedPublishedRates` supplies the old chart fallbacks for offline/local mode.

When Priors *is* present, local clean observations are still recorded (the backup stays warm) and compared with the Priors expected normal rate. If a clean observation disagrees by more than `inconsistencyTolerance` (default 25%):

- a `prior-mismatch` warning is written with `expectedNormalRate`, `observedNormalRate`, relative difference, points, Priors date/version and active promos;
- the Priors rate is **not** silently changed;
- `acknowledgeSignal` / `resolveSignal` and the T3 Code investigation prompt let an agent decide whether Priors is stale, a promo changed, something outside the tracked apps is spending, or the meter is wrong.

```ts
createEngine({ priors: null })   // local estimator only (docs/tests of old backup)
createEngine()                    // Priors snapshot primary + local sensor/backup
```

---

## Core API tour

```ts
import {
  createEngine, fetchPriors, applyPriorsSnapshot,
  addMeterSample, recordSpend,
  estimateRate, planCeiling, budgetView,
  admitLease, evaluateLease, switchLease,
  buildEvidencePacket, buildInvestigationPrompt,
  nextWakeups,
} from "model-kit";

const state = createEngine({ now: Date.now() }); // Priors snapshot + its dated promotions

// 1. Meter readings (live usage; Priors does not know this)
addMeterSample(state, {
  tool: "claude", plan: "Claude Pro", window: "five_hour", kind: "session",
  at: now, usedPercent: 42, resetsAt: reset5h, source: "t3",
}, now);

// 2. Spend reported by an app (nominal API-list-price dollars)
recordSpend(state, {
  id: "evt-1", at: now, app: "token-solve", runId: "proof-7",
  tool: "claude", plan: "Claude Pro", usd: 1.85, model: "claude-opus-5-6",
});

// 3. Priors-primary rate + linked slider views
estimateRate(state, "claude", "Claude Pro", "five_hour", now);
budgetView(state, "claude", "Claude Pro", "five_hour", 5, now);
// { percent, points, extraWindows, remainderPercent, effectiveRate, ... }

// 4. What may the next run hold? Then admit/evaluate a lease
planCeiling(state, "claude", "Claude Pro", now);
const admission = admitLease(state, {
  id: "lease-1", runId: "proof-7", app: "token-solve",
  tool: "claude", plan: "Claude Pro", capUsd: 5,
}, now);
if (admission.admitted) {
  const verdict = evaluateLease(state, "lease-1", Date.now()); // continue | wait | stop
}

// 5. Refresh Priors when you want; promote a user-confirmed promo/rate fix
// applyPriorsSnapshot(state, await fetchPriors(), Date.now());

// 6. Inconsistency or anomaly? Build the evidence packet + T3 prompt
const packet = buildEvidencePacket(state, "claude", "Claude Pro", "five_hour", now);
const prompt = buildInvestigationPrompt(packet);

// 7. Next wakeup times for a scheduler
nextWakeups(state, now); // lease expiry, stale meter, session refill, promo edges
```

### Main exports

| Area | Functions |
| --- | --- |
| Priors (primary) | `fetchPriors`, `normalizePriors`, `priorsPromos`, `windowShareFor`, `priorsPlanMatch`, `priorsRateEstimate`, `PRIORS_SNAPSHOT`, `PRIORS_API_URL` |
| Engine | `createEngine`, `applyPriorsSnapshot`, `resolveConfig`, `serializeState`, `deserializeState`, `recordSpend`, `addMeterSample`, `scanForStaleMeters` |
| Promos / plans | `HOLIDAY_PROMO` (local fallback), `activeMultiplier`, `activePromos`, `promoBoundaries`, `validatePromo`, `validatePromos`, `splitRollover`, `formatMixedPercent`, `publishedNormalRate` |
| Rates | `estimateRate`, `allRateEstimates`, `seedPriorRate`, `seedPublishedRates`, `recentRate`, `weightedMedian`, `recentCleanObservations`, `recentRepricedObservations`, `repriceObservation`, `epochReferenceRate`, `reservationRate` |
| Reconciliation | `processMeterSample`, `classifyMeterDelta`, `learnObservation`, `latestSamplesForPlan`, `latestSampleForWindow`, `staleMeterSignals`, `detectStaleMeters`, `repricePending`, `repriceChunk` |
| Budget | `planCeiling`, `budgetView`, `admitLease`, `evaluateLease`, `switchLease`, `releaseLease`, `renewLease`, `expireLeases`, `reservedPointsForWindow`, `activeLeases` |
| Investigation | `buildEvidencePacket`, `buildInvestigationPrompt`, `investigationTitle`, `parseInvestigationVerdict`, `applyInvestigationVerdict`, `acknowledgeSignal`, `resolveSignal` |
| Ops | `repricePromos`, `nextWakeups` |

---

## Budget math that still belongs to us

Priors can price a plan; it cannot enforce a run. These pieces remain the core:

### Linked dollar cap and 5-hour rollover

A cap is stored once in **nominal API-list-price dollars**. Every slider view is derived live:

```
points(limit) = capUsd / effectiveRate(limit, now)
```

- 5-hour is a mixed number: `159% → 1× + 59%`, `200% → 1× + 100%`, `100% → 100%` (`splitRollover`).
- Weekly and monthly do not roll.
- `planCeiling` uses the same conservative math as admission: for each limit subtract the safety margin (default 5 points), active lease reservations and pending spend, convert the remaining points using the low end of the Priors rate band, and pick the tightest non-rolling limit. The 5-hour ceiling is shown as a mixed badge. Missing/stale meters or no rate → `null` (unknown), never guessed.

### Lease admission, evaluation and switching

- **Admission (`start` / `wait` / `deny`)**: every non-rolling limit must fit `used + reservedByActiveLeases + pendingSpend + requested ≤ 100 − safetyMargin`, at the conservative reservation rate. The rolling 5-hour limit can roll into future windows but cannot start with no current room; the answer is `wait` with a refill estimate (works with `resetsAt: null`). No meter, stale/future-skewed meter or no rate fails closed.
- **Idempotency**: same id + request returns the existing active lease; one active lease per run/app/plan; fresh-id retries return the existing lease or deny for a different cap; auto ids avoid collisions.
- **Spend (`recordSpend`)**: durable prefixed id dedupe survives history trimming; unknown `leaseId` or a run/app/plan mismatch throws; omitting `leaseId` attributes to the run's one active lease on that plan. Each event updates that lease's own `spentUsd` and can raise one `lease-cap` signal.
- **Evaluation (`evaluateLease`)**: stop at the lease's dollar cap; stop when a non-rolling limit's projected claim (`used + others + remaining cap at today's conservative rate`) would breach the safety line — this catches a promo ending mid-lease; wait for the 5-hour refill when the current session has no room; stale/no-rate/expired fails closed. `switchLease` admits a backup excluding the old lease, and releases the old only if the new one starts.
- **Reservations** use the tracker pending bucket (spend logged at `recordSpend` time), so late/boundary-timestamp spend and trimmed history cannot hide spend.

### Meter reconciliation (shared by backup and sensor)

Meter samples go through validation, reset/jitter classification, bounded sample history, stale/future-skew checks and pending spend buckets. A clean chunk closes into an observation at 5 points; closed observations feed the local backup epoch estimator and the Priors inconsistency sensor. `usedNow` never zeroes on wall-clock `resetsAt` alone; a post-reset reading is required. Null `resetsAt` drops or gaps longer than the window are resets; tiny drops are jitter; a known-reset drop is an `unexpected-drop` adjustment.

### Signals, evidence and T3 Code

Signals include `prior-mismatch`, `unattributed-usage`, `rate-mismatch`, `promo-boundary-mismatch`, `unexpected-drop`, `stale-meter`, `epoch-opened`, `prior-confirmed`, `rate-change-confirmed`, `lease-cap`.

`buildEvidencePacket` includes primary/local estimates, observations, live provisional chunks, recent samples, recent spend (run ids pseudonymised by default), promos, active anomalies and Priors metadata. `acknowledgeSignal` / `resolveSignal` clear resolved noise. `parseInvestigationVerdict` extracts an agent's JSON verdict; `applyInvestigationVerdict` applies a **user-confirmed** promo list (validated, deduped, repriced) or a user normal-rate correction.

### Clock and wakeups

`nextWakeups(state, now)` returns sorted future deadlines: lease expiry, meter staleness, 5-hour refill estimates, promo start/end. Pass the host clock as the third argument to `addMeterSample(state, sample, now)` so future-skewed samples are rejected. State carries a `revision` for caching derived views.

---

## What the audits changed

The local estimator, ledger and budget code was audited by three independent subagents under an adversarial brief. Their reports are kept in [`docs/audits/`](docs/audits/) and the finding-by-finding response in [`docs/AUDIT-RESPONSE.md`](docs/AUDIT-RESPONSE.md). Those fixes still protect the backup estimator and the shared ledger/budget code. The main architectural change since then: **Priors replaces the local estimator as the primary plan-rate source**, while the local estimator becomes a fallback and inconsistency sensor.

## Project layout

```
src/
  priors.ts           Priors API client, promo conversion, window shares, primary estimates
  priors-snapshot.ts  bundled snapshot generated by scripts/sync-priors.mjs
  types.ts            JSON-serialisable shapes, Priors/Promo/Meter/Lease/Estimate types
  promos.ts           dated promo multipliers, slice normalisation
  plans.ts            plan/limit helpers, legacy published fallbacks, 5-hour mixed rollover
  rates.ts            Priors primary -> local recent-epoch backup estimator
  reconcile.ts        meter delta classification, pending chunks, learning, prior-mismatch sensor
  budget.ts           ceilings, linked cap views, leases, reservations, evaluate/switch
  evidence.ts         evidence packets, prompts, signal ack/resolve, verdict parse/apply
  repricing.ts        re-normalise local backup observations after promo edits
  schedule.ts         next-wakeup planner
  engine.ts           createEngine, applyPriorsSnapshot, recordSpend, addMeterSample, serialization
  cli.ts              demo + fixture replay CLI
  state.ts            revision/prototype-safe helpers
host/
  server.mjs          reference host: HTTP API, SSE change stream, static Flight Deck, CLI
  service.mjs         BrokerService: single writer, rollback, Priors poller, scheduler, simulator
  store.mjs           SQLite store (engine snapshot, meta, activity log, poll history)
  public/             Flight Deck UI (index.html, styles.css, app.js) — no build step
scripts/sync-priors.mjs  refresh the bundled Priors snapshot
test/                 unit + audit regression + Priors tests, host.test.mjs (host + 8-beat day)
fixtures/             replay fixture
docs/audits/          three independent audit reports
explainer/            self-contained HTML explainer
```

## Known boundaries

Closed by the reference host (`host/`, `docs/HOST.md`):

- **One owner and durable transactions.** `BrokerService` is the single writer. Each mutation runs through the engine and is committed atomically with its activity event to SQLite; if the engine or the commit throws, memory is restored from the pre-mutation snapshot. Restarting resumes the clock, cap, leases, signals, dedupe set and poll history.
- **Priors refreshed on a regular interval.** The host polls on start and then every `DECK_PRIORS_POLL_MS` (default 6 h). New snapshots are applied with `applyPriorsSnapshot`; identical snapshots are logged without a revision bump; failures keep the last good snapshot and increment a visible streak; manual polls use the same path. In local-only mode polls only cache the snapshot.
- **Daemon, scheduler and ingestion surface.** A scheduler loop acts on lease expiry and stale meters; the engine's `nextWakeups()` is exposed as a timeline; apps and sensors report spend and meter samples over the HTTP API (the simulated apps use that same path).
- **Revision consistency.** `detectStaleMeters` (a.k.a. `scanForStaleMeters`) now bumps `state.revision` when it adds signals, so revision-keyed caches notice.

Still open or deliberately bounded:

- **Multiple accounts and seats.** Plans are keyed by tool + plan name, so two Claude Pro accounts need separate engine states until an `accountId` dimension exists. `Tool` is still `claude | google | opencode` even though Priors covers far more companies.
- **Real provider adapters.** The host ships simulated apps/providers plus the HTTP ingest surface; reading real T3/provider logs or scraping provider meters is still an integration project. Meter polling cadence belongs to the host, and meter lag can still overshoot the safety margin slightly.
- **Window-share assumptions.** Priors gives plan-level monthly value and promotions, not live quota or per-window splits. Claude's 5-hour share remains the configurable `claudeSessionShareOfWeekly` (default 0.14 of weekly).
- **Local mode trusts the meter.** With Priors off, prices come from local stretches only — the Flight Deck shows the 50% weekly error caused by outside usage. Switching Priors back restores the snapshot's promo registry; user-confirmed promos added on top are not merged, so re-apply them if still valid.
- **Hidden usage vs. a quiet rate cut** remain indistinguishable; signals and evidence go to a human or T3 agent rather than silently repricing.
- **Security and multi-user deployment.** The host has no auth, TLS or CORS policy and binds `127.0.0.1` by default. Do not expose it to a network as-is. The package is `private`, and there is no CI workflow yet.

## License

MIT (see `LICENSE`). Priors data is credited to [Priors](https://mypriors.com/subsidies), SemiAnalysis and Real API Pricing; see `PRIORS_API_URL` and the snapshot metadata.
