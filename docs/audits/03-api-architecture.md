# Audit 03 — Architecture, API, product gaps and performance

Package: `C:\projects\products\model-kit` (v0.1.0, standalone TypeScript, ESM)
Auditor focus: how this behaves as the shared budget/ledger library for three Electron apps (TokenSolve, Token Build/Tokenuse, TokenShare) plus a future Model Kit dashboard.
Method: read all of `src/` (9 files), all of `test/` (7 files), `package.json`, `tsconfig.json`, the fixture, and the sibling `math-harness/model-kit` (README, `core/plans.ts`, `core/subsidies.ts`, `core/wallet.ts`, `server/worker.ts`) for the existing figures/Cloudflare context. Ran `npm test` (82/82 pass, ~20 s), `npm run typecheck` (clean), `node src/cli.ts demo --json`, `npm pack --dry-run`, and five throwaway probe/benchmark scripts from `%TEMP%` (nothing in the repo was edited except adding this report).

The core math is tidy and the tests do cover the happy paths of rates, promos, rollover and admission. Everything below is about what breaks once this leaves the unit-test bubble and becomes shared infrastructure for real money caps.

---

## Critical

### C1. There is no broker, owner, or validated durability contract — just a mutable JS object with an unchecked JSON snapshot
**Where:** `src/engine.ts:28-45` (`createEngine`), `src/engine.ts:114-122` (`serializeState` / `deserializeState`), `src/types.ts:237-248` (`EngineState`); every public function takes `state` as its first argument and mutates it in place (`src/budget.ts`, `src/reconcile.ts`, `src/rates.ts`).

**What is wrong / missing**
- The brief says "central ledger/budget broker". What exists is an in-process library. Three Electron apps and a dashboard cannot share one `EngineState`. If each imports the package it keeps three private ledgers; if each loads/saves one JSON file the last writer wins and one app's reservations vanish. There is no IPC protocol, no file lock, no single-owner daemon, no revision check on save, no transaction, no write-ahead log.
- Persistence is `JSON.stringify(state)` / `JSON.parse(json)` with a `version === 1` check only. `deserializeState('{"version":1}')` succeeds; the next `admitLease` throws `Cannot convert undefined or null to object`. `config.policies` missing also loads and only fails later when a rate is estimated. There is no schema validation, no migration, no integrity check, no handling of a newer version.
- `state.seq` looks like a revision counter but is not one. `admitLease` with an explicit `request.id` does not increment it (`src/budget.ts:481-496`), nor do `releaseLease`, `renewLease`, `expireLeases`, or direct edits to `promos`/`config`. Probe: admit with `id: "fixed"` + release leaves `seq` unchanged. Any cache keyed on `seq` serves stale data.
- Failures are not atomic. `processMeterSample` creates the tracker and pushes the sample (`src/reconcile.ts:400-406`) before validating `kind`; probe: a sample with `kind: "yearly"` throws after leaving a tracker and sample behind, and the window is then permanently poisoned (`Window ... was yearly, got session` on every valid sample).
- `now` is a parameter on nearly every function, defaulting inconsistently (`createEngine` → `0`, `releaseLease` → `Date.now()`, `seedPublishedRates` → `0`).

**Why it matters:** Dollar caps are only safe if exactly one ledger decides reservations. Split brain between TokenSolve and Token Build means both admit against the same room. A crash mid-write or a corrupt/old snapshot silently resets leases and spend. This is the single biggest blocker to shipping to three apps.

**Fix:** Define and own a runtime boundary, not just functions.
- Either a single broker owner (a small local service/utility process, or "first window is the daemon" with IPC) that holds the state and exposes admit/charge/evaluate/query commands with an idempotency key and a monotonic `revision`; or, if it stays embedded, `createLedger({ storagePath, clock, now })` that persists to SQLite (WAL) or an append-only journal, validates via schema (zod or hand guards) on load, bumps `revision` on every mutation, and returns a typed error on migration gaps.
- Make the public mutators transactional: validate all inputs before mutating (`processMeterSample` must not touch `trackers`/`samples` until the sample is accepted).
- Inject one clock at construction; stop passing unrelated `now` values (see M1).

---

