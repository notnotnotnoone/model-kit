# Audit 01 — Rate math and statistics

Reviewer scope: recent-epoch estimator, weighted median / uncertainty, 1-point quantisation assumptions,
confidence tiers, provisional overlay, epoch-change confirmation, promo normalisation, recency/stale rules,
hidden-usage vs rate-change classification, and numeric edge cases.

Repository: `C:\projects\products\model-kit` (no `README.md` present; reviewed `src/` and `test/`).
Baseline: `npm test` → 82/82 pass; `npm run typecheck` → clean; `node src/cli.ts demo` → runs.
All numeric examples below were reproduced against `src/index.ts` with scratch scripts outside the repo
(`%TEMP%\opencode\mk-audit\repro*.mjs`). No source or test files were modified.

Severity key: **Critical** = silent, permanent or safety-relevant mis-pricing; **High** = wrong rate or
lost evidence in ordinary operation; **Medium** = wrong signals/tiers or statistically invalid bounds;
**Low** = edge inputs / minor.

---

## Critical

### 1. The contamination rule is one-sided: a rate *increase* is discarded forever, silently

**Where:** `src/reconcile.ts:495-539` (especially `531-539`), `src/rates.ts:222-228`.

**What is wrong.** For a measured epoch, the chunk gap is `chunk.points - chunk.normalizedUsd / epochRate`.
Only a *negative* gap beyond tolerance sets `contaminated = true` (line 539): the code assumes "more dollars
than expected" is always spend lag. A genuine rate **increase** (fewer points per dollar) produces exactly that
negative gap, so every such chunk is marked contaminated and thrown away. Degenerate cases follow directly:
the early per-tick signal only fires on a *positive* gap (`gap >= unattributedMinPoints`, line 504), the
rate-mismatch signal is skipped while `chunk.contaminated` (line 564), and `finalizeChunk` refuses to learn a
contaminated chunk (`clean = !chunk.contaminated`, line 373). There is no signal and no recovery path.

**Repro (verified).** Measured epoch at `$0.305/point` from a clean 5-point stretch. The provider now charges
`$0.61` per point. Feed three 5-point chunks at `$0.61/pt`:
`observations` stays 1, `pending` stays 0, `tracker.chunk` is `null` after each chunk, `confidence` stays
`"confident"`, and `state.signals` gains **nothing**. Five days later the epoch goes stale
(`stale: true`, `confidence: "provisional"`, rate still 0.305); two more clean `$0.61/pt` chunks are still
discarded (`epochs: 1`, `pending: 0`, no new signals). The engine is stuck at the old rate permanently.
The same thing starts from a **prior** only until the prior is promoted: a prior epoch has no negative-gap
contamination (`540-542`), so 2 chunks at 0.61 from a prior *do* open a new epoch — the trap closes exactly
when the engine learns its first measured rate.

**Promo variant.** If the promo table ends an offer that the provider actually extended (or has no entry for
an active offer), nominal spend per point is 2x what the table predicts, the normalized gap is negative, and
the failure is silent — never even tagged `promo-boundary-mismatch`. (The opposite table error — table says a
promo is active after it ended — produces a positive gap and *is* learned as a new lower epoch.)

**Why it matters.** The central promise is to detect provider rate changes. The engine detects only rate
*cuts* (more points per dollar) and is blind to rate *increases* (the direction that makes dollar budgets and
reservations under-estimate points consumed, and the direction that matters most for safety). It also cannot
recover from a wrong promo table in that direction without manual state surgery.

**Suggested fix.**
- Do not let a negative gap discard the chunk by itself. Keep the "spend lag" idea but make it self-
  correcting: carry an unmatched-spend balance forward; only the balance that is still unexplained after the
  next tick(s) is suspect. If excess spend persists across a chunk (or two chunks), emit a distinct warning
  (`spend-exceeds-points`, sub-classified `promo-boundary` / possible rate increase) and feed the chunk as a
  candidate (pending) observation just like a positive gap.
- Only compare against a *fresh, confirmed* epoch rate; when the epoch is stale, stop contaminating on gap
  and let observations open a pending change.
- At minimum, never silently drop: every `chunk.contaminated` for a negative gap should raise a signal with
  `gapPoints`, `tickNominalUsd`, `epochRate`, and the provisional candidate rate.

---

## High

### 2. Hidden usage is indistinguishable from a rate cut, becomes the new epoch, and then becomes invisible

**Where:** `src/reconcile.ts:504-505`, `531-539`, `272-317`, `352-356`; `src/rates.ts:354-356`.

**What is wrong.** Positive gaps (points moved with too few dollars) are treated as usable "clean"
observations. The per-tick early signal requires `gap >= 1` point *and* `ratio >= 0.5` (or zero spend), so
moderate undocumented usage never raises `unattributed-usage`. Two chunks that disagree by more than
`changeTolerance` confirm a new epoch at the blended `normalizedUsd / points`, i.e. at a *lower* rate. Once
that epoch is open, the same hidden usage now matches the new expectation, so the gap disappears and no
further anomaly signals are produced. Nothing in the decision uses the *shape* of the evidence: a provider
rate change scales the gap with spend, while untracked usage adds points even on ticks with no local spend.

