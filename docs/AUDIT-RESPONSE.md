# Audit response

Three independent reviewers audited the first pass under an adversarial
"school assignment" brief: *assume it matches its spec, is naive, and has
failure modes the author did not think of.* Their full reports are:

- [`audits/01-rate-math.md`](audits/01-rate-math.md) — estimator, statistics, promos, edge cases
- [`audits/02-ledger-budget.md`](audits/02-ledger-budget.md) — ordering, attribution, leases, failure modes
- [`audits/03-api-architecture.md`](audits/03-api-architecture.md) — package API, durability, product gaps

Every finding was reproduced by the reviewer against `src/`. Below is what changed in response. Regression tests for the fixes live in `test/audit-regressions.test.ts`.

## Architecture update: Priors is now primary

After the audits, the plan-value source changed: **Priors** (`https://mypriors.com/api/v1/subsidies`, no key, JSON) is now the primary source for plan fees, value per dollar, per-model multiples and dated promotions — including Claude's 2× holiday offer (`multiple: 2`, `2026-12-21T19:00Z → 2027-01-04T00:00Z`). Its snapshot is bundled in `src/priors-snapshot.ts` and refreshed with `npm run sync-priors`; a host can call `fetchPriors()` and `applyPriorsSnapshot()`.

`realapipricing.com/data/site.json` was checked and does **not** carry Claude's holiday promotion, so it is not used as the primary.

What changed in the code:

- `estimateRate()` returns a Priors-derived rate (`source: "priors"`, `confidence: "primary"`) from plan fee × value per dollar, a dated promo multiplier, and explicit window shares (OpenCode 20/50/100; Claude/Google weekly 1/4.345; Claude 5-hour configurable `claudeSessionShareOfWeekly`, default 0.14).
- Priors promotions become the dated promo registry (`priorsPromos`).
- The entire audited local estimator is kept as **backup** (`createEngine({ priors: null })`, or plans/windows Priors does not cover) and as the **inconsistency sensor**: a clean local observation that differs from the Priors expected normal rate by more than `inconsistencyTolerance` raises `prior-mismatch` with both numbers for a T3 Code investigation; it never rewrites the Priors rate.

The local-backup findings below are therefore still valid and still tested; they protect the fallback and sensor path, plus the shared ledger, reservation and lease code that Priors does not replace.

## Fixed in the second pass

### Rate math and statistics (audit 01)

| Finding | Status | What changed |
| --- | --- | --- |
| Rate *increases* were marked contaminated forever (negative gap, no signal, no recovery) | Fixed | Only no-spend/non-finite chunks are unusable for learning. Negative mismatches become pending rate observations and emit `rate-mismatch`; two agreeing stretches switch epochs. |
| Persistent hidden usage was repriced as a rate cut with no anomaly signal | Fixed | Cumulative chunk gap (not single tick) raises `unattributed-usage`; persistent gaps can still confirm a conservative new epoch, with both signals visible. |
| Pending evidence never expired | Fixed | Pending votes are filtered against each limit's `recentHours` horizon during both learning and estimation. |
| Reset misclassification (null `resetsAt`, long unlogged rollover, tiny jitter) | Fixed | Material drops/null-reset rollovers/longer-than-window gaps are resets; drops ≤ `meterJitterPoints` are jitter (unchanged); `unexpected-drop` only for a real drop without reset evidence. |
| Reset branch discarded opening usage/spend; 3-point stretches became full votes | Fixed | Reset finalization requires `confidentPoints`; spend logged after a known old reset time is attached as the opening chunk of the new window. |
| Late / boundary-timestamp spend lost forever | Fixed | Spend enters per-window pending buckets at `recordSpend` time; reconciliation consumes the bucket instead of scanning a timestamp range. |
| Unconfirmed 3-point chunk changed admission reservations | Fixed | `RateEstimate.reservationRate` keeps the established epoch's conservative rate while a change is unconfirmed. |
| Per-tick `unattributed-usage` false positives on lumpy clean spend | Fixed | Alerts are evaluated on cumulative chunk movement; the 1-point tick is still watched and accumulated. |
| `allRateEstimates` ignored provisional overlays; stalled overlay claimed fresh | Fixed | It now calls `estimateRate` for epochs and trackers; provisional overlays inherit staleness. |
| Prior epochs hid local observations | Fixed | Prior estimates report recent clean points/observations and required remaining movement. |
| Uncertainty band too narrow/misplaced for mixed clusters | Fixed | Rounding error uses √count / points; band covers observed min/max; spread term included. |
| Validation gaps, overflow, timezone, duplicate offers | Fixed | Finite/range checks on samples and spend; $1B cap + accumulation overflow guard; date-only promos are UTC days; case-insensitive company matching; identical duplicate offers rejected. |

### Ledger, concurrency and budget (audit 02)

