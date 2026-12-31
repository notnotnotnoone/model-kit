# Audit 02 - Ledger, concurrency, budget and failure modes

Package: `C:\projects\products\model-kit` (v0.1.0, standalone TypeScript ESM)
Auditor focus: meter/spend ordering, spend attribution, leases/reservations/admission/evaluation/expiry, pending-spend accounting, staleness, safety margin, 5-hour rollover math, dollar cap vs meter enforcement, input validation, floating point, state versioning, and ways a run can overspend or be stopped unfairly.

Method: read `src/types.ts`, `src/reconcile.ts`, `src/budget.ts`, `src/engine.ts`, `src/rates.ts`, `src/plans.ts`, `src/promos.ts`, `src/evidence.ts`, `src/cli.ts`, all tests and the fixture. `npm test`: 82/82 pass (~20 s). Ran `node src/cli.ts replay fixtures/opencode-admission.json --json`. Every finding marked "verified" was reproduced with throwaway scripts under `%TEMP%\audit-mk\` importing `src/index.ts` directly; no source or test file was edited.

Notes on overlap: `docs/audits/03-api-architecture.md` already covers the bounded-history trim (its C2), `planCeiling` vs `admitLease` (H1), and snapshot validation (C1/M2) from an architecture angle. They are kept here only where the ledger/concurrency consequence and a concrete budget failure are distinct, and are cross-referenced.

---

## Critical

### C1. The dollar cap is charged only when the caller passes the exact, known `leaseId`; a typo, an omission, or another run's id silently defeats or misdirects it
**Where:** `src/engine.ts:65-68` (lookup), `src/engine.ts:77-102` (only increments when a lease object is found), `src/budget.ts:519-575` (`evaluateLease` looks only at `lease.spentUsd` and the meter).

**What is wrong**
- `recordSpend` accepts any `leaseId` string. If it does not match an existing lease (`state.leases[input.leaseId] ?? null`), the spend is stored globally, `leaseFound` is `false`, no signal is emitted, and nothing is thrown. The run keeps its full cap: `evaluateLease` sees `spentUsd: 0` and returns `continue` forever (until the plan meter hits the safety line).
- There is no fallback attribution by `runId` or `app`, and no requirement that a lease exist for a run that holds one. A host that forgets to thread `leaseId`, or an app that passes its `runId` instead, records every dollar as unleased.
- At the other end, when the lease *is* found, `recordSpend` checks only `tool` and `plan` (`engine.ts:66-68`). It never checks `lease.runId === input.runId` or `lease.app === input.app`, so app B (or a buggy second worker of run B) can charge run A's lease: run A stops early with "Dollar cap reached" for work it did not do, while run B's own lease is untouched.

**Repro (verified)**
```
OpenCode Go sampled at T0 (rolling 10, weekly 20, monthly 30), admit lease L1 {id:"L1", runId:"run-A", capUsd:5}.
For i in 0..19: recordSpend({id:`typo-${i}`, at: now+i, runId:"run-A", leaseId:"l1", usd:1})
  -> each returns {leaseFound:false, signals:[]}
  -> evaluateLease(L1): spentUsd 0, capUsd 5, verdict "continue"   // $20 spent under a $5 cap

recordSpend({id:"other-run-spend", runId:"run-B", app:"appB", leaseId:"L1", usd:5})
  -> leaseFound:true, L1.spentUsd 5
  -> evaluateLease(L1): verdict "stop", "Dollar cap reached."     // run A killed for run B's spend
```

**Why it matters:** The per-run cap is the only per-run spend control in the system. In its default mis-wired state it degrades silently to "no cap", with no log line, signal, or error to reveal it. That is a direct, trivial overspend path and a trivial unfair-stop path.

**Fix**
- Make linkage fail loud and closed: if `input.leaseId` is supplied and unknown, throw (or reject the spend). If a run holds exactly one active lease and `leaseId` is omitted, attribute by `(runId, app)` or reject; never accept silently as unleased.
- Validate `lease.runId === input.runId` (and `lease.app`) when charging a lease; mismatch is an error, not a charge.
- Return `leaseFound:false` plus a `lease-not-found` warning signal when a `leaseId` was given but did not resolve, and make `evaluateLease` (or a new `chargeLease`) refuse to report `continue` when the run has unlinked spend.

---

### C2. Room and safety margin are reserved at admission-time promo/rate and never revalidated; a promo ending mid-lease lets an admitted lease blow past the 100% plan limit while `evaluateLease` still says "continue"
**Where:** `src/budget.ts:377-411` (admission converts the cap to points with `reservationRate(estimate)` at `now`), `src/budget.ts:519-575` (`evaluateLease` checks only `lease.spentUsd >= capUsd` and the meter's `usedPercent`; it never converts the lease's remaining cap to points at the current rate and never looks at other reservations), `src/rates.ts:365-367` (`reservationRate` = `effectiveLow`).

**What is wrong**
- `admitLease` promises that `capUsd` fits in the room above the safety margin: it computes `requestedPoints = capUsd / rate`, where `rate` is the promo-adjusted conservative low rate at admission, and checks `requestedPoints <= 100 - margin - used - reserved`.
- `evaluateLease` never repeats that conversion. It only asks "has this lease spent its own dollar cap?" and "does the latest meter reading say >= 95%?". So if the dollars-per-point rate *falls* after admission, the same dollar cap buys more points than were reserved, and nothing stops the lease before it consumes them.
- The predictable case is a promo end, which is known in advance from `state.promos`. During a 2x promo each point costs 2x normal dollars, so `$1` buys 0.5 normal-points; after the promo it buys 1.0 normal-point. A lease admitted under the promo can therefore consume up to ~2x the points that were reserved for it (1.5x against the conservative low rate). The same applies to a downward rate revision learned by `learnObservation` while leases are active. The inverse (promo starting) is merely over-conservative.

**Repro (verified)**
```
boundary = 2027-01-03T16:00:00-08:00 (HOLIDAY_PROMO ends, 2x -> 1x)
Claude Pro: seedPriorRate seven_day 2.35, five_hour 0.305; samples at boundary-1min: weekly 60%, session 10%
admitLease({id:"big", capUsd:123.375}, boundary-1min)
  -> admitted: true; seven_day: requestedPoints 35, availablePoints 35   // 35 * (2.35*0.75*2) = 123.375