### C2. Bounded global history silently breaks idempotency and reconciliation once the caps are reached
**Where:** `src/engine.ts:64-74` (duplicate check, then `slice(-maxStoredSpendEvents)`), `src/reconcile.ts:406-411` (sample push/evict), `src/reconcile.ts:426-429` (`state.spend.filter(...)` per meter tick), `src/reconcile.ts:538-545`, `src/engine.ts:80-84` (`lease.spentUsd += event.usd`).

**What is wrong / missing**
- Spend dedupe is `state.spend.some(e => e.id === input.id)` against a ring trimmed to the last `maxStoredSpendEvents` (5,000). Once an id is evicted, replaying it is accepted as new. Probe (cap 3, replay `s0` after it was trimmed): accepted, `lease.spentUsd` went $4 → $5. Retries, app restarts or a re-delivered IPC message double-charge leases and totals. The same ring is the only dedupe for meter samples (none at all there; a replayed old sample is "ignored" for delta but still appended to `state.samples` — probe: 4 → 6 samples for one out-of-order plus one duplicate).
- The ring is global across plans and ordered by insertion, not by event `at`. A lagging meter poll reconciles by scanning `state.spend`. If more than 5,000 events arrived since (busy suite, per-step spend events, another chatty plan), earlier events that the meter reflects are gone, so `expectedPoints` is undercounted. Probe (cap 5, 20 one-point ticks logged before the poll sample): false `unattributed-usage` **and** `rate-mismatch`, chunk rejected, nothing learned. That is a correctness bug, not just data loss.
- The same trim pattern copies the whole buffer on every event past the cap (`slice(-5000)`), measured at 0.48 ms/event at 20k retained vs 0.014 ms at 500.

**Why it matters:** Idempotency and exact reconciliation are the two properties a ledger has to keep under load. Both fail exactly when volume is high, and the failures are silent or misdiagnosed as provider anomalies, which then trigger the T3 investigation flow with bad evidence.

**Fix:**
- Separate the idempotency index from the payload log: a bounded durable set/LRU of seen ids (or unique key in SQLite) that outlives the event payload, plus per-key aggregates. Make `recordSpend` return `{ duplicate: true, event }` for replays instead of throwing or double-charging.
- Move reconciliation accounting onto the tracker: when spend is recorded, fold it into a per-`(tool, plan, window?)` pending aggregate; `processMeterSample` then reads only that aggregate instead of scanning a global buffer. Events can still be spilled to an append-only log for audit/evidence, trimmed independently.
- Never let one plan's volume evict another plan's unreconciled events. Cap by key or archive to durable storage.

---

## High

### H1. The dashboard promise (`planCeiling`) and the broker decision (`admitLease`) disagree by 25–50%
**Where:** `src/budget.ts:168-256` (`planCeiling`) vs `src/budget.ts:349-497` (`admitLease`), `src/budget.ts:268-299` (`reservedPointsForWindow`), `src/budget.ts:431-434` (`maxCapUsd`).

**What is wrong / missing**
- `planCeiling` is documented as "Most this plan may be given as a dollar cap right now", but it uses `effectiveRate` (the median), ignores other active leases and pending spend, and ignores the uncertainty band.
- `admitLease` uses `reservationRate(estimate)` = `effectiveLow` (25% lower for a prior, more for a wide band), subtracts all active leases' remaining caps and all spend since the latest sample, and may also fail with `wait`.
- Probe (OpenCode Go, seeded priors, session 10 / weekly 20 / monthly 30): ceiling says **$37.50**; `admitLease` for **$36.50** is denied with `maxCapUsd: $28.125`. After one active $10 lease, ceiling still says **$37.50**, while a $20 request is denied with `maxCapUsd: $18.125`.
- This is not only the conservative-band difference: with a measured confident rate (low = 0.8×), the ceiling still ignores leases, so a dashboard slider built on it offers budgets the broker refuses.

**Why it matters:** The future Model Kit dashboard and in-app budget sliders will show "up to $X" and the broker will reject anything near $X. Users and hosts lose trust; hosts may start calling `admitLease` repeatedly to discover the real number.

**Fix:** One function, two callers. Add `availableBudget(state, tool, plan, now, { excludeLeaseId? })` returning per-window available points, the conservative rate used, `maxCapUsd`, binding window, and `waitUntil` if blocked. Implement `planCeiling` as a presentation wrapper over it (or document separately as "headroom at mid rate") and add a contract test: for arbitrary states, `admitLease(cap <= ceiling.usd)` (when verdict is not `wait`) succeeds and `cap > ceiling.usd` fails; ceiling must move when leases are admitted/released.