| Finding | Status | What changed |
| --- | --- | --- |
| Dollar cap bypass via typo / omitted `leaseId`; foreign run could charge a lease | Fixed | Unknown lease ids and run/app/plan mismatches throw. Omitting `leaseId` auto-attributes only when the run holds exactly one active lease on that plan; ambiguous omission throws. |
| Safety margin never revalidated after a promo ends mid-lease | Fixed | `evaluateLease` projects `used + other reservations/pending + remaining cap at today's conservative rate` and stops before the non-rolling safety line would be crossed. |
| Timestamp-boundary spend loss | Fixed | Pending buckets at `recordSpend` time (also covers backdated/late events). |
| Future-dated sample freezes the meter | Fixed | `addMeterSample(state, sample, clockNow?)` rejects future-skewed samples; budget queries filter future-skewed readings and treat them as stale; hosts pass their clock. |
| `usedNow` zeroed at `resetsAt` without a confirming reading | Fixed | Only a post-reset sample clears usage; `usedNow` returns the last observed value. |
| Null `resetsAt` reset/wait failures | Fixed | Null-reset drops/long gaps classify as resets; budget waits for a refill estimate (last reset + window, or now + window) instead of stopping/denying. |
| Bounded ring doubled as ledger/dedupe | Fixed | Durable prefixed `spendIds` map; pending buckets carry spend independently of history trimming. |
| Ceiling ignored leases/pending/staleness; disagreed with admission | Fixed | `planCeiling` uses the same conservative reservation math as admission, including active leases, pending spend, rates and staleness. |
| No idempotent admission / run uniqueness / auto-id collision | Fixed | Same-id replay returns existing lease; one active lease per run/app/plan (fresh-id retry returns it or denies); auto ids loop past explicit ids. |
| Validation/config/prototype issues | Fixed | Config validation, finite positive TTL, first-sample validation before mutation, prototype-safe lease record and lookups, bounded signal history, strict snapshot loading. |
| Floating rollover drift | Fixed | `splitRollover` snaps within 1e-9 of a 100% multiple. |

### API, investigation and performance (audit 03)

| Finding | Status | What changed |
| --- | --- | --- |
| Unvalidated deserialization; poisoning on bad ingest; no revision | Fixed | Strict `deserializeState`, pre-mutation validation, `revision` bumped on mutations. |
| Promo edits frozen at ingest; company matching silent | Fixed | Raw nominal slices are kept on chunks/observations; `repricePromos` and estimate-time repricing apply current promos; added `applyInvestigationVerdict`; company matching is case-insensitive. |
| Investigation loop open | Fixed | Evidence includes live provisional chunks and estimates even before an epoch; run ids pseudonymised by default; verdict parser/applier; signal ack/resolve; open anomalies filtered to actionable unresolved signals. |
| Full-history scans / unbounded signals / slow recordSpend | Much improved | Pending-bucket ingestion removes per-sample spend scans; dedupe map is O(1); stored samples tracked per window; signals capped. Lease/epoch archives still grow with history (see below). |
| No clock/scheduler surface | Fixed | `nextWakeups` reports lease expiry, meter staleness, session refill estimates, promo boundaries; sample ingestion accepts host clock. |
| No backup/switch primitive | Fixed | `switchLease` atomically admits replacement excluding the old lease, then releases the old one only on success. |
| No dashboard/README/explainer; one vacuous test | Fixed | See README, `explainer/index.html`, audit regression suite. |

## Deliberately still open / architectural boundaries

These need a host service or a bigger product decision and are not pretended to be solved by the core library.

1. **Single owner and durable transactions.** The core is a pure in-process library over JSON-serialisable state. One local service must own it (one writer, transactions, migrations, locking, backups) before three Electron apps can share a live ledger safely. The current protection is validation, revision, idempotent admission and prototype-safe records — not multi-process durability.
2. **Account/seat and open tool/model dimensions.** The `Tool` union is still `claude | google | opencode`, and a plan is keyed by tool + plan + window. Two Claude Pro accounts need distinct plan identifiers or a future `accountId` dimension throughout keys/leases; many published plans are not seeded yet.
3. **External priors refreshed over the network.** The Priors API snapshot is now wired as primary (`src/priors.ts`, `src/priors-snapshot.ts`, `scripts/sync-priors.mjs`), but automatic scheduled refresh/caching belongs to the host service. `realapipricing.com/data/site.json` remains an alternative source but did not track Claude's holiday offer. Priors does not provide per-window splits (notably Claude's 5-hour share), so those are explicit configurable approximations and a local measurement target.
4. **Promo early edits and hidden usage remain genuinely ambiguous.** A persistent positive gap looks the same whether another device is spending or the provider quietly cut the value. The system surfaces both signals and switches to a conservative lower rate only after two agreeing stretches; it does not claim to know which cause it was. The T3 investigation thread is how a human resolves that.
5. **Meter lag still allows small overshoot.** Local token spend and polling catch most cases, but a provider that updates the meter late can overshoot by the lag window; the safety margin absorbs ordinary timing error, not arbitrary delay.
6. **No persistent daemon, polling scheduler, dashboard, or real-log adapter in this package yet.** `npm run demo` and `replay` use synthetic fixtures; feeding live T3/provider logs is the next integration pass.