// promo ends at boundary. Run spends $100 at boundary+10s.
// At the now-normal 2.35 $/pt that is 42.55 points -> true weekly usage 102.55% (over the hard limit).
evaluateLease("big", boundary+30s)
  -> verdict "continue", "Within the dollar cap, reservations and plan room.", spent 100 / 123.375
```
If the run spends the whole admitted cap, weekly usage becomes `60 + 123.375/2.35 = 112.5%`. The provider cuts the run off mid-turn; the safety margin is gone; other leases admitted for the same room are also over-committed. `evaluateLease` only reports `stop` once the *meter* eventually shows 112.5%.

**Why it matters:** Admission is the safety contract ("cap exceeds room" is a denial, and 5 points are kept free). A known, dated event in `state.promos` breaks the contract for every lease that straddles it. `evaluateLease`'s reason string even claims it checked "reservations and plan room", which it did not.

**Fix**
- In `evaluateLease`, recompute the projected consumption of every active lease on the plan at the current `reservationRate` (plus pending spend) and compare `used + projected` against the threshold; return `stop` (non-rolling) or `wait` (rolling) when it no longer fits. Concretely: `remainingUsd / reservationRate(estimate)` for this and other leases, not just `lease.spentUsd >= lease.capUsd`.
- Stamp each lease with the `effectiveRate`/`promoMultiplier` and epoch id used at admission; when the current rate is lower than the stamp (or a promo boundary falls inside `[createdAt, expiresAt]`), re-check or shorten the lease.
- Cap `ttlMs` (or refuse admission) when a promo end lies within the lease lifetime, unless the cap fits at the post-promo rate too.

---

## High

### H1. Spend logged with a timestamp at or before the latest meter sample (e.g. flushed right after the poll) is invisible to both rate learning and pending reservations
**Where:** `src/reconcile.ts:426-429` (interval is `e.at > prev.at && e.at <= sample.at`), `src/reconcile.ts:467-472` (pending only accrues on an `unchanged` tick), `src/budget.ts:289-297` (pending reservation requires `event.at > latestAt`, strict), `src/engine.ts:58-74` (no timestamp sanity check).

**What is wrong**
- Reconciliation is driven purely by timestamps, not by whether the event has been accounted for. Any spend event recorded *after* the meter poll for that instant, but stamped `at == sample.at` (a batch flush, a turn-end timestamp equal to the poll time), is excluded from the poll's interval (`e.at > prev.at` is false on the next tick too) and excluded from pending spend (`event.at > latestAt` is false). It is never counted in a chunk and never reserved. The same happens to any backdated event with `at <= latestAt`, which is the normal shape of a batch that flushes events from the start of a turn.
- A second, related gap: an event with `at` in `(prev.at, sample.at]` that arrives *after* that sample was processed is picked up by the next tick's interval (`(sample.at, next.at]` contains it by timestamp), but only if there is a next tick; if a reset or an adjustment arrives first, the pending spend is cleared and the dollars vanish.

**Repro (verified)**
```
Claude five_hour, established epoch ($0.30/pt from 5 clean ticks).
Poll at T0+6min: addMeterSample(at=T0+6m, used=16)      // tick with no spend yet -> unattributed-usage warning
Then the app flushes: recordSpend({id:"late-equal", at: T0+6m, usd:0.3})
  -> tracker.pending: {nominalUsd:0, events:0}
Next tick addMeterSample(at=T0+7m, used=17)
  -> chunk: normalizedUsd 0, points 2, events 0; no signal on this tick; the $0.30 is gone from learning
     (chunk can never be clean because normalizedUsd stays 0), and the false "unattributed usage" stands.