---

### H2. No account/seat dimension, and plans/tools are hardcoded closed sets
**Where:** `src/plans.ts:3-18` (`Tool` is `"claude" | "google" | "opencode"`; `rateKey(tool, plan, window)`), `src/plans.ts:65-142` (three hardcoded plans), `src/reconcile.ts:125-142` (`trackerFor`), `src/rates.ts:17-21`, `src/types.ts:17-29`, `31-43`, `223-235` (no account on `MeterSample`, `SpendEvent` or `Lease`).

**What is wrong / missing**
- Identity is `(tool, plan, window)`. A developer with a work and a personal Claude Pro account (or two Google accounts) has both mapped to `claude|Claude Pro|five_hour`. Their samples interleave into one `WindowTracker`: drops look like resets/adjustments, rises from the other account look like unattributed usage, rate epochs mix, leases for account A reserve against account B, and the evidence packet mixes both.
- `PUBLISHED_WINDOWS` knows only Claude Pro, Google AI Pro and OpenCode Go. The sibling chart (`math-harness/model-kit/core/subsidies.ts`) lists Claude Max 5x, Google AI Ultra 5x/20x, OpenCode Go Plus and dozens more; none are representable as priors without hand-seeding each key. There is no plan catalog or `listPlans()`/`registerPlan()`; the dashboard would have to hardcode plan and window names, and the window naming is inconsistent across tools (`five_hour`, `gemini-5h`, `go_rolling`).
- `Tool` is a closed union; adding a provider means editing the library, and `TOOL_COMPANY` / `KIND_LABEL` assume the same three forever.

**Why it matters:** Multi-account is the normal case for the target user (personal + work), and "which plans do I have" is the first screen of any dashboard. Today the only workaround is inventing fake plan strings, which breaks priors, evidence and shared figures.

**Fix:**
- Add `accountId` (opaque string; optional for backward compatibility but always set by hosts) to `MeterSample`, `SpendEvent`, `Lease`, `RateEpoch`, tracker keys and `rateKey`. Add a test that feeds two accounts of the same plan interleaved and asserts independent trackers, rates and leases.
- Replace `PUBLISHED_WINDOWS` with a data-driven catalog: `registerPlan({ tool, plan, company, priceUsd, windows: [{ window, kind, priorRate, source, asOf }] })`, seeded from the subsidies chart / Cloudflare figures. Make `Tool` an open string with a default registry and let windows/kinds be declared rather than inferred (`?? "weekly"` in `src/rates.ts:323` and `src/rates.ts:220` should go).

---

### H3. Dollar caps are advisory at record time; no idempotent run admission, no backup-plan API, no lease lookup by run
**Where:** `src/engine.ts:58-104` (`recordSpend` always accepts and increments; cap signal is `severity: "info"`), `src/budget.ts:301-310` (`LeaseRequest` is one plan), `src/budget.ts:349-497`, `src/budget.ts:519-575` (`evaluateLease`), `src/engine.ts:95` ("Stop or switch it to its backup" — no such API exists).

**What is wrong / missing**
- There is no pre-flight charge. `recordSpend` accepts any positive `usd` even when `lease.spentUsd + usd > capUsd`; a host learns it overspent only after the model call, by calling `evaluateLease`. For a single large call the cap is exceeded before any check can run. There is no `authorizeSpend(leaseId, estimatedUsd, now)` / `reserveCharge` that fails closed and records the decision.
- Admission is not idempotent by run. Retrying `admitLease` with the same explicit id throws; retrying with a generated id creates a second reservation for the same `runId`. No lookup by `runId`/`app` (`activeLeases` filters only by tool/plan), so a host restarting a run cannot find its lease without walking `state.leases`.
- "Backup lists" from the brief do not exist. No `admitRun({ runId, plans: [primary, backup…] })`, no `switchLease(leaseId, plan)`, no preemption/priority when a higher-value run needs room. `reasons` mention a backup the library cannot execute.
- `recordSpend` increments `spentUsd` even on a released/expired lease and can raise a new `lease-cap` signal for it; there is no spend rejection or status transition on cap.
- No record of denials/admissions for audit; decisions exist only in the caller's return value.