**Repro (verified).** Epoch `0.305`. Then three chunks, each moving 5 points with only `$1.00` of tracked
spend (i.e. 3.28 points' worth at the old rate; 1.72 points untracked per chunk; $0.20 per tick):
- chunk 1 → `pending: 1`, `changing: true`, `confidence: "provisional"`, `rate 0.305`, **0** anomaly signals
  (per-tick gap is `1 − 0.20/0.305 = 0.344 < 1`);
- chunk 2 → second pending agrees → **new epoch, `rate 0.2000`, `confidence: "confident"`, `epochs: 2`**;
- chunk 3 → `rate 0.2000`, confident, **0** anomaly signals.

**Why it matters.** The engine does not "classify hidden usage vs real rate changes"; it resolves every
persistent positive gap as a rate cut. After the switch, any budget/ceiling priced at `0.20` believes `$1`
buys 5 points when tracked spend only accounts for 3.28 — the dollar ceiling overstates affordable tracked
work by ~52%, and the very signal that should alert the user is gone. This is also a trivial way for a
missed/under-counted internal spend event to permanently corrupt the rate.

**Suggested fix.** Separate "price per point" from "tracked coverage":
- A rate change multiplies the points *caused by spend*. If a chunk contains ticks with `delta > 0` and
  `tick.normalizedUsd === 0` (or a tick-level gap that is large relative to that tick's spend), that chunk
  cannot be a pure rate change — flag it as attributable to untracked usage and do not let it vote on the
  epoch.
- Before confirming a rate change, test the scaling hypothesis: regress per-tick `delta` on per-tick
  `normalizedUsd` over the two pending chunks; a rate change gives a line through the origin with slope
  `1/newRate`; hidden usage gives a large intercept (free points). Reject the switch (or record a separate
  coverage factor) when the intercept is material.
- Model coverage explicitly: keep `normalRate` (dollars per **tracked** point) and a coverage ratio
  `points / expectedPoints`, and never let coverage drift rewrite `normalRate`.

### 3. Pending change evidence never expires, so one stale outlier plus one fresh chunk flips the epoch

**Where:** `src/reconcile.ts:272-318` (push at 274, agreement on `slice(-changeConfirmations)` at 276-278),
`360-363`; `src/rates.ts:43-54`.

**What is wrong.** Observations that disagree with the active epoch are appended to `active.pending`. The
only things that clear `pending` are (a) an observation that agrees with the active epoch or (b) a confirmed
switch. There is no age limit and no adjacency requirement. Two disagreeing observations weeks apart are
treated as "consecutive agreeing disagreeing observations" as long as the last `changeConfirmations` agree
with each other — even if the older one is far outside `recentHours` and every other observation in between
agreed with the epoch (those would clear pending, but there can simply be no observations/only resets in
between). `agreement()` (lines 187-195) only checks `(max−min)/median <= changeTolerance`.

**Repro (verified).** Epoch `0.305`. One anomalous 5-point chunk at `0.20` → `pending: 1`, `changing: true`.
Advance 25 days (no other observations; session `recentHours` is 72). One fresh disagreeing chunk at `0.21`
→ **epoch switches immediately** (`epochs: 2`, `rate: 0.21`, `confident`). A single fresh stretch is enough
because the 25-day-old observation is still in `pending`. If both chunks had equal points, the new epoch's
initial `normalRate = weightedByPoints([old, new])` is dragged toward the stale rate.

**Why it matters.** The two-confirmation safeguard is defeated by age: a stale, mis-attributed observation
(e.g. from a broken chunk before a reset or a long timeout) sits armed for weeks, so the next unrelated
disagreement triggers an epoch cut with only one piece of real evidence. For monthly limits
(`recentHours` 30 days) `pending` can survive longer than the horizon that is supposed to define "recent".

**Suggested fix.** Give pending observations the same expiry as the estimator: on each `learnObservation`
and/or `estimateRate`, drop `pending` entries with `now - o.at > policy.recentHours` (or a dedicated, shorter
confirmation window). Additionally require the pending set to be temporally contiguous (e.g. each pending
entry's `from` is within `policy.staleAfterHours`/`resetsAtWobbleMs`-scale of the previous one, or no
agreeing/stale gap between them). Clear pending when the active epoch becomes stale, and do not include
expired pending observations in `agreement`/`weightedByPoints`.

### 4. Reset detection misclassifies resets (null / earlier / unchanged `resetsAt`), and misses rollovers as huge rises

**Where:** `src/reconcile.ts:76-95` (condition at 81-88, drop→adjustment at 89-91), `448-465`.

**What is wrong.** A reset requires `(resetAdvanced || resetAppeared) && (oldResetPassed || dropped)`.
- If `resetsAt` is `null` on both sides (explicitly supported by `MeterSample.resetsAt: number | null`),
  neither `resetAdvanced` nor `resetAppeared` can be true → a genuine reset with a drop is classified as
  `"adjustment"` ("usage dropped without a reset"): the chunk is discarded and a false `unexpected-drop`
  warning is emitted. Every single window rollover for such a provider takes this path.
- If the provider moves `resetsAt` **earlier** (correction) with a drop, or keeps `resetsAt` unchanged while
  zeroing usage, the same misclassification happens because `resetAdvanced` is false.
- Conversely, with `resetsAt = null` and a rollover where the new window's usage is already **higher** than
  the pre-reset reading (prev 10%, new window 15%), the drop test never fires and the sample is a `"rise"`
  of `+5` points; pre-reset spend and post-reset spend are pooled into one chunk.
- Related, same function: any downward movement, even a sub-point jitter (`34 → 33.999`), is a `dropped`
  adjustment (no epsilon) → chunk destroyed, false `unexpected-drop` warning (verified). A 1-ms rounding
  wobble is treated as a provider correction.
- Also `resetsAt` is never validated for finiteness; `NaN` behaves like a never-advancing reset time.

**Repro (verified).**
- `resetsAt: null`, `40% → 2%` across a reset at `T0+1h` → `kind: "adjustment"`, signal
  `["unexpected-drop"]`, `chunk: null`.
- `resetsAt` moved from `T0+5h` to `T0+4h` with `40% → 2%` at `T0+1h` → `kind: "adjustment"`,
  `["unexpected-drop"]`.
- `resetsAt: null`, prev `10%` at `T0`, next `15%` at `T0+6h` (window rolled at `T0+5h`) with `$1.525`
  pre-reset spend and `$0.915` post-reset spend → `kind: "rise"`, `deltaPoints: 5`, and a brand-new epoch is
  opened at `$0.488/point` from the pooled, time-mixed spend.

**Why it matters.** For providers without reset timestamps (or with restated reset times) the tracker never
sees a reset: chunks are destroyed at each rollover with a misleading warning, or rollovers inflate a single
delta and teach a bogus rate that mixes two windows. The false `unexpected-drop` warnings also train users to
ignore real drop signals.

**Suggested fix.**
- Treat a drop as a reset when `oldResetPassed` (even if `resetAdvanced` is false), when `resetsAt` appears,
  or when `resetsAt` is null on both sides and `dropped` (optionally require a minimum drop, e.g.
  `next.usedPercent <= 1` or a relative drop). Only call it an adjustment when the reset time is unchanged
  and has not passed and the drop is *not* consistent with a rollover.
- Use a small epsilon for "dropped"/"rise" (e.g. `1e-6` or a fraction of a point) so display jitter is
  `"unchanged"`, not an adjustment.
- Validate `resetsAt` as finite-or-null at ingestion; for null reset times consider using elapsed time since
  the last sample vs. the window's nominal length to disambiguate rollover-with-higher-usage.

### 5. On reset, the interval's spend, the pending-spend buffer, and the new window's opening usage are all thrown away

**Where:** `src/reconcile.ts:426-429` (interval spend computed), `431-445` (reset branch), `435`
(`tracker.pending = emptyPending()`), `607-611` (tick finalization threshold).

**What is wrong.** `intervalEvents`/`totals` covering `(prev.at, sample.at]` are computed before the branch
dispatch, but the reset branch never uses them: `finalizeChunk` sees only the old chunk (which excludes the
last interval), then `chunk = null`, `pending` is cleared, `prev = sample`, and `delta.deltaPoints` (the new
window's usage at the reset sample, i.e. `next.usedPercent`) is returned to the caller but never seeded into
a new chunk. Spend logged into `pending` on unchanged ticks before the reset is also discarded. On every
window rollover the 5-hour (or weekly) tracker therefore loses:
- the final interval's points and all dollars in it,
- any pending spend,
- the new window's first `usedPercent` points and the dollars that paid for them.

Separately, reset finalization uses `policy.provisionalPoints` (3) while tick finalization uses
`policy.confidentPoints` (5): a 3-point chunk (`±33%` quantisation error) is stored as a full clean
observation and counts as a complete confirmation vote.

**Repro (verified).** 5h window, reset `R = T0+5h`. Four 1-point ticks at `$0.305/pt`; then at `R−30min`
`$0.61` and a 2-point rise (chunk reaches 6 points, closes as an observation: 6 pts / `$1.83` / 5 events).
At `R+1min`: sample `usedPercent = 3`, `resetsAt = R+5h`, with `$0.915` spend in the interval. Result:
`kind: "reset"`, **no observation**, `chunk: null`, `pending` all zero; the `$0.915` and the 3 new-window
points appear in no chunk and no epoch. If the last tick before reset had been an `unchanged` sample, its
spend would be in `pending` and is wiped at line 435.

**Repro of the threshold issue (verified).** Base epoch `0.305`; two successive windows each move only
3 points before resetting, at `$0.20/pt`. Each 3-point chunk is finalized at reset and enters `pending`;
after the second reset the epoch switches to `0.2000` and is reported **`confident`** from just 6 quantised
points, with `rate-change-confirmed` signalled.

**Why it matters.** Every 5-hour rollover silently loses real spend and real points from the session
tracker (with hourly polling that is one hour of spend per 5-hour window, ~17% of session spend; with
sparse polling it can be the whole window), truncating observations and preventing learning from sparse
windows. Two noisy 3-point windows can flip the global rate while the normal tick path demands 5 points per
observation.

**Suggested fix.**
- Split `intervalEvents` at the reset boundary (`prev.resetsAt` when it has passed, otherwise `sample.at`):
  post-reset events seed a new chunk `{ fromAt: resetAt, points: next.usedPercent, dollars: postResetTotals }`
  (apply the normal clean/anomaly rules, do not drop them); pre-reset events belong to points the meter no
  longer reports — record them as an explicit lost-spend/unattributed adjustment (and signal if material)
  rather than silently discarding. Do not wipe `pending` without crediting it one way or the other.
- Use one minimum-points rule for learning (or mark reset-finalized 3–4 point observations as
  provisional-quality: they may inform the display but must not cast full epoch-switch votes).

### 6. Spend attribution is a strict timestamp window, so late-arriving / boundary-timestamp events are lost forever

**Where:** `src/reconcile.ts:426-428` (`e.at > prev.at && e.at <= sample.at`), `src/budget.ts:289-296`
(`event.at <= latestAt` excluded from pending reservations), `src/engine.ts:58-74`.

**What is wrong.** A spend event belongs to this window only if its event timestamp lies strictly after the
previous sample's timestamp and at or before this sample's. Anything recorded *after* a meter sample has
already been ingested, but with an event timestamp `<= prev.at`, falls into a crack: the earlier interval was
already processed without it, and every later interval excludes it (`e.at > prev.at` is false). The same
applies to an event at exactly `prev.at` recorded after the sample at `prev.at`. There is no ingestion
sequence number, so the engine cannot distinguish "already accounted for" from "arrived late".
`reservedPointsForWindow` also excludes `event.at <= latestAt`, so such spend is neither attributed to a
chunk nor counted as pending reservation.

**Repro (verified).** Ingest the baseline sample at `T0` (`usedPercent: 10`); then record `$100` spend with
`at: T0` (the request finished at `T0`, the poll at `T0` ran first, the spend row was inserted a few ms
later). Feed 5 ticks at `$0.305/pt`. The epoch's first observation is `points: 5`, `normalizedUsd: 1.525`,
`events: 5`; the `$100` is in no chunk, no pending buffer, and no future interval. (In the more common form:
spend timestamped `12:00:59.900` inserted at `12:01:00.200` after a `12:01:00` poll has consumed the tick;
the next poll at `12:02:00` only looks at `(12:01:00, 12:02:00]`.)

**Why it matters.** Real hosts log the completion of a request asynchronously and can poll the meter on a
timer in between; an event can be timestamped before `prev.at` yet inserted after the sample was processed.
That spend is permanently invisible to the rate tracker (its points were already credited to the earlier
tick, biasing that chunk toward unattributed usage) and is under-counted in pending reservations, which is
the conservative direction for admission but silently weakens the cap math.

**Suggested fix.** Attribute spend by ingestion order, not only by event time. Add a monotonically
increasing `seq` to `SpendEvent` at `recordSpend`, keep a per-tracker "events consumed up to seq S" cursor
(or a set of consumed ids), and at each sample consume every unconsumed event for the plan with
`e.at <= sample.at`; for events whose `e.at <= prev.at`, add them to the open chunk (or to pending if the
chunk is empty) rather than dropping them. Events can only be consumed once per tracker. Trim consumed-id
tracking together with the bounded spend buffer.

### 7. A 3-point unconfirmed chunk replaces the established rate in `estimateRate`, and budget admission uses it immediately

**Where:** `src/rates.ts:222-286` (threshold at 228, candidate at 230, disagreement at 252-254, returned
`normalRate`/`effectiveLow` at 267-275), `365-367` (`reservationRate`); `src/budget.ts:276-280`, `378-399`.

**What is wrong.** Once an in-progress chunk reaches `provisionalPoints` (3), `estimateRate` returns the
chunk's rate as `normalRate` (even when it disagrees with the active epoch and that epoch is still the
official one), with `confidence: "provisional"`, `changing: true`, and uncertainty from only 3 points
(`quantError = 1/3`, so `rateLow ≈ 0.667 × candidate`). `reservationRate` is simply
`effectiveLow ?? effectiveRate`; `admitLease` and `reservedPointsForWindow` never look at `changing` or
`confidence`. So a single partial chunk — less than the confirmation policy's own minimum evidence — sets
the dollars-per-point used for admission and lease reservations for every caller that goes through
`estimateRate`.

**Repro (verified).** Established epoch `0.305` (5-point obs; `effectiveLow 0.244`; `reservationRate 0.244`
→ 4.10 points reserved per dollar). Feed 3 ticks at `0.20/pt` (hidden usage or a noisy chunk; 3 of 5 points,
still in progress): `estimateRate` returns `normalRate 0.200`, `effectiveLow 0.1333`, `confidence
"provisional"`, `changing: true`, while `currentEpoch.normalRate` is still `0.305`. One dollar now reserves
**7.50** points instead of 4.10 (+83%). In the opposite direction (a chunk whose rate rises, e.g. spend
lump attributed to this chunk, or the prior-to-measured transition at 0.61), `effectiveLow` rises from
`0.229` (prior: 0.305 × 0.75) to `0.407` (0.61 × 0.667), so admission reserves 44% fewer points per dollar
while the change is unconfirmed.

**Why it matters.** The confidence-tier design says "provisional; waiting for confirmation", but the money
path treats the provisional candidate as the rate. A transiently biased 3-point chunk can flip admission
decisions (spurious `deny`/`wait` in the downward case, under-reservation in the upward case) while the
confirmed epoch still says otherwise. This also makes the epoch's `normalRate` and the estimate's
`normalRate` disagree for the entire time a disagreeing chunk is open.

**Suggested fix.** Keep `confirmedRate` (active epoch) and `candidateRate` separate in `RateEstimate`.
For budget/reservation, use the established epoch rate whenever `changing` is true, or the more conservative
of the two for the use (max for points-per-dollar / low side of reservations, min for dollar ceilings).
Require a completed observation (and ideally the full confirmation count) before any rate change affects
admission. If the product wants a "provisional rate" for display, label it as a candidate rather than
overwriting `normalRate`.

---

## Medium

### 8. Per-tick `unattributed-usage` signal false-positives on clean, lumpy-spend chunks

**Where:** `src/reconcile.ts:498-530` (tick gap at 501-505; `chunk.anomalySignaled` at 506).

**What is wrong.** The early anomaly test compares a *single tick's* points against a *single tick's* spend.
Spend and meter movement do not arrive one-to-one: a poll may catch up two points at once, or a spend event
may land one tick before its point. Within a chunk whose totals are perfectly consistent, alternating ticks
then look like unpriced movement. The chunk-level gap (`chunkGap`, lines 531-533) would net to zero, and the
chunk is in fact finalized as clean, but the warning has already been emitted and latched.

**Repro (verified).** Epoch `0.305`. Tick 1: +1 point with `$0.61` spend (2 points' worth) → no signal
(tick gap −1). Tick 2: +1 point with `$0` new spend → signal `unattributed-usage`: "The meter rose 1.00
points but only $0.00 of tracked spend explains 0.00 points ... About 1.00 points are unexplained." Chunk
state: `points: 2, normalizedUsd: 0.61, contaminated: false` — exactly consistent at `$0.305/pt`.

**Why it matters.** Normal polling quantisation (spend recorded before the meter tick or a lump of spend
covering points that arrive across two polls) produces false "unattributed usage" warnings, which are the
primary alert for hidden usage and wrong promos. Alert fatigue undermines the real cases.

**Suggested fix.** Evaluate the early signal on the cumulative chunk gap (`chunk.points −
chunk.normalizedUsd / epochRate`), or maintain a running spend/gap balance across ticks so a negative tick
gap can absorb the next positive one. Only signal on a tick when the cumulative gap (not the tick gap)
exceeds the threshold, and reset the latch when the balance returns within tolerance. Optionally delay the
early signal until the chunk has at least `provisionalPoints` of cumulative gap evidence.

### 9. `allRateEstimates` bypasses the provisional overlay, and the overlay itself never ages

**Where:** `src/rates.ts:295-304` vs `208-286`; overlay freshness/early-exit at `222-228`, hard-coded
`stale: false` at `276`; `src/evidence.ts:60-66`.

**What is wrong.**
- `allRateEstimates` maps `currentEpoch` → `estimateFromEpoch` directly and never runs the in-progress-chunk
  overlay that `estimateRate` applies. The "list every rate" API, the CLI replay summary, and
  `buildEvidencePacket` (which calls `allRateEstimates`) can therefore disagree with `estimateRate` for the
  same key at the same `now`.
- The overlay checks only `chunk.contaminated`, `chunk.points`, `chunk.normalizedUsd` before using a
  chunk; it never checks the chunk's age (`chunk.toAt` vs `now`), nor whether the tracker's window reset
  time has already passed. Its returned estimate always has `stale: false` (line 276) and `lastObservationAt:
  latestCleanAt(epoch) ?? chunk.toAt`. A chunk that stalls at 3–4 points (usage pauses, no reset sample yet
  arrives, or a noisy disagreement never gets a 5th point) is presented as a fresh provisional rate with
  `changing: true` indefinitely — even after the window behind it has reset.
- Minor consistency: `observations` is `recent.length` (closed observations only) while `points` includes
  the chunk; `lastObservationAt` can predate the chunk the estimate is based on.

**Repro (verified).** Epoch `0.305` confident; 3-point disagreeing chunk at `0.20` in progress.
`estimateRate(..., t+1min)` → `{ rate: 0.20, provisional, changing: true, stale: false }`;
`allRateEstimates(...).find(key)` → `{ rate: 0.305, confident, changing: false, stale: false }`. Re-evaluate
the overlay 30 days later with no further samples and no reset: still `{ rate: 0.20, provisional,
changing: true, stale: false }` — the stalled chunk is treated as current forever.

**Why it matters.** Dashboards, evidence packets and replay summaries show a different confidence/rate
than admission does; and a stalled chunk can pin a provisional candidate rate as "fresh" long after the
underlying data is cold, which also interacts with Finding 7 if any budget path calls `estimateRate` at an
older `now`.

**Suggested fix.** Implement `allRateEstimates` on top of `estimateRate` (iterate `Object.keys(state.epochs)`
plus tracker keys that have a usable chunk). In the overlay: skip (or mark stale) when
`now - chunk.toAt > policy.staleAfterHours` (or a dedicated overlay freshness limit, e.g. `staleMeterMs`/
`resetsAt`), and when the tracker's `prev?.resetsAt` has already passed without a post-reset sample; set
`stale` from the freshest datum (chunk or epoch); set `lastObservationAt = max(latestClean, chunk.toAt)` and
count the chunk consistently in `points`/`observations` (or expose both).

### 10. A prior epoch ignores clean local observations in `estimateFromEpoch`

**Where:** `src/rates.ts:131-180` (branch condition at 152; prior branch at 172-180),
`src/reconcile.ts:325-349` (promotion only at `totalPoints >= policy.confidentPoints`).

**What is wrong.** `measured = recentRate(recent, ...)` is computed for every epoch, but the measured branch
is taken only when `epoch.source === "measured"`. A prior epoch (`chart`/`published`/`shared`/`user`) that
has accumulated clean observations (e.g. one 3-point chunk finalized by a reset, or observations that did
not reach `confidentPoints` at learn time) falls into the prior branch: it returns the prior rate with
`confidence: "prior"`, `points: 0`, `observations: 0`, `changing: false`, ignoring the local data entirely.
The chunk is in `epoch.observations`, not `epoch.pending`, so neither the overlay nor `changing` exposes it.

**Repro (verified).** Seed prior `0.305` (`source: "chart"`). A 5-hour window moves 3 points at `$0.305/pt`
and resets; the reset finalizes the chunk and `learnObservation` stores it (it agrees with the prior but
`totalPoints = 3 < 5`, so promotion to measured does not happen). Epoch state: `observations: 1`, `source:
"chart"`. `estimateRate` at `reset+2min` → `{ normalRate: 0.305, confidence: "prior", points: 0,
observations: 0 }`.

**Why it matters.** Priors (especially the chart-derived Claude/Google weekly numbers) are explicitly
untrusted until local evidence confirms them. When local evidence exists but is below the promotion
threshold, the estimate hides it and presents the prior as if nothing had been measured (no `provisional`
tier, 0 points, no indication the prior is being corroborated). It also contradicts the `provisionalPoints`
doc: 3 clean points are supposed to be enough to show a provisional recent estimate.

**Suggested fix.** In the prior branch, if `measured` is non-null, return `normalRate = measured.rate`
with `confidence: "provisional"`, `points/observations` from `measured`, `source: epoch.source` (or
`"measured"` with a note), and `changing: false` (keeping the promotion-to-`measured` event for
`prior-confirmed` once `confidentPoints` is reached). At minimum report `points` and `observations` and add
a note when clean observations exist.

### 11. The "uncertainty band" is not an uncertainty interval: ±1% on a 100-point chunk, no attribution error, and it can exclude the freshest cluster

**Where:** `src/rates.ts:72-103` (quantError at 90, spreadError at 91, err at 92).

**What is wrong.** `err = min(0.9, max(observations.length / max(1, points), spread / 2))`. Problems:
1. **Only meter quantisation is modelled, as `obs count / total points`.** The dominant error is spend
   attribution (which dollars fall inside the chunk's time window), not rounding. A single 100-point chunk
   gets `err = 1/100 = 1%` even though one mis-timed spend event (e.g. a `$10` event on an expected
   `$300` chunk) shifts the rate by 3.3% — the band gives false precision.
2. **It does not shrink with the number of observations at the common chunk size.** Chunks close at 5
   points; 12 five-point observations (60 points) give `12/60 = 20%`, the same as a single 5-point
   observation. A median of 12 independent ±20% chunks has roughly 6% standard error, so the band is ~3x too
   wide there, while being too narrow for large chunks.
3. **It uses unweighted `points`** although the median is recency-weighted; old nearly-irrelevant points
   shrink the band as if they were fresh.
4. **`spread/2` is not tied to the estimator and is discontinuous.** With two clusters the weighted median
   jumps from one cluster to the other when weights cross 50%, and the band around the old median can
   exclude the newer cluster entirely.

**Repro (verified, monthly policy `halfLifeHours = 168`, `recentHours = 720`).**
- `recentRate([one obs: 100 pts @ 1.0])` → `low 0.99, high 1.01` (**±1%**).
- 12 × 5-pt observations @ 1.0 → `points 60, relErr 0.20` (**±20%**).
- One 100-point obs @ 0.30 that is 28 days old (weight `100·0.5⁴ = 6.25`) plus one fresh 5-point obs @ 0.45
  (weight 5): `rate 0.30`, `spread 0.50`, band **[0.225, 0.375] — the fresh observation 0.45 is outside the
  band entirely**. Change the fresh observation from 5 to 7 points (weight 7 > 6.25): the median jumps to
  `0.45`, band `[0.375, 0.525]`.

**Why it matters.** `rateLow` feeds `reservationRate` (conservative points-per-dollar) and `rateHigh` is
shown as the upper bound for ceilings/display. A 1% band on a large, attribution-fragile chunk overstates
confidence exactly where dollars are large; a 20% fixed band on ordinary 5-point chains never reflects
accumulated evidence; and bimodal evidence can produce a band that excludes the newest data while the
point estimate sits on a knife edge.

**Suggested fix.** Replace the heuristic with an interval on the weighted estimator (e.g. weighted-median
bootstrap over observations, or a log-scale weighted quantile/Huber interval), plus explicit per-observation
error terms combined in quadrature: quantisation (`0.5/pts`, or `1/pts` to stay conservative) and
attribution boundary error (max ambiguous spend at the chunk's edges divided by `normalizedUsd`, or a
configurable per-event tolerance). Scale the interval with recency-weighted effective sample size
(`(Σw)²/Σw²`). Also consider pooling (`Σ wᵢ·normalizedUsdᵢ / Σ wᵢ·pointsᵢ`) rather than only the
median-of-ratios for a more stable point estimate; if the median is kept, widen the band to cover the
adjacent cluster when the cumulative weight is near 50%.

---

## Low

### 12. Ingestion validation gaps: `resetsAt`, unbounded `usedPercent`, and overflow spend

**Where:** `src/reconcile.ts:397-399`; `src/engine.ts:61`; `src/reconcile.ts:45-48`, `373`; `src/rates.ts:234`.

**What is wrong.** `processMeterSample` validates `at` and `usedPercent` (finite, `>= 0`) but not
`resetsAt` and not an upper bound on `usedPercent`. `recordSpend` checks finite/positive but not an upper
bound; summing two finite `1e308` events overflows `normalizedUsd` to `Infinity`.
`summarizeEvents` skips non-finite events, but an infinite *sum* survives `chunk.normalizedUsd > 0`, the
chunk is finalized, and `learnObservation` rejects `!Number.isFinite(obs.rate)` with `{ added: false }` and
no signal — the chunk is gone.

**Repro (verified).** Two spend events of `1e308` at the first tick, then 5 one-point ticks:
`chunks[0]` holds `usd: Infinity`; at 5 points the chunk closes, no epoch is created (`epochs: 0`,
`confidence: "none"`), and the only signal is the misleading `unattributed-usage` "no matching spend" on
tick 2 (the later intervals have zero events). A `resetsAt: NaN` sample silently suppresses reset detection
(behaves like a non-advancing reset time). `usedPercent: 1e9` is accepted and creates a 1e9-point
observation.

**Why it matters.** Low likelihood, but all three are silent data-loss paths from external JSON/inputs, and
the chunk/epoch APIs do not surface any error.

**Suggested fix.** Validate `resetsAt === null || Number.isFinite(resetsAt)` (throw or coerce to null);
cap `usedPercent` to a sane maximum (e.g. `<= 1000`) or document unlimited and guard the arithmetic; check
`Number.isFinite` on chunk totals before finalizing (mark contaminated + signal), reject non-finite
`usd > Number.MAX_SAFE_INTEGER / 2` (or accumulate in a checked add); emit a signal whenever
`learnObservation` rejects an observation for non-finite/non-positive rate instead of returning silently.

### 13. Promo edge cases: date-only boundaries use the host timezone; overlapping identical offers multiply to 4x

**Where:** `src/promos.ts:14-20` (`boundaryMs`), `src/promos.ts:53-61` (`validatePromos`), `68-72`
(`activeMultiplier`).

**What is wrong.**
- **Timezone:** date-only `from`/`to` are parsed with `Date.parse("YYYY-MM-DDT...")` without an offset, so
  they resolve in the *host machine's local timezone*. The same promo JSON evaluated on a laptop in UTC and
  one in UTC−8 has boundaries 8 hours apart; serialized state/observations recorded under one timezone are
  reinterpreted against promo boundaries under another (the promo is not stored with resolved timestamps).
  On this machine (UTC+8): `from: "2027-02-01", to: "2027-02-01"` → `[2027-02-01T08:00Z, 2027-02-02T07:59:59.999Z]`.
- **Overlap multiplication:** `activeMultiplier` multiplies every active promo for the company and
  `validatePromos` dedupes only by `id`. Two entries describing the same offer with different ids (a common
  user/data-entry mistake, or a re-import with a new id) produce `times = 4` instead of 2.

**Repro (verified).** `createEngine({ promos: [holidayCopyA, holidayCopyB] })` with identical terms and ids
`"a"` / `"b"` → `promoMultiplier: 4`; with `$4.70` nominal per point the normalized rate is `$1.175/pt`
instead of `$2.35/pt` and `effectiveRate` reports `$4.70/pt` on a `$1.175` normal rate.

**Why it matters.** Low frequency but high blast radius: a 4x multiplier halves the learned normal rate and
mis-prices every budget until removed; timezone-dependent boundaries shift which spend events are normalised
and can manufacture a spurious `promo-boundary-mismatch`/rate epoch around the boundary.

**Suggested fix.** Require explicit offsets for non-date-only strings (already) and define date-only promos
against a documented fixed zone (e.g. UTC or the provider's `America/Los_Angeles`), resolving `from`/`to`
to epoch ms when the promo is validated/stored. Reject or warn on overlapping promos for the same company
that are not explicitly marked compounding (e.g. add `stack?: boolean`, default false; take the max `times`
or throw on overlap with identical `from/to/times`).

---

## Checked and sound

- **Per-event promo normalisation.** `normalizedSpend` divides each event by the multiplier active at that
  event's instant; with the correct promo table, a chunk straddling a boundary still yields the normal rate.
  Verified: 3 ticks at `$4.70` before `HOLIDAY_PROMO` end + 2 ticks at `$2.35` after → one 5-point
  observation, `normalizedUsd 11.75`, `rate 2.35`, `promoMultiplier(now) = 1`, `effectiveRate 2.35`; at a
  `now` before the boundary `effectiveRate` was `4.70`.
- **Promo interval semantics.** Start inclusive / end exclusive, company-scoped, products of explicitly
  overlapping promos, date-only whole-day handling (modulo the timezone issue above), and validation of
  `times` range/date order/id duplicates all behave as documented.
- **`weightedMedian` core.** Empty/non-positive/non-finite weights are filtered; negative/zero weights return
  `null`; result is always one of the input values; deterministic (ties pick the lower value — a slight
  downward tie bias, not a correctness bug for the stated purposes).
- **`recentCleanObservations`.** Filters `clean`, `[now − recentHours, now]`, sorts ascending, keeps the
  newest `maxObservations`; does not mutate the epoch. Recency weights `points · 0.5^(age/halfLife)` are
  computed with age clamped at 0.
- **Effective-rate arithmetic.** `effective = normal × multiplier(now)`, low/high scaled by the same
  multiplier; `reservationRate` falls back to the low band (the conservative direction for points per dollar);
  `seedPriorRate` rejects non-finite/non-positive priors; `learnObservation` rejects non-clean, non-positive
  points, and non-finite/non-positive rates.
- **Baseline confidence gating in `estimateFromEpoch`.** `confident` requires `!changing`, `points >=
  confidentPoints`, and `!stale`; with default policies `recentHours === staleAfterHours` so the "no recent
  observation" and `stale` conditions coincide for measured epochs; a measured epoch with no recent
  observations is kept at its last rate with `provisional` confidence and a prior-ratio band.
- **Out-of-order and pre-old-reset handling in `classifyMeterDelta`.** `next.at <= prev.at` is ignored; a
  later `resetsAt` with a rise before the old reset passes is correctly a rise, not a reset; normal rollover
  (`resetAdvanced && oldResetPassed`) with a drop or not is correctly a reset; `resetsAt` wobble within
  `resetsAtWobbleMs` does not trigger a reset; `usedNow` returns 0 after `resetsAt` passes. (The gaps are the
  null/earlier-reset and sub-point-drop cases in Finding 4.)
- **Pending-spend carry for the unchanged→rise path.** Spend logged before a zero-delta tick is carried in
  `tracker.pending` and folded into the next rise tick, including its timestamps (`firstAt` seeds
  `chunk.fromAt`), as tested.
- **Epoch switch mechanics (apart from evidence expiry).** Closing at the first pending observation's
  `from`, copying only the agreeing pending observations, resetting `pending`, tagging `version + 1`, and
  excluding closed epochs from `currentEpoch` are internally consistent; `rate-change-confirmed`,
  `epoch-opened`, `prior-confirmed`, and `promo-boundary-mismatch` evidence payloads carry the relevant
  numbers.
- **Two-window accounting (as designed).** Session and weekly trackers each independently match the same
  spend events by `(tool, plan, time)`; this is intentional (one spend consumes both limits, each window
  reconciles against its own points), and the weekly tracker is unaffected by the session's resets. The
  defects found are within each tracker's reset/attribution handling, not the independent matching itself.
- **Test suite / typecheck.** 82 tests pass; `tsc --noEmit` is clean; `node src/cli.ts demo` runs and its
  numbers match the arithmetic above (5h normal `0.305`, weekly normal `2.35` after prior confirmation,
  `effectiveRate = normal × 2`).