Reservation view: weekly sample fresh at now (20%), recordSpend($10, at=now) after the sample
  reservedPointsForWindow(...): {leasePoints:0, pendingPoints:0, totalPoints:0}
  -> a new lease is admitted against the full 75 points of weekly room although $10 of post-poll spend exists.
```
Note the leased variant: if the $10 was charged to a lease that is now at its cap, `remainingUsd` is 0 and pending is 0, so the reservation for that lease is 0 even though its consumption has not reached the meter.

**Why it matters:** Over-admission against room that is really spent, plus false contamination/anomaly signals (which feed the "Investigate in T3 Code" flow with wrong evidence) and lost rate observations. The trigger is ordinary: poll, then flush.

**Fix**
- Track consumption by sequence, not only by timestamp: when spend is recorded, add it to a per-`(tool, plan)` "unreconciled spend" bucket directly; when a tick arrives, drain the bucket rather than re-filtering `state.spend` by timestamp. The bucket must be drained by the first sample processed after the spend, regardless of the event's `at`.
- At minimum, make the two boundaries consistent and forgiving: `e.at >= prev.at && e.at <= sample.at` for the interval, and `event.at >= latestAt` for pending (choosing the overlap semantics so an event is counted exactly once), and reject or clamp timestamps older than the last reconciled sample instead of silently dropping them. Document which ordering the host must use if timestamp-only is kept.

---

### H2. Future-dated meter samples are accepted, freeze the tracker (later real samples are ignored as "out-of-order"), and never go stale
**Where:** `src/reconcile.ts:76-77` (`next.at <= prev.at` -> ignored), `src/reconcile.ts:406-411` (sample is stored before classification, eviction by insertion order), `src/reconcile.ts:632-642` (`latestSamplesForPlan` picks max `at`), `src/budget.ts:364` and `src/budget.ts:536` (`now - sample.at > staleMeterMs` is negative for future samples), `src/budget.ts:294` (future-dated spend is excluded from pending).

**What is wrong**
- No layer validates `sample.at` against a clock or against `now`. A sample dated in the future (a client with a clock offset, an imported fixture, or just a mis-parsed provider timestamp) becomes `tracker.prev`. Every genuine sample until then has `at <= prev.at` and is classified `ignored`; the real readings are stored in `state.samples` but never processed.
- `latestSamplesForPlan` returns the future sample, so `usedNow`, `planCeiling`, `admitLease` and `evaluateLease` all use its `usedPercent` and `resetsAt`.
- The staleness test `now - sample.at > staleMeterMs` can never fire while `sample.at > now`, so the "fresh meter" precondition is satisfied for the entire skewed period. This defeats the fail-closed freshness rule outright.

**Repro (verified)**
```
opencode OpenCode Go sampled at T0: weekly 20%.
A clock-skewed writer adds weekly at T0+2h with usedPercent 20, resetsAt T0+24h.
Real polls at T0+5m and T0+10m report weekly 96% -> both results: kind "ignored"
  tracker.prev.at is still T0+2h.
At T0+11m (rolling + monthly refreshed): admitLease({capUsd:10})
  -> admitted: true, "start"; weekly check: usedPercent 20, availablePoints 75
  planCeiling(...).usd -> 37.5
```
The real weekly limit is 96% (safety line at 95%). The same mechanism with an honest high reading (future sample 96%, real 20%) unfairly denies all work for the skew window.

**Why it matters:** One bad timestamp disables meter updates and freshness checks for its whole offset (minutes to hours or days), and the engine reports the frozen reading as authoritative.

**Fix**
- Validate `at` on ingest: reject samples with `at > now + maxClockSkewMs` (pass `now` into `addMeterSample`, or stamp receipt time), and fail closed on future-dated samples already present in loaded state.
- Compute staleness as `Math.abs(now - sample.at) > staleMeterMs`, or `sample.at > now` counts as stale.
- Do not store rejected/ignored samples in `state.samples` before classification; if a sample is ignored, do not let it participate in `latestSamplesForPlan`. Evict samples by `at`, not by insertion index.

---

### H3. `usedNow` zeroes usage the instant `resetsAt` passes, even when the newest fresh sample still reports 96% used
**Where:** `src/reconcile.ts:649-652` (`if (sample.resetsAt !== null && sample.resetsAt <= now) return 0`), used by `planCeiling` (`src/budget.ts:173`), `admitLease` (`src/budget.ts:385`) and `evaluateLease` (`src/budget.ts:551`).

**What is wrong**
- Local wall-clock time alone is treated as proof that the provider reset the window. The freshest sample can be seconds old and say 96%, and the code will report `usedPercent: 0` the millisecond `now` reaches `resetsAt`.
- `resetsAt` is the provider's own estimate, delivered with the sample, and is subject to provider-side lag and local clock skew. Nothing requires a confirming post-reset sample before the safety line is erased.
- The same line flips a running lease that was told `wait` until `resetsAt` (`budget.ts:553-556`) to `continue` at `resetsAt + 1ms` with no new reading, and lets new leases start on an exhausted window.

**Repro (verified)**
```
T0 = 12:00:00. Rolling sample at T0+10s: usedPercent 96, resetsAt = T0+30s. Weekly/monthly fresh at T0+10s.
admitLease at T0+31s (sample age 21s, still "fresh"):
  go_rolling check: usedPercent 0, availablePoints 95, fits true -> admitted: "start"