**Why it matters:** The dollar cap is the product's core promise ("dollar caps enforced alongside the meter"). Without an atomic pre-charge and idempotent run admission, three apps retrying over IPC will either double-reserve (deadlocking themselves at the 5-hour line) or overshoot caps on big calls.

**Fix:**
- Add `authorizeSpend(state, { requestId, leaseId, usd, now })`: idempotent on `requestId`, returns `{ allow, remainingUsd, reason }`, increments a `reservedUsd` bucket, and emits a `warning`/`critical` `lease-cap` signal on refusal. `recordSpend` settles an authorization (actual ≤ estimate) and marks the lease `stopped` when `spentUsd >= capUsd`.
- Make admission idempotent on `(runId, requestId)` and return the existing lease on replay; add `findLeaseByRun(state, runId)` and `listLeases({ runId?, app?, status? })`.
- Add `admitRun(state, { runId, app, plans: LeasePlan[], now })` that tries plans in order using `availableBudget`, and `switchLease(state, leaseId, targetPlan, now)` that atomically releases the old reservation before reserving the new one (reporting `waitUntil` if none fit).

---

### H4. Promo normalization is frozen at ingest and cannot be repaired; a mis-cased `company` silently disables an offer
**Where:** `src/reconcile.ts:44-59` (`normalizedSpend`), `src/reconcile.ts:426-490` (normalized sums accumulated into chunks), `src/reconcile.ts:168-185` (observations keep only sums), `src/rates.ts:131-205` (estimate uses stored `normalRate`), `src/promos.ts:30-76`, `src/engine.ts:30`.