```
If the provider's reset lands a few seconds after its stated time (or the local clock is slightly fast), work starts against a window that is still at 96% and the 5-point margin plus the 1% above 95% are consumed immediately.

**Why it matters:** It is the exact rollover boundary, and the safety margin is specifically there to absorb timing error. This removes it. It is also a fairness bug in reverse: leases waiting for a refill get auto-released into an unconfirmed window.

**Fix**
- Only zero usage when a sample taken at or after `resetsAt` (or classified by `classifyMeterDelta` as a reset) has been ingested. Until then keep reporting the last known `usedPercent` (possibly with a `resetPending` flag), or return `wait` with `waitUntil = resetsAt` without flipping to `continue`.
- If a grace is desired, make it explicit config (e.g. `resetGraceMs`) and require `now >= resetsAt + grace` plus no fresh sample contradicting the reset.

---

### H4. A `null` `resetsAt` (documented as valid) turns every real reset into an "unexpected drop" and makes the rolling 5-hour safety line hard-stop or deny work instead of waiting
**Where:** `src/reconcile.ts:79-94` (reset requires `resetAdvanced` or `resetAppeared`; with `null` both are false, so a drop falls into `dropped` -> `adjustment`), `src/budget.ts:554-559` (`evaluateLease` stops when `resetsAt` is null at the safety line), `src/budget.ts:459-477` (`admitLease` denies instead of `wait` when null), `src/types.ts:26-27` ("or null when the provider gives no reset time").

**What is wrong**
- For a provider that does not report reset times, `prev.resetsAt === null` and `next.resetsAt === null`, so a legitimate reset (94% -> 2% after five hours) fails `resetAdvanced`/`resetAppeared` and is classified `adjustment`. The engine emits an `unexpected-drop` warning every window, discards the chunk, never sets `lastResetAt`, and treats the initial post-reset points as unattributed movement (`deltaPoints: 0`), so the first points of every new window never enter a chunk.
- At the safety line with `resetsAt: null`, `evaluateLease` returns `stop` ("no future reset time is known") instead of `wait`, so a running lease is terminated permanently at the first 95% reading even though the window will refill. `admitLease` returns `deny` with no `waitUntil`, so the host has nothing to schedule against; work resumes only after a human retries following a later sample.

**Repro (verified)**
```
opencode OpenCode Go, rolling samples with resetsAt: null
addMeterSample(at=T0, used=94); addMeterSample(at=T0+5h, used=2)
  -> kind "adjustment", signals ["unexpected-drop"], no reset observation
admit at T0+1m (capUsd 1) -> admitted. Add sample at T0+2m used=96 with resetsAt null
evaluateLease at T0+2m+1s -> verdict "stop", "5-hour limit is at its safety line and no future reset time is known."
admitLease at T0+2m+2s     -> verdict "deny", same reason (no waitUntil)
```
The provider's real reset is a few hours away and the sample says nothing about it; a `resetsAt: null` provider is simply unusable for a plan with a session limit once the safety line is touched.

**Why it matters:** `resetsAt: null` is an explicitly supported input. In that mode, normal resets raise false anomaly signals and every run that reaches the safety line is killed rather than paused, which is exactly the "unfairly stopped" failure the lease verdict `wait` exists to prevent.

**Fix**
- When `resetsAt` is null on both sides, treat a material drop (e.g. `next.usedPercent < prev.usedPercent` and/or a fall to near zero after the window has run long enough) as a reset, or infer a window length (5h for session) from the first sample and compute `resetsAt` locally; keep the `unexpected-drop` signal only for gaps that are not consistent with a reset.
- For rolling limits at the safety line with unknown reset time, return `wait` with an estimated `waitUntil` (e.g. `tracker.lastResetAt + 5h`, or `now + remainingWindow`), not `stop`/`deny`. Keep `stop` only when there is no way to estimate the refill at all.

---

### H5. The bounded spend log is also the reconciliation ledger and the duplicate-id index
**Where:** `src/engine.ts:64` (dedupe scans `state.spend`), `src/engine.ts:71-74` (`slice(-maxStoredSpendEvents)` on insertion order), `src/reconcile.ts:426-429` (interval scans `state.spend`), `src/budget.ts:289-297` (pending scans `state.spend`).

**What is wrong**
- Every meter tick and every admission re-derives spend by scanning the most recent 5,000 events. When the log is trimmed, unreconciled events are evicted before the sample that would have consumed them, and pending-spend reservations shrink accordingly. Because trimming is by insertion order, a late-arriving old event can evict a newer one.
- The same trimmed array is the entire idempotency index. After an event id is evicted, replaying it (retry, crash recovery, re-delivered IPC message) is accepted as new and double-charges its lease.

**Repro (verified)**
```
A) config.maxStoredSpendEvents = 3. Sample at T0 (10%). Record four $0.30 spend events (T0+10s..T0+40s).
   Tick at T0+1m: used 15% (+5 points).
   -> finalized observation: points 5, nominalUsd 0.90, events 3   // $1.20 was spent; first event evicted
   -> any future pending reservation for those four events sees $0.90
B) maxStoredSpendEvents = 3. Lease H cap $10. recordSpend(h1 $4, leaseId H); three $0.01 events on another run;
   replay recordSpend(h1 $4, leaseId H) -> accepted, leaseFound true, H.spentUsd = 8
```
In production the threshold is 5,000, not 3; the trigger is a busy plan (or several plans) plus a meter poll cadence. 5,000 events between two polls of a slower window (weekly/monthly, or a Claude window while an OpenCode run logs per-step spend) is realistic, and the failure is silent: the chunk is contaminated, an `unattributed-usage` signal is raised, and the rate estimate is never taught.

**Why it matters:** A ledger's idempotency and its reconciliation must not depend on a lossy display buffer. This is the same root cause as audit 03's C2; it is repeated here because it is the only mechanism that turns eviction into (a) over-admission via under-reserved pending spend and (b) dollar-cap double charging on lease retries.

**Fix**
- Separate concerns: keep a durable/independent idempotency set (never trimmed while leases or retries can reference it, or retained per run/lease), and maintain per-`(tool, plan, window)` pending-spend aggregates updated at `recordSpend` time so `processMeterSample` and `admitLease` never re-scan the event log. Trim the evidence log independently and never let one plan's volume evict another plan's unreconciled events.

---

## Medium

### M1. `planCeiling` ignores active lease reservations, pending spend and meter staleness, and uses the central rate, so it overstates usable room by up to 4.6x and disagrees with `admitLease`
**Where:** `src/budget.ts:168-256` (ceiling: `remainingUsd = remainingPoints * effectiveRate`, `binding` reduces over windows only), `src/budget.ts:268-299` (`reservedPointsForWindow`), `src/budget.ts:377-411` (admission uses `reservationRate` = `effectiveLow` and subtracts reservations).

**What is wrong**
- `planCeiling.usd` is documented as "Most this plan may be given as a dollar cap right now". It multiplies remaining points by `effectiveRate` (the median), not the conservative low rate, and subtracts neither other leases' remaining caps nor pending spend. It also never checks `staleMeterSignals`; a 3-hour-old meter still yields a full-room ceiling.
- A host or dashboard that sizes the next lease from `planCeiling` will be denied by `admitLease`; a host that grants `planCeiling` without admission would over-commit the plan.

**Repro (verified)**
```
OpenCode Go fresh at T0 (rolling 10, weekly 20, monthly 30), checked at T0+1m.
planCeiling.usd = 37.5, admitLease($36.50) denied, maxCapUsd 28.125.
Admit O1 cap $10 (weekly reserved 26.67 points at low rate 0.375).
planCeiling.usd still 37.5. Record $10 pending spend (unleased).
planCeiling.usd still 37.5. admitLease($20) -> deny, maxCapUsd 8.125, available 21.67 points.
After 3h with no new sample: planCeiling.usd still 37.5 (admitLease would deny as stale).
```

**Why it matters:** Two functions claim to answer the same budget question with answers differing by 4.6x in a small example. A stale meter can produce a money quote that admission will never honor. This overlaps audit 03 H1; the concrete point here is that active leases and pending spend are the dominant discrepancy once a plan is in use.

**Fix:** Extract one `availableCap(state, tool, plan, now)` used by both `admitLease` and `planCeiling`: returns per-window `used`, `reserved` (leases + pending), conservative `rate`, `availablePoints`, `maxCapUsd`, `bindingWindow`, `stale`, and `waitUntil`. Make `planCeiling.usd` that value (or rename it explicitly to "headroom-at-mid-rate" and have the dashboard use the shared function).

---

### M2. Leases are keyed by `id`, not by run: one run can hold concurrent leases and re-admit after hitting its cap, and generated ids collide with caller ids
**Where:** `src/budget.ts:349-356` (validates `runId` non-empty and `request.id` uniqueness), `src/budget.ts:481-495` (auto id `lease-${++state.seq}`, no uniqueness on `runId`), `src/budget.ts:530-532` (`evaluateLease` stops only the lease whose `spentUsd` reached its cap).

**What is wrong**
- Nothing prevents several active leases for the same `(runId, app, tool, plan)`. Two workers for one run can both be admitted, each with a full cap and independent reservation; spend is charged only to the lease id each event names, so one worker can hit its cap and stop while the other (same run, `spentUsd` 0) is told `continue`. A run that was stopped at its dollar cap can simply call `admitLease` again and receive a fresh cap with `spentUsd: 0`.
- Admission is not idempotent on `runId`, so a retried request (timeout, app restart) silently doubles the reservation (conservative for others, but then the "run budget" is split across leases).
- `lease-${++state.seq}` shares the `seq` namespace with seeded epochs and user-supplied ids. An explicit id such as `lease-6` (which the fixture style encourages: `lease-1`, ...) is not counted against `seq`; the next auto-id admission throws `Lease lease-6 already exists.` *after* all checks passed, so a valid request fails.

**Repro (verified)**
```
seq is 5 after seeding. admitLease({id:"lease-6", runId:"r1", capUsd:1}) -> admitted, seq still 5.
admitLease({runId:"r2", capUsd:1}) -> throws "Lease lease-6 already exists."