**What is wrong / missing**
- Normalization happens once, at ingest, using the promo list as of that moment. Observations and pending chunks store only `normalizedUsd` and `rate` totals — not the nominal spend segmented by promo version — so a later promo correction cannot re-score them.
- Probe: 5 weekly points at $4.70 with no promo registered → measured normal rate **4.70**. Adding the real 2× holiday promo afterwards (the exact action T3's investigation prompt is supposed to suggest) leaves stored `normalUsd` at 23.5, `normalRate` 4.70 and now computes `effectiveRate` 9.40. It should be 2.35 and 4.70. The next real chunk then disagrees and triggers a false rate-change epoch.
- `Promo.company` is a free string compared case-sensitively against `TOOL_COMPANY` values. Probe: `company: "anthropic"` never applies (`activeMultiplier` = 1) and validation passes. Nothing validates that a promo's company maps to any known tool, so typos fail silently.
- `validatePromos` allows unlimited overlapping promos that multiply (by design, tested), so two overlapping duplicates can produce a 4× multiplier with no warning, and there is no `setPromos` API to validate a replacement registry or version it.
- Promo boundaries are re-parsed with `Date.parse` on every `activeMultiplier` call (every spend event, every estimate).

**Why it matters:** Promo corrections are a first-class workflow in this product (anomaly → T3 investigation → "suggestedPromos"), and today applying the finding makes the numbers worse, not better. A silent no-op promo for the wrong-case company turns a real offer into false rate-mismatch signals.

**Fix:**
- Store on each chunk/observation either (a) nominal USD split by promo segment plus the promo registry version, or (b) enough to recompute from retained events; add `replacePromos(state, promos, now)` that re-normalizes open chunks and re-scores observations that overlap changed boundaries (and recomputes `normalRate` or forces re-estimation). At minimum, store `promoVersion` and start a new chunk when the registry changes.
- Validate `company` against the plan/company registry (canonicalize case; reject unknown companies) and reject exact duplicate/overlapping identical offers unless explicitly confirmed.
- Precompute `startsAt`/`endsAt` once on validated promos (the evidence packet already does this ad hoc in `src/evidence.ts:37-39`).

---

### H5. The shared-figures/Cloudflare loop and the real subsidy chart are missing; priors are hand-copied constants that will drift
**Where:** `src/plans.ts:65-142` (`CLAUDE_PRO_MONTHLY_NORMAL = (20 * 93.4) / 2`, Google/OpenCode constants, 7-entry `PUBLISHED_WINDOWS`), `src/types.ts:45` (`RateSource` includes `"shared"`), `package.json:14-18`.

**What is wrong / missing**
- `RateSource` lists `"shared"`, but nothing in the package fetches, validates, stores or produces shared figures. The sibling `math-harness/model-kit` already runs the Cloudflare Worker (`server/worker.ts`): `GET /figures` returns the 30-day median per `plan|kind` with a report count, `POST /report` accepts rate/fix reports with a per-day hashed sender, and `core/plans.ts` has `fetchFigures`, `borrowed`, `reportOf`, `sendReport` gated by an off-by-default sharing setting. None of that exists here, so the three apps have no way to improve priors for Claude's 5-hour window (the one figure that must be learned locally).
- The priors are frozen copies of chart rows with the 2× offer baked into a comment. `(20 * 93.4) / 2` is only correct while the copied chart value includes the offer; when the chart is refreshed without it (or the offer changes), the same line silently halves twice. There is no `asOf`, source URL or `offerAdjusted` flag on `PublishedWindow`, and no API to load a refreshed chart without a release.
- Only 3 plans are covered, with one blended value each; the actual chart has per-plan prices and per-model multiples (e.g. OpenCode Go depends on which models you use; Claude Max tiers differ). No plan price is stored, so the dashboard cannot show the value multiple ("$20 bought $X of list-price work") that the chart is about.
- No privacy/consent surface for contributing, and no validation for incoming figures.

**Why it matters:** Shared figures are the only way a new machine gets a Claude 5-hour prior before it has measured one, and the chart changes monthly. Hardcoded copies in four places (TokenSolve, Tokenbuild, TokenShare, dashboard) will diverge, and the "normal rate" split from promo is fragile.

**Fix:**
- Make priors data with provenance: `PublishedWindow { ..., normalRate, asOf, sourceUrl, method: "chart" | "published" | "figure", priceUsd?, offerAdjusted? }`, seeded from the subsidies data (replace `(20 * 93.4)/2` with explicit `chartMonthlyUsd`, `offerMultiplierAtCollection`, `normalMonthlyUsd`).
- Add `seedFromSharedFigures(state, figures, { now })` accepting the Worker's `[{ plan, kind, value, reports }]` and storing the result as a prior epoch with `source: "shared"` plus `reports`/`asOf` in provenance; only apply above a minimum report count and never overwrite a measured epoch.
- Add a pure `buildShareReport(state, { consent, now })` that strips runIds/timings and mirrors the existing Worker contract (`measured`, `fixes`), plus the same opt-in gate. Keep transport in the host.

---

### H6. The investigation loop is open: evidence omits the state that raised the anomaly, nothing can be acknowledged, and raw host identifiers leave the machine
**Where:** `src/evidence.ts:45-151` (`buildEvidencePacket`), `src/evidence.ts:62` (`allRateEstimates(...).find(...)`), `src/evidence.ts:115-119`, `122-133`, `154-180` (`buildInvestigationPrompt`, verdict schema at 171), `src/reconcile.ts:119-123` (signals have no status), `src/engine.ts:85-99` (`lease-cap`).

**What is wrong / missing**
- Evidence is built only from closed epochs (`currentEpoch` + `allRateEstimates`), not from the live estimate. Probe: after 4 clean points the live estimate is `{ rate: 0.3, confidence: "provisional" }`; the evidence packet for that window has `estimates: []`, and `investigationTitle` falls back to "weekly" for a 5-hour issue. The in-progress chunk, pending spend, and trackers — often the exact thing that raised `unattributed-usage` or `rate-mismatch` — are never included. It also calls `allRateEstimates` once per key (line 62), rebuilding every estimate each time.
- The prompt asks T3 to return JSON with `suggestedPromos` and `suggestedNormalRate`, but nothing parses, validates or applies that verdict. There is no investigation object, no link from a signal to a thread/result, no way to apply a confirmed promo (see H4) or prior.
- Signals have no acknowledgement or resolution state. `openAnomalies` is "every non-info signal in the last 24 h", so probe E shows `openAnomalies` containing two stale `rate-mismatch` entries plus `rate-change-confirmed`, which describes a completed change. The dashboard/T3 button will keep offering to investigate things already resolved.
- Privacy: `recentSpend` includes `runId` and `app` verbatim, and the prompt sends the packet to an agent instructed to search the web. `runId`/`app` are host-chosen free strings; in TokenSolve a runId is likely a problem title or task name, which is user content. `source` on samples/promos is also free text. The "no prompts, file paths or secrets" note is a comment, not an enforced guarantee; packet size is unbounded by any byte budget.

**Why it matters:** This is the human-facing loop the brief calls out ("anomaly signals + a T3 Code investigation button"). If the packet lacks the live chunk, the investigator sees no rate at all for the newest anomaly; if applying the answer is left to each host, three apps will implement it three ways; and sending runIds to a web-searching model is a privacy incident waiting to happen.

**Fix:**
- Build the packet from `estimateRate` (live provisional included) for every window of the plan, and add `tracker: { chunk, pending }`, active leases for the plan, and the relevant config/policy snapshot. Keep the epoch observations. Use a single `allRateEstimates` call and a `Map` if you keep it.
- Add `Signal` lifecycle fields (`status: "open" | "acknowledged" | "resolved"`, `acknowledgedAt`, `investigationId`) and `acknowledgeSignal(signalId, now)`; compute `openAnomalies` from that instead of age + severity. Emit a resolution event when a later epoch confirms or a chunk clears.
- Add `parseInvestigationVerdict(text)` (schema-validated) and `applyInvestigationVerdict(state, verdict, { now, confirm })` that calls `replacePromos`/`seedPriorRate` with provenance — never auto-applied without user confirmation.
- Redact by default: replace `runId`/`app` with opaque stable tokens (or hash), keep them only behind an explicit "include run names" option; bound the packet by byte size and surface a preview/consent step before sending anything off-machine.

---

### H7. Every ingest and query rescans full history, collections grow without bound, and there is no trustworthy revision to cache against
**Where:** `src/reconcile.ts:406-411`, `426-429`, `659-688`, `691-704`; `src/budget.ts:19-28`, `282-298`, `519-575`; `src/rates.ts:17-21`, `43-54`; `src/evidence.ts:60-66`, `104-119`; `src/engine.ts:71-74`; `src/budget.ts:50-58`, `481-496`.

**What is wrong / missing**
- Hot paths are linear or worse in total history:
  - `processMeterSample`: filters all of `state.samples` to count per key, `findIndex` + `splice`, then filters all `state.spend` (up to 5,000) for each window tick.
  - `estimateRate`: `currentEpoch` copies and reverses the epoch list, `recentCleanObservations` filters and sorts the epoch each call; called per window from `planCeiling`, `admitLease`, `budgetView` — i.e. every dashboard refresh recomputes all medians.
  - `reservedPointsForWindow` → `latestSampleForWindow` → `latestSamplesForPlan` scans all samples; and then scans every lease and every spend event. Admission does this per window.
  - `staleMeterSignals` is O(keys × samples) because for each key it calls `latestSampleForWindow` (full scan), plus scans leases per key, and `detectStaleMeters` scans `state.signals` per candidate signal.
  - `recordSpend` reallocates the whole spend array once at cap.
- Nothing is ever pruned except samples and spend: `state.signals` grows forever (`pushSignal` never trims), `state.leases` keeps every released/expired lease forever, `state.epochs` keeps every closed epoch and its observations, even for retired plans. `serializeState` therefore grows without bound.
- Measured (this machine, Node 22, indicative):

| State | Size | `recordSpend` | `addMeterSample` | `admitLease` | `planCeiling` (1 plan) | `detectStaleMeters` | `buildEvidencePacket` |
|---|---|---|---|---|---|---|---|
| 2 plans × 100 samples/key, 500 spend | 112 KB | 0.014 ms | 0.054 ms | 0.087 ms | 0.44 ms | 0.55 ms | 0.43 ms |
| 8 plans × 500 samples/key (8k), 5k spend | 1.68 MB | 0.043 ms | 0.32 ms | 0.79 ms | 0.10 ms | 4.63 ms | 0.81 ms |
| 24 plans × 500 samples/key (24k), 5k spend | 4.06 MB | 0.057 ms | 0.41 ms | 1.05 ms | 0.33 ms | 18.3 ms | 1.67 ms |
| 24 plans × 500 samples/key (24k), 20k spend | 5.56 MB | 0.475 ms | 0.52 ms | 1.46 ms | 0.20 ms | 18.6 ms | 1.54 ms |

  Ingesting 5k spend + 1.5k samples took 0.64 s (single plan) and 1.75 s for the 8-plan case. `detectStaleMeters` at 18 ms per poll × three apps polling every 5 s × a 4–5 MB `JSON.stringify` per save is real background CPU for a dashboard that is supposed to be always-on.

**Why it matters:** The host model is "poll every few seconds from three Electron apps plus a dashboard". The data structures assume a handful of samples and a few dozen events.

**Fix:**
- Keep O(1) indexes inside state (or alongside it in the broker): `latestByKey`, per-key sample ring buffers, per-key pending spend aggregate, leases indexed by `(tool, plan)` and by `runId`.
- Add a monotonic `revision` bumped by every mutator (including explicit-id admit, release, renew, expire, promo/config changes), and memoize `estimateRate` per `(key, revision, promo endpoint crossing)`; invalidate on mutation.
- Prune or archive released/expired leases, acked/old signals, retired epochs and old samples/spend to the durable journal; expose `compact(state, now)` and report state size. Don't keep `sample` history in the hot object at 500/key if evidence only reads the last 16.
- Add a performance smoke test (e.g. 24 keys × 500 samples) with budgets so regressions are visible.

---

## Medium

### M1. No clock, scheduler or "when should I wake up" contract; time defaults are inconsistent
**Where:** `src/engine.ts:28-29` (`now = 0`), `src/budget.ts:30-36` (`releaseLease` defaults `now = Date.now()`), `src/rates.ts:343` (`seedPublishedRates(at = 0)`), `src/budget.ts:19-28` (expiry only when someone calls `expireLeases`/`admitLease`), `src/reconcile.ts:691-704` (stale detection only when called), `src/budget.ts:457-478` (`waitUntil` computed then forgotten), `src/rates.ts:318-340` (prior `openedAt` defaults to 1970).

**What is wrong / missing:** Nothing computes the next relevant instant: earliest active-lease expiry, nearest `resetsAt` that will clear a `wait` verdict, when a meter becomes stale, promo start/end, when a measured observation ages out of `recentHours`/`staleAfterHours`. A host waiting on a `wait` verdict must set its own timer from `waitUntil`; a dashboard must poll blind or re-derive all of this from raw fields. `evaluateLease` does not expire leases or refresh anything (it treats `expiresAt <= now` as stop without writing the status), so callers see different status depending on which function they call. The inconsistent `now` defaults make "it works with Date.now()" and "it works with supplied now" diverge in subtle ways (e.g. calling `releaseLease` in a replay with synthetic timestamps without passing `now`).

**Why it matters:** Electron apps need to wake on a timer, not spin; and anyone integrating gets one of the defaults wrong.

**Fix:** Create the ledger with a single `now`/clock. Add `tick(state, now)` (expire leases, detect newly stale meters, expire observations/epoch staleness, emit promo-boundary events once) and `nextWakeups(state, now): Array<{ at, reason, key? }>` covering the items above. Default every `now` from the injected clock; never use `Date.now()` in one function and `0` in another.

---

### M2. Runtime validation and data structures are unsafe for cross-process input: bad snapshots load, bad events poison state, prototype-named lease ids misbehave
**Where:** `src/engine.ts:118-122`, `src/budget.ts:356` (`state.leases[request.id]`), `src/budget.ts:519-532`, `src/budget.ts:30-36`, `src/reconcile.ts:396-406`, `src/reconcile.ts:125-142`, `src/engine.ts:58-68`.

**What is wrong / missing**
- `deserializeState` accepts `{"version":1}` (crashes in `admitLease`) and a state without `config.policies`.
- No runtime guards for values that arrive over IPC/JSON: `tool` not in `TOOL_COMPANY`, unknown `kind` (crashes after mutating state, leaving a poisoned tracker, see C1), missing `plan`/`window`, non-string fields. TypeScript types do not protect a JSON boundary.
- `leases`, `epochs`, `trackers` are plain `{}` used as maps. `admitLease({ id: "__proto__" })` is rejected with a false "already exists", `evaluateLease(state, "toString")` returns a fabricated verdict (`verdict: "stop"`, `spentUsd: undefined`, `remainingUsd: NaN`) instead of throwing "Unknown lease", and `releaseLease(state, "toString")` returns `Object.prototype.toString` (probe 2). Hosts often use user/run-derived ids.
- `rateKey` joins with `|`; a plan name containing `|` collides with another tool/plan/window triple.

**Why it matters:** This package is meant to be driven by three apps, a CLI replay and a dashboard, i.e. JSON over process boundaries; a single malformed message or prototype-named id currently corrupts or bricks a meter window.

**Fix:** Add schema validation at load and at every public boundary (reject with typed errors before mutation), bump schema on change with a migration function, use `Map` or `Object.create(null)` for id-keyed collections, and either encode keys as JSON tuples or escape separators. Reserve/validate generated ids (`lease-*`, `sig-*`) so host ids cannot collide with them.

---

### M3. Delivery is not shippable: no README or explainer (both listed in `files`), no API contract docs, tests never exercise the built package and miss the failure classes above
**Where:** `package.json:8-25`, `test/*.test.ts` (all import `../src/index.ts`), `test/rates.test.ts:143-153`, `test/engine.test.ts:46-53`, `191-195`; repository root has no `README.md`, no `explainer/`, no `docs/`.

**What is wrong / missing**
- `npm pack --dry-run` ships 34 files, all `dist/*` (plus `package.json`). `"files"` lists `README.md` and `explainer`, neither exists. The brief names an HTML explainer as a deliverable; there is none. There is no README documenting state ownership, event ordering (spend must be recorded before a same-timestamp meter sample or it lands in the next tick), units (USD per meter point; percent vs dollars), required calls (`detectStaleMeters`, `expireLeases`), error modes, or migration.
- `npm test` runs `node --test test/*.test.ts` against source via Node 22 type stripping; the `dist/` that consumers actually import is never exercised. `"engines"` is absent even though tests/CLI need Node ≥ 22.18 to run `.ts` directly; `exports` has no explicit `"types"` condition.
- Test gaps line up one-for-one with the findings: no multi-account/interleaved-writer test, no promo-change test, no trim/dedupe test, no `planCeiling` vs `admitLease` contract test, no serialization-validation/migration test, no performance test, no privacy test on the packet. `test/rates.test.ts:143-153` ("does not let old observations dilute a recent one") passes only one observation to `recentRate` and then `void old`; the comment says "even if both are passed" but both are never passed, so the test asserts nothing about dilution. `test/engine.test.ts:191` is titled "prints help for unknown commands" but runs `help`. The CLI smoke tests spawn subprocesses, which is why 82 unit tests take ~20 s.

**Why it matters:** The three consuming apps cannot integrate from a package that has no README and no explainer, and the green suite gives false confidence because it never exercises the shipped build or the failure modes above.

**Fix:** Write the README (state ownership, event ordering, clock, required calls, a worked example per app) and the HTML explainer; fix `files`/`engines`/`exports.types`. Run CI as `npm run build && npm test` with tests importing the package entry (`dist` via exports) or a `test:dist` step, add the contract/property/perf tests named above, and replace the vacuous dilution test with one that actually passes old + recent observations and checks the weighted result.

---

## Top 5 obvious improvements

1. **Give the ledger one owner and a real durability contract.** A single broker process (or SQLite WAL / append-only journal with a file lock) behind a small command API, schema-validated load + migration, one injected clock, and a monotonic `revision` bumped on every mutation.
2. **Make capacity one function.** `availableBudget()` using the conservative rate, all reservations and pending spend; `planCeiling`, `budgetView`, `admitLease` and the dashboard all call it. Contract-test `admit(cap ≤ ceiling)`.
3. **Split the event log from hot aggregates and make every ingest idempotent.** Per-key pending spend/latest-sample indexes, durable spend/sample id dedupe, replay returns "duplicate" instead of throwing or double-charging; trimming must never touch unreconciled data.
4. **Add `accountId` everywhere and replace hardcoded plans/priors with a data-driven catalog** fed by the existing subsidies chart and Cloudflare `/figures`, with provenance (`asOf`, `source`, offer-adjusted flag) and a consent-gated `buildShareReport`.
5. **Close the loop and make changes repairable.** Signals with ack/resolve state; evidence that includes the live provisional chunk and a redacted-by-default spend view; a validated `applyInvestigationVerdict` backed by `replacePromos` that re-normalizes stored history; plus `authorizeSpend`/`admitRun`/`switchLease` for real cap enforcement and backup lists.