admitLease({id:"P1", runId:"run-1", capUsd:5}) -> admitted
admitLease({id:"P2", runId:"run-1", capUsd:5}) -> admitted (two active leases for run-1)
recordSpend($5, leaseId P1); evaluateLease(P1) -> stop "Dollar cap reached"
evaluateLease(P2) -> continue (same run, $0 charged)
```

**Why it matters:** Per-run dollar caps are not enforceable if a run can hold or obtain any number of them, and retried admissions consume room under a different lease id that the host may never release. The auto-id collision is a small correctness bug with a user-facing throw.

**Fix**
- Decide the unit of budget: if it is the run, key leases by `(runId, app, tool, plan)` with an `active` uniqueness constraint and make admission idempotent (return the existing active lease for the same run and request key, or a `conflict` verdict). If re-admission after a cap is intended, require the previous lease to be released/expired and document it.
- Generate ids in a separate namespace (e.g. `lease-auto-${++seq}` or a UUID) or reserve ids from `seq` for every explicit id as well.

---

### M3. Runtime validation holes in config, renewal and sample kind that produce immortal leases, an above-100% threshold, and permanently bricked windows
**Where:** `src/engine.ts:17-26` (`resolveConfig`, no range checks), `src/budget.ts:38-48` (`renewLease` never validates `ttlMs`, never compares with current expiry), `src/types.ts:252-274` (defaults), `src/reconcile.ts:396-402, 414-425` (`processMeterSample` validates only `at`/`usedPercent`), `src/budget.ts:540-563` (`policies[kind]`).

**What is wrong**
1. `renewLease(state, id, now, ttlMs)` accepts `NaN`, negative, zero, or a `ttlMs` shorter than the remaining lease. With `ttlMs = NaN`, `expiresAt` becomes `NaN`: `expireLeases` never expires it (`NaN <= now` false), `evaluateLease` never sees expiry (`NaN <= now` false) and with fresh meters returns `continue` forever, yet `activeLeases` hides it (`NaN > now` false) so stale-meter critical severity and host listings miss it. `admitLease` validates `ttlMs` (`budget.ts:353-355`); `renewLease` does not. `renewLease` also sets `expiresAt = now + ttlMs`, which can shorten a valid lease (renew at now+1000 with ttlMs 1000 -> expires now+2000 instead of now+30min). Verified: NaN -> `expiresAt: NaN`, `evaluateLease` 100 days later with fresh meters -> `continue`; `activeLeases` -> `[]`; `staleMeterSignals` -> 0; `reservedPointsForWindow` -> still counts 2.67 points.
2. `resolveConfig` copies overrides with no bounds checks. `safetyMarginPoints: -10` gives `threshold = 100 - (-10) = 110` in `admitLease`/`evaluateLease`, so admission approves caps that take a non-rolling limit past 100% (verified thresholds `[110,110,110]`, admitted `true`). `staleMeterMs: -1` denies everything, `leaseTtlMs: 0` expires immediately, `cleanGapTolerance*` of 0 contaminates every chunk. These are host config, but a typo silently inverts the safety property.
3. A first `MeterSample` for a key with an unrecognized `kind` (e.g. `"yearly"` from an untyped JSON replay) is accepted: `trackerFor` creates the tracker with that kind and the `first` branch returns before `policies[sample.kind]` is read. The sample is stored in `state.samples` and returned by `latestSamplesForPlan` (treated as non-rolling by `isRollingKind`), and every later valid sample for the window throws `Window opencode|OpenCode Go|go_weekly was yearly, got weekly.` (verified). The window is dead until state is fixed by hand. `resetsAt` is not checked for `NaN` either.

**Why it matters:** Each is a single bad value that corrupts a budget invariant permanently rather than failing at the boundary. `renewLease` in particular is the API a long turn calls repeatedly and has no transaction or signal around it.

**Fix**
- Validate `ttlMs` in `renewLease` exactly as `admitLease` does, clamp to a maximum lifetime, and use `Math.max(lease.expiresAt, now + ttlMs)` so a renewal never shortens; reject renewals for non-active leases (already done) and return null/throw on invalid ttl.
- Validate the merged config in `resolveConfig`: finite, non-negative; `safetyMarginPoints` in `[0, 99]`; `staleMeterMs > 0`; `leaseTtlMs > 0`; tolerances non-negative; throw on violation.
- Validate every meter sample before any mutation: `tool` in `Tool`, `kind` in `LIMIT_KINDS`, non-empty `plan`/`window`, `resetsAt === null || Number.isFinite(resetsAt)`, `usedPercent` finite and in `[0, 100]` (or explicitly allow over-100 with clamping). Put the `policies[kind]` lookup before tracker creation, and never mutate/insert before validation succeeds.

---

### M4. State versioning and growth: `version: 1` is a constant, `deserializeState` checks nothing else, and signals/epochs/leases grow without bound
**Where:** `src/engine.ts:114-122` (`serializeState`/`deserializeState`), `src/types.ts:237-248` (`version: 1`), `src/reconcile.ts:119-123` (`pushSignal` appends, never trims), `src/rates.ts:238-296, 360-363` (a new `RateEpoch` is appended on every rate change; `trimEpoch` bounds observations per epoch only), `src/budget.ts:19-28, 481-496` (leases are never pruned), `src/reconcile.ts:405-411` (samples capped per key, evicted by insertion order).

**What is wrong**
- `deserializeState` accepts any JSON with `version === 1`. Missing `config.policies`, missing `trackers`, `NaN`s, or a hand-edited `safetyMarginPoints` load fine and fail later inside a budget call. There is no migration hook and no way to introduce one without rejecting all existing states, because there is only a single literal version. (Audit 03 C1/M2 covers the broker/schema side; the ledger point here is versioning and growth.)
- Serialized size is unbounded in three collections: `signals` (every stale transition, anomaly, drop, epoch event, and lease-cap appends forever; `detectStaleMeters` de-dupes only per latest sample timestamp), `epochs` (every rate oscillation pushes a new epoch and closed epochs are never dropped), and `leases` (expired/released leases accumulate forever). `state.spend` is capped at 5,000 but the spend itself is the fastest-growing collection after signals. Over weeks, `serializeState` grows without limit, and every `recordSpend`/`detectStaleMeters` does a linear `state.signals.some(...)` over the full signal history (`engine.ts:85`, `reconcile.ts:696`).
- A state with a future/foreign tracker shape (e.g. loaded after a config or policy change) is trusted as-is; `trackers[key].pending` missing would throw on the next unchanged tick.

**Why it matters:** The package's persistence contract is "JSON snapshot of `EngineState`". It silently accepts invalid snapshots, cannot evolve the schema, and grows the snapshot unboundedly, which makes the snapshot slow to write and eventually too large to load, just as spend volume peaks.

**Fix**
- Validate on load with a real schema (or hand-written guards): check required fields and nested config/policies, coerce or reject NaN/Infinity, and bump/introduce migrations (`version: 2`, `migrations: Record<number, (s:any)=>any>`) when shape changes. Expose a `revision` that increments on every mutation for optimistic concurrency.
- Bound and compact: ring/cap `signals` (per key/kind), drop closed epochs beyond the last N / keep only the active epoch plus its predecessor, prune released/expired leases after a retention window (their spend is in the spend log), and index cap-signal/lease de-dupe by id rather than scanning all signals.

---

## Low

### L1. `splitRollover` floating-point boundary invents an extra 5-hour window ("1x + 100%" for a 100% budget)
**Where:** `src/plans.ts:37-45` (`extraWindows = Math.ceil(totalPercent / 100) - 1`, then `remainderPercent` is forced to 100 when within `1e-9` of zero).

**What is wrong**
- When the computed percentage is an exact multiple of 100 that rounds slightly above it, `Math.ceil` bumps `extraWindows` by one, and the remainder is then snapped to 100, so the display jumps by a full extra window on both the badge and the slider.

**Repro (verified)**
```
budgetView(state with five_hour effectiveRate 0.57, capUsd 57): points = 100.00000000000001
  -> splitRollover: {extraWindows: 1, remainderPercent: 100} -> formatMixedPercent: "1x + 100%"  (reads as 200%)
Likewise planCeiling: weekly remaining room 38 points at $1.50/pt -> usd 57; session rate $0.57/pt -> same 100.00000000000001.
splitRollover(300.00000000000006) -> {extraWindows: 3, remainderPercent: 100} ("3x + 100%" for an intended 300%)
```
Normal values (`100`, `159`, `200`, `300`) are correct, so only near-multiple computed values are affected.

**Why it matters:** The mixed-number 5-hour rollover is a headline UI concept; showing 2x the real cap at boundaries is visible and erodes trust in the dollar cap display.

**Fix:** Use an epsilon consistently: `const extraWindows = Math.max(0, Math.ceil(totalPercent / 100 - 1e-9) - 1); let remainderPercent = totalPercent - extraWindows * 100; if (remainderPercent <= 1e-9) { extraWindows -= 1; remainderPercent = 100; }` (or compute in integer hundredths). Add tests for `100 +/- 1e-12`, `200 + 1e-14`, `300.00000000000006`, and `budgetView`/`planCeiling` boundary cases.

---

## Minor issues (not separately scored)

- `MeterResult` for an ignored out-of-order sample drops `reason`: `reconcile.ts:421` spreads `...(delta.reason ? {} : {})` and the interface has no `reason` field, so the caller cannot distinguish "out-of-order" from other ignored cases.
- Ignored/out-of-order samples are still appended to `state.samples` (`reconcile.ts:406`) and count against `maxStoredSamplesPerKey`; eviction uses `findIndex` (insertion order), not the oldest `at` (`reconcile.ts:407-411`).
- `evaluateLease` does not mutate an expired lease to `status: "expired"`; `state.leases[id].status` remains `"active"` after `evaluateLease` returns "Lease expired" (`budget.ts:529`), so listings/caches can disagree until `expireLeases` runs.
- `admitLease` checks `request.id` uniqueness before `expireLeases` (`budget.ts:356` then `358`), so re-using the id of a lease that would expire at this `now` throws.
- `releaseLease` returns an already-released/expired lease unchanged and ignores `now` (`void now`, `budget.ts:30-36`), so releasing twice reports success.
- Date-only promo strings are parsed in the machine's local timezone (`promos.ts:14-20`), so promo boundaries and normalized spend shift with the host TZ. (Belongs more to a promos audit; noted for completeness.)
- `summarizeEvents` reports `events: events.length` even when it skipped non-finite/non-positive events (`reconcile.ts:50-59`), which disagrees with `nominalUsd`/`normalizedUsd`; currently unreachable through `recordSpend`, but a direct state edit or future caller can expose it.

---

## Checked and sound

- **Out-of-order meter samples do not move `tracker.prev` backwards** (`classifyMeterDelta`, `reconcile.ts:77`; `processMeterSample` returns before `tracker.prev = sample`). Equal-timestamp duplicates are ignored. (The future-dated variant is H2.)
- **Zero-delta ticks and pending spend:** on an `unchanged` tick, spend in `(prev.at, sample.at]` is added to `tracker.pending` and `prev` advances; the next positive tick drains pending and adds the new interval's events exactly once. The intervals are disjoint, so there is no double count between pending and the current tick; reset/adjustment clears pending and prev together.
- **Pending-spend + lease reservation arithmetic is not double counted:** for a lease with cap C, spend S after the latest sample, reservation = `(C - S) + S = C`; after a sample reflects S it becomes `C - S`. Expired/released leases contribute `max(0, capUsd - spentUsd) = 0` and are excluded by `expiresAt > now` even if `expireLeases` was not called. Unleased post-sample spend is reserved at the conservative low rate in the right direction.
- **Conservative-rate direction:** `reservationRate = effectiveLow`; a lower rate yields more requested/reserved points per dollar, so static-rate estimates err toward refusing work rather than over-committing. The uncertainty envelope (`rates.ts:86-100`) never produces a `low` above the median rate.
- **Admission fails closed on missing meters, stale meters (`now - at > staleMeterMs`), missing rates, and non-positive/non-finite cap or ttl;** `admitLease` validates `runId`, `app`, `capUsd`, `ttlMs` and rejects duplicates of an existing id. `recordSpend` validates id, timestamp, positive finite usd, runId, app, duplicate id, and lease tool/plan match before mutating.
- **`evaluateLease` ordering:** released -> expired -> dollar cap -> missing meter -> stale meter -> safety line. Non-rolling limits stop at the threshold; rolling limits with a known future `resetsAt` return `wait` with `waitUntil` (min across windows); `wait`/`stop` precedence is deterministic. (The null-`resetsAt` and post-reset zeroing caveats are H3/H4.)
- **Promo-normalized spend:** `normalizedSpend` divides each event by the multiplier active at the event's own instant, so a chunk spanning a promo boundary normalizes each event correctly; multiple concurrent promos multiply deterministically; promo validation checks id, company, multiplier range, and non-empty date range.
- **5-hour mixed-number math:** `splitRollover` is correct for ordinary values including exact multiples (100 -> no badge, 159 -> 1x + 59%, 200 -> 1x + 100%, 300 -> 2x + 100%); only near-multiple floating values above the boundary are wrong (L1). `planCeiling`'s choice of the tightest non-rolling window, and the session-only fallback to current session room, match the documented rule.
- **Stale-meter signals:** deduplicated per `(key, latest sample.at)`, severity escalates to `critical` while a lease is active on the plan, and they do not mutate state until `detectStaleMeters` is called. The `evidence` packet excludes spend ids and run paths as tested.
- **Lease spend survives log eviction:** `lease.spentUsd` is a running total updated at record time (`engine.ts:79-81`) and is independent of `state.spend` trimming and of the per-event `lease-cap` signal (emitted once by scanning signals, which is correct while the event log holds the lease id).
- **State round-trip:** a same-version state produced by `serializeState` round-trips exactly (`engine.test.ts:46-53`); the issue is only what else `deserializeState` accepts (M4).
