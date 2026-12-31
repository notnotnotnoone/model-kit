# Model Kit — the whole logic, in plain words

Every box below is a small piece of pseudocode you can read out loud. Nothing is left out on purpose: the price rules, the meter rules, the lease rules, the investigation loop and the host loop are all here.

**How to read it:** start at the top of each part and follow the arrows. `yes` / `no` on an arrow is the answer to the question in the diamond it leaves. "Price" always means **dollars per 1 meter point**, where 1 point = 1% of one plan limit.

**Default numbers used below** (all configurable): safety margin 5 points (so the usable line is 95%), fresh meter = younger than 5 minutes, meter jitter ≤ 0.25 points, reset-time wobble 10 minutes, lease lifetime 30 minutes, a price change needs 2 agreeing clean stretches, clean stretch closes at 5 points, provisional signals start at 3 points, mismatch tolerance 25%, price band ±25%, Claude 5-hour window = 14% of its weekly window, Priors polled every 6 hours.

---

## 0 · The whole thing on one page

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

The rest of this page opens each numbered box.

---

## 1 · Price side — what does one point cost?

### 1a · Priors is the price list; local measurement is the backup

```mermaid
flowchart TD
  START(["Need the price of 1% of one plan limit at time now"]) --> Q1{"Does Priors have this plan with<br/>fee > 0, value > 0, and a known<br/>window share for this window?"}
  Q1 -->|"yes"| P1["Read the offer multiplier at the end of<br/>the snapshot's date (offers already<br/>counted in Priors' value are divided out)"]
  P1 --> P2["normalValue   = value ÷ offerAtSnapshot<br/>normalMonth$  = fee × normalValue<br/>normalPoint$  = normalMonth$ × windowShare ÷ 100"]
  P2 --> P3["multiplier NOW = product of every offer for this<br/>company that is active now<br/>(start ≤ now < end; two offers multiply)"]
  P3 --> P4["price now  = normalPoint$ × multiplier NOW<br/>low, high  = price × (1 − 25%), price × (1 + 25%)<br/>cautious price = low<br/>source=priors, confidence=primary, never stale"]
  P4 --> OUT(["Return this price"])
  Q1 -->|"no, or Priors mode is off"| LOCAL(["Go to 1b: LOCAL BACKUP"])
```

**Window shares** (how much of the monthly value one full window is worth):

| Plan family | 5-hour / rolling | Weekly | Monthly |
| --- | --- | --- | --- |
| OpenCode Go / Go Plus | 20% | 50% | 100% |
| Claude plans | weekly share × 14% (configurable) | 1 ÷ 4.345 | not priced |
| Google AI plans | not priced | 1 ÷ 4.345 | not priced |

### 1b · Local backup — price it from what the meter measured

```mermaid
flowchart TD
  L0(["LOCAL BACKUP"]) --> L1{"Is there a current local<br/>epoch for this window?"}
  L1 -->|"no"| L2["Price = none yet<br/>(if an OPEN clean stretch already has ≥ 3 points,<br/>show its implied price as 'provisional')"]
  L1 -->|"yes"| L3{"What kind of epoch?"}
  L3 -->|"measured"| M1["Take clean observations newer than the<br/>window's recentHorizon (session 72h,<br/>weekly 14 days, monthly 30 days)<br/>Weight each = points × 0.5^(age ÷ halfLife)"]
  M1 --> M2["Price = weighted median of the observations<br/>Band at least covers the lowest and highest<br/>recent observation, plus rounding error"]
  M2 --> M3{"No clean reading for staleAfterHours,<br/>OR a change is still waiting for its 2nd vote,<br/>OR fewer than 5 recent points?"}
  M3 -->|"yes"| M4["confidence = provisional<br/>(cautious price keeps the old safe value<br/>while a change is unconfirmed)"]
  M3 -->|"no"| M5["confidence = confident"]
  L3 -->|"chart · published · shared · user"| C1["Price = the seeded prior, band ±25%<br/>confidence = prior"]
  C1 --> C2{"Recent clean points<br/>agree and reach 5?"}
  C2 -->|"yes"| C3["Epoch becomes measured<br/>Signal: prior-confirmed"]
  C2 -->|"no"| C4["Stay a prior until enough<br/>clean points agree"]
  M4 --> END1(["Return price + band"])
  M5 --> END1
  C3 --> END1
  C4 --> END1
```

### 1c · Offers (promotions) — the part that expires

```mermaid
flowchart TD
  A(["Offer arrives from Priors:<br/>company, times, from, until-ish"]) --> B["Validate: times finite and > 0,<br/>start < end, dates parsed;<br/>date-only offers mean whole UTC days"]
  B --> C["Duplicate offers are rejected:<br/>same company + same times + same window<br/>under a second id would otherwise double the discount"]
  C --> D{"At time t, is start ≤ t < end?"}
  D -->|"yes"| E["Offer is ACTIVE → multiplier ×= times"]
  D -->|"no"| F["Offer does not count"]
  E --> G["When an offer ends, the multiplier drops to the<br/>next active product automatically at the next question.<br/>Nothing has to be rewritten."]
```

---

## 2 · Meter side — what happens when a reading arrives

A reading is `{tool, plan, window, kind, at, used %, resetsAt or null}`.

```mermaid
flowchart TD
  IN(["A meter reading arrives<br/>(host passes its clock too)"]) --> V1{"Sane? known tool, non-empty plan/window,<br/>known kind, finite 'at', 0 ≤ used ≤ 100,<br/>resetsAt finite or null"}
  V1 -->|"no"| ERR["THROW. Nothing is stored,<br/>nothing is changed."]
  V1 -->|"yes"| V2{"'at' is more than 5 minutes<br/>in the future of the host clock?"}
  V2 -->|"yes"| IGN["IGNORE ('future-dated')<br/>Keeps a skewed writer from freezing the meter"]
  V2 -->|"no"| V3{"Does this window already have a<br/>reading at the same or a later time?"}
  V3 -->|"yes"| IGN2["IGNORE (out of order)"]
  V3 -->|"no"| V4["Store reading in bounded history<br/>(oldest dropped beyond 500 per window)"]
  V4 --> V5{"First reading for this window?"}
  V5 -->|"yes"| SET["Remember as 'last seen'. Done."]
  V5 -->|"no"| CL["Classify: how did used % move?<br/>(pseudocode below)"]
  CL -->|"jitter / nothing"| UNCH["UNCHANGED<br/>waiting spend stays waiting<br/>last seen = new reading"]
  CL -->|"rise by Δ points"| RISE(["RISE → go to 2b"])
  CL -->|"reset"| RESET(["RESET → go to 2d"])
  CL -->|"dropped without reset"| ADJ["ADJUSTMENT<br/>Signal: unexpected-drop<br/>Throw away the open stretch + waiting spend<br/>last seen = new reading"]
```

### 2a · Classify the change (pseudocode)

```
raw = new.used - last.used ; gap = new.at - last.at

if new.at <= last.at:                      -> IGNORE (out of order)
if raw < 0 and |raw| <= 0.25:              -> UNCHANGED (meter jitter)
if raw == 0:                               -> UNCHANGED

dropped        = raw < 0
oldResetPassed = last.resetsAt != null and last.resetsAt <= new.at
resetAdvanced  = last.resetsAt != null and new.resetsAt != null
                 and new.resetsAt > last.resetsAt + 10 min
resetAppeared  = last.resetsAt == null and new.resetsAt != null
resetChanged   = both non-null and they differ by > 10 min
bothUnknown    = both are null
resetEvidence  = resetAdvanced
                 or resetAppeared
                 or (resetChanged and dropped)
                 or (bothUnknown and dropped)

if resetEvidence and (oldResetPassed or dropped):   -> RESET
if dropped and oldResetPassed:                      -> RESET
if bothUnknown and gap > whole window length:       -> RESET
if dropped:                                         -> ADJUSTMENT (unexpected drop)
if raw > 0:                                         -> RISE
otherwise:                                          -> UNCHANGED
```

### 2b · RISE — plug the meter movement into the open stretch

```mermaid
flowchart TD
  A(["RISE by Δ points"]) --> B["Take ALL spend waiting in this window's pending bucket<br/>(spend logged since the last visible meter move)<br/>→ add to the open stretch:<br/>points += Δ; nominal $ +=; normalised $ +=<br/>remember the raw spend slices; re-price the stretch<br/>using offers active at each slice's own time"]
  B --> C{"Is the stretch still clean?<br/>(finite, positive normalised dollars)"}
  C -->|"no: no tracked spend explains it"| D1["Mark stretch 'contaminated'.<br/>Never learn a price from it."]
  D1 --> D2{"≥ 3 points and not warned yet?"}
  D2 -->|"yes"| D3["Signal: unattributed-usage<br/>'meter rose with no matching spend'"]
  D2 -->|"no"| KEEP0
  C -->|"yes"| E{"Is there an active MEASURED epoch<br/>and the stretch ≥ 3 points?"}
  E -->|"yes"| E1["expected points = normalised $ ÷ epoch price<br/>gap = actual points − expected points<br/>big enough if gap ≥ 1 point AND<br/>(gap > max(1.5, 25% of stretch) OR gap ≥ 50% of stretch)"]
  E1 -->|"yes, not warned yet"| E2["Signal: unattributed-usage<br/>'tracked spend explains only X of these points'"]
  E1 -->|"no"| F
  E2 --> F
  E -->|"no"| F{"Is there ANY active epoch, stretch clean,<br/>≥ 3 points, not warned yet, and the stretch's<br/>implied price is more than 25% away from<br/>the epoch's price?"}
  F -->|"yes"| F1["Signal: rate-mismatch<br/>OR promo-boundary-mismatch when an offer<br/>boundary sits within 30 minutes of the stretch"]
  F -->|"no"| G
  F1 --> G{"Has the stretch reached 5 points?"}
  G -->|"no"| KEEP["Keep the stretch open.<br/>Last seen = new reading. Done."]
  G -->|"yes"| CLOSE(["CLOSE IT → clean observation → go to 2c"])
  KEEP0 --> KEEP
```

### 2c · CLOSE — turn a clean stretch into a price and learn from it

```mermaid
flowchart TD
  A(["A clean stretch closed:<br/>points, nominal $, normalised $, from..to"]) --> B["observed price = normalised $ ÷ points"]
  B --> S1{"Does Priors cover this window?"}
  S1 -->|"yes"| S2{"How far is the observed price from Priors' normal price?<br/>absolute gap ÷ Priors normal price > 25%?"}
  S2 -->|"yes"| S3["Signal: prior-mismatch<br/>Evidence: both prices, gap %, points, spend,<br/>snapshot date/version, active offers.<br/>Priors price is NEVER changed here."]
  S2 -->|"no"| S4["No alarm.<br/>(local learning still runs)"]
  S1 -->|"no"| L1
  S3 --> L1{"Is there a current local epoch<br/>for this window?"}
  S4 --> L1
  L1 -->|"no"| N1["Open a MEASURED epoch at this price.<br/>Signal: epoch-opened"]
  L1 -->|"yes"| M1{"Compare observed price with the epoch's<br/>current reference price (recomputed from<br/>recent re-priced clean observations)"}
  M1 -->|"within 25%"| AG["AGREE.<br/>Add stretch to the epoch;<br/>clear pending votes."]
  AG --> AG1{"Epoch is still a prior<br/>(chart / published / shared / user)<br/>and recent clean points ≥ 5?"}
  AG1 -->|"yes"| AG2["Epoch becomes MEASURED at the recent<br/>weighted median price. Signal: prior-confirmed"]
  AG1 -->|"no"| AG3["If measured: price := recent weighted median.<br/>Done."]
  M1 -->|"more than 25% away"| DS["Put this stretch in 'pending' votes.<br/>Drop pending votes older than the window's recentHorizon."]
  DS --> DS1{"At least 2 pending votes, and the<br/>last 2 agree with each other within 25%?"}
  DS1 -->|"no"| WAIT["Keep waiting for another clean stretch<br/>to agree. Done."]
  DS1 -->|"yes"| NC["Close the old epoch.<br/>Open a new MEASURED epoch at the<br/>points-weighted median of those votes.<br/>Signal: rate-change-confirmed"]
```

### 2d · RESET — the provider refilled the window

```mermaid
flowchart TD
  A(["RESET detected"]) --> B{"Did the open stretch reach<br/>5 clean points?"}
  B -->|"yes"| C["Close it as an observation → learning (2c)"]
  B -->|"no"| D["Discard the short stretch<br/>(3 points must never decide an epoch)"]
  C --> E["Clear stretch and waiting spend.<br/>Last reset time = reading time.<br/>Last seen = new reading."]
  D --> E
  E --> F{"Old reset time was known, already passed,<br/>and the new reading already shows used > 0?"}
  F -->|"yes"| G["Open a new stretch that starts with those points;<br/>attach spend logged after the old reset time to it,<br/>so the first points of the new window are not orphaned"]
  F -->|"no"| H(["Done. used % is never zeroed by the clock alone —<br/>only a reading taken after the reset can do that."])
  G --> H
```

---

## 3 · Spend side — what happens when an app reports spend

An event is `{id, at, app, runId, tool, plan, usd, leaseId?}` in nominal API-list-price dollars.

```mermaid
flowchart TD
  A(["App reports spend"]) --> V{"Valid? id, app, runId, plan not empty;<br/>0 < usd ≤ $1,000,000,000; at finite;<br/>tool known"}
  V -->|"no"| X["THROW. Nothing changes."]
  V -->|"yes"| D{"Has this spend id been seen before?<br/>(durable id set — survives history trimming)"}
  D -->|"yes"| X2["THROW: duplicate spend id"]
  D -->|"no"| L{"Was a leaseId supplied?"}
  L -->|"yes"| L1{"Lease exists? runId + app match?<br/>tool + plan match?"}
  L1 -->|"no"| X3["THROW: unknown lease, wrong run, or wrong plan"]
  L1 -->|"yes"| OK["Spend belongs to that lease"]
  L -->|"no"| L2["Look for active leases (not expired at 'at')<br/>with this run + app + tool + plan"]
  L2 --> L3{"How many?"}
  L3 -->|"0"| FREE["Unleased spend:<br/>counts on the plan, no run cap"]
  L3 -->|"1"| OK2["Spend belongs to that lease"]
  L3 -->|"more than 1"| X4["THROW: 'say which lease'"]
  OK --> Q
  OK2 --> Q
  FREE --> Q["Remember the id in the durable dedupe set.<br/>Append to bounded spend history (last 5,000).<br/>For EVERY window tracker of this plan:<br/>waiting.nominal += usd<br/>waiting.normalised += usd ÷ offer multiplier at 'at'<br/>waiting.events += 1, remember the raw slice"]
  Q --> R{"Was it attached to a lease?"}
  R -->|"no"| T(["Done."])
  R -->|"yes"| S["lease.spent += usd<br/>remaining = max(0, cap − spent)<br/>if spent ≥ cap and this lease was never warned:<br/>Signal: lease-cap (info)"]
  S --> T
```

Why wait in a bucket? Because the provider meter moves later. The spend sits in `waiting` until the next visible meter tick consumes it. Every window of the plan (5-hour and weekly for Claude Pro) gets the same spend, because one turn uses both limits.

---

## 4 · May this run start? (admission)

Input: run id, app, tool, plan, dollar cap `C`, optional TTL. Time `now`.

```mermaid
flowchart TD
  A(["App asks: may run R start on plan P<br/>with dollar cap C at time now?"]) --> B["Bad request? runId/app empty, C ≤ 0,<br/>TTL ≤ 0 → THROW"]
  B --> C["Expire every active lease whose expiry ≤ now"]
  C --> D{"An explicit lease id was given<br/>and that id already exists?"}
  D -->|"identical request, still active"| D1["START — return the old lease<br/>(idempotent replay, no double reservation)"]
  D -->|"anything else"| D2["THROW: lease id already exists"]
  D -->|"no"| E{"Does this run + app already hold an<br/>active lease on THIS plan?"}
  E -->|"same cap"| E1["START — return that lease<br/>(a retry with a fresh id does not double-reserve)"]
  E -->|"different cap"| E2["DENY — 'run already holds a lease with a different cap'"]
  E -->|"no"| F{"Any meter reading for this plan?"}
  F -->|"none"| F1["DENY — no meter reading"]
  F -->|"yes"| G{"Is any limit's latest reading stale?<br/>(older than 5 min, or future-dated)"}
  G -->|"yes"| G1["DENY — refresh the meter first"]
  G -->|"no"| H["FOR EACH limit (window) of the plan:<br/>price = cautious price = low end of the band<br/>used  = latest used %<br/>reserved = Σ other active leases' remaining $ ÷ price<br/>         + waiting spend since last meter move ÷ price<br/>requested = C ÷ price<br/>available = 95 − used − reserved<br/>fits = requested ≤ available<br/>(on a switch, the old lease is left out of 'reserved')"]
  H --> I{"Any limit has no price at all?"}
  I -->|"yes"| I1["DENY — cannot turn dollars into points safely"]
  I -->|"no"| J{"Do ALL weekly and monthly<br/>(non-rolling) limits fit?"}
  J -->|"no"| J1["DENY — one reason per failed limit,<br/>naming the binding limit,<br/>max cap now = min over non-rolling limits of<br/>max(0, available) × price"]
  J -->|"yes"| K{"Does the plan have ONLY the<br/>rolling 5-hour limit?"}
  K -->|"yes"| K1{"Does the whole cap fit in the<br/>CURRENT 5-hour room?"}
  K1 -->|"no"| K2["DENY — cap exceeds current room;<br/>give max cap = available × price"]
  K1 -->|"yes"| M
  K -->|"no"| M{"Is the 5-hour limit already at its<br/>safety line before this run?<br/>(available ≤ 0)"}
  M -->|"yes"| M1["WAIT — until the 5-hour refill:<br/>resetsAt if it is in the future,<br/>otherwise last reset + 5h,<br/>otherwise now + 5h"]
  M -->|"no"| N(["START — create lease:<br/>cap C · spent 0 · created now ·<br/>expires now + TTL (default 30 min) ·<br/>id = given id or next free 'lease-N'"])
```

The rolling 5-hour limit is treated differently from weekly/monthly on purpose: a long run may legitimately roll into later 5-hour windows, so the cap only has to fit the non-rolling limits in full; the 5-hour limit just must not already be full when the run starts.

---

## 5 · Is this run still safe? (evaluation before each turn)

```mermaid
flowchart TD
  A(["Before the next turn: may lease L keep going?<br/>(lease id, now)"]) --> B{"Lease exists?"}
  B -->|"no"| B1["THROW: unknown lease"]
  B -->|"yes"| C{"Status?"}
  C -->|"released"| C1["STOP — lease was released"]
  C -->|"expired, or expiry ≤ now"| C2["STOP — lease expired; renew it before continuing"]
  C -->|"active"| D{"spent ≥ cap?"}
  D -->|"yes"| D1["STOP — dollar cap reached"]
  D -->|"no"| E{"Meter readings for this plan:<br/>any missing or stale?"}
  E -->|"yes"| E1["STOP — fail closed; refresh the meter"]
  E -->|"no"| F["remaining$ = cap − spent<br/>FOR EACH limit of the plan:<br/>price = cautious price (low end)<br/>others = Σ other active leases' remaining $ ÷ price<br/>       + waiting spend ÷ price (this lease excluded)"]
  F --> G{"Any limit has no price?"}
  G -->|"yes"| G1["Remember STOP — failing closed"]
  G -->|"no"| H{"Is this limit the rolling 5-hour one?"}
  H -->|"yes"| H1["claim = used + others<br/>Is claim ≥ 95?"]
  H1 -->|"yes"| H2["Remember WAIT until refill<br/>(resetsAt, else last reset + 5h, else now + 5h)"]
  H1 -->|"no"| NEXT
  H2 --> NEXT
  H -->|"no (weekly / monthly)"| W1["projected = used + others<br/>+ remaining$ ÷ price at TODAY'S cautious price<br/>Is projected > 95?"]
  W1 -->|"yes"| W2["Remember STOP —<br/>'the safety line would be crossed'<br/>(this is what catches an offer ending mid-run)"]
  W1 -->|"no"| NEXT["next limit"]
  NEXT --> Q{"Any STOP reasons?"}
  Q -->|"yes"| R1["STOP — list every stop reason"]
  Q -->|"no"| Q2{"Any WAIT reasons?"}
  Q2 -->|"yes"| R2["WAIT — with the earliest refill time"]
  Q2 -->|"no"| R3(["CONTINUE — within cap, reservations and plan room"])
```

A run stops for the tightest of two things: its own dollar cap (`spent ≥ cap`) or a plan limit that would be crossed. The second test re-prices the *remaining* dollars at today's cautious price, so a promo ending or a price change stops the run before the meter can overshoot.

---

## 6 · Housekeeping — switch, renew, release, expire, wakeups

```mermaid
flowchart TD
  A(["SWITCH: move a run from old lease to a backup request"]) --> A1{"Old lease exists and the new id differs?"}
  A1 -->|"no"| A2["THROW"]
  A1 -->|"yes"| A3["Try ADMIT the replacement,<br/>leaving the old lease out of 'reserved'"]
  A3 --> A4{"Replacement admitted?"}
  A4 -->|"no"| A5["Change nothing on the old lease.<br/>Return 'not switched' + the reasons"]
  A4 -->|"yes"| A6["Release the old lease (if active).<br/>Return 'switched' + new lease + released id"]
  B(["RENEW lease, optional TTL"]) --> B1{"Exists, active, and expiry > now?"}
  B1 -->|"no"| B2["Return null — cannot renew"]
  B1 -->|"yes"| B3["expiry = now + TTL (default 30 min)"]
  C(["RELEASE lease"]) --> C1{"Exists?"}
  C1 -->|"no"| C2["Return null"]
  C1 -->|"yes, active"| C3["status = released"]
  C1 -->|"yes, already inactive"| C4["Leave as it is"]
  D(["EXPIRE pass (admission, evaluate, scheduler, advance)"]) --> D1["Every active lease with expiry ≤ now<br/>→ status = expired"]
  E(["NEXT WAKEUPS the host should sleep until"]) --> E1["Lease expiries (active leases)"]
  E --> E2["Meter goes stale: latest reading time + 5 min<br/>(or 'now' if already stale)"]
  E --> E3["5-hour refill estimate (when used ≥ 95 or resetsAt known)"]
  E --> E4["Offer starts / ends (promo edges)"]
  E1 --> E5(["All sorted by time; past deadlines are not returned"])
  E2 --> E5
  E3 --> E5
  E4 --> E5
```

---

## 7 · Surprises → evidence → verdict → maybe a price fix

```mermaid
flowchart TD
  A(["An open warning signal exists:<br/>prior-mismatch · unattributed-usage · rate-mismatch ·<br/>promo-boundary-mismatch · unexpected-drop · stale-meter"]) --> B["BUILD EVIDENCE PACKET for the plan (+ optional window):<br/>every known price with its band; closed stretches from the current<br/>epochs (last 12 each) + pending votes; live open stretches;<br/>last 16 readings per window; last 100 spend rows with run ids<br/>turned into run-1, run-2…; company offers with start/end;<br/>last 20 signals; open actionable anomalies from the last 24h<br/>(a stale-meter anomaly only if its sample is still the latest)"]
  B --> C["BUILD PROMPT for a T3 Code agent:<br/>'investigate only, change nothing, check provider offers,<br/>reply with JSON in a fenced block' + the packet JSON"]
  C --> D["A person or agent investigates"]
  D --> E["Verdict JSON:<br/>verdict is one of promo, limit-change, meter, normal, unknown;<br/>plus confidence, explanation,<br/>suggestedPromos (company, times, from, to, source),<br/>suggestedNormalRate (number or null)"]
  E --> F{"Can a JSON verdict be found?<br/>(whole text, a fenced block,<br/>or the object between the first open brace and last close brace)"}
  F -->|"no"| F1["Nothing applied. Show the error."]
  F -->|"yes"| G{"Did the user explicitly CONFIRM it?"}
  G -->|"no"| G1["Refuse. Nothing applied.<br/>(an agent's reply can never change prices by itself)"]
  G -->|"yes"| H{"Any suggestedPromos?"}
  H -->|"yes"| H1["Validate each: unique id, times > 0, start < end,<br/>not a duplicate existing offer. Merge into the registry.<br/>If at least one was added:<br/>re-price every stored stretch and waiting spend from its raw<br/>slices; recompute open measured epochs' price from their<br/>recent re-priced points."]
  H -->|"none"| I
  H1 --> I{"suggestedNormalRate given<br/>AND a window was named?"}
  I -->|"yes"| I1["Set that window's epoch price to the value<br/>(source = user, pending votes cleared),<br/>or create a new user epoch if none.<br/>Re-price everything. (Priors still wins while it covers<br/>the window; this matters in local mode or uncovered plans.)"]
  I -->|"no"| J(["Report notes: promos added, rate applied,<br/>or 'no actionable changes'."])
  I1 --> J
  K(["Clearing signals"]) --> K1{"Which?"}
  K1 -->|"acknowledge"| K2["acknowledgedAt = now (still open)"]
  K1 -->|"resolve"| K3["acknowledgedAt and resolvedAt = now"]
```

---

## 8 · The host loop — saving, polling, scheduling, the simulated clock

### 8a · Any request that changes something (start · spend · meter · evaluate · advance · verdict …)

```mermaid
flowchart TD
  R1(["A request asks the host to change something"]) --> R2["Run the engine step on the in-memory state"]
  R2 --> R3{"Did it throw?"}
  R3 -->|"yes"| R4["Put the previous state back.<br/>Nothing on disk, no activity entry.<br/>Return the error message."]
  R3 -->|"no"| R5["ONE SQLite transaction:<br/>save the whole engine state + revision<br/>+ activity event + host settings<br/>(+ poll row, if this was a poll)"]
  R5 --> R6{"Did the commit fail?"}
  R6 -->|"yes"| R4
  R6 -->|"no"| R7(["Tell every open browser over SSE:<br/>'something changed, re-read the snapshot'"])
```

### 8b · Priors poller (real wall clock)

```mermaid
flowchart TD
  P1(["Start: first poll after about 1 second,<br/>then every DECK_PRIORS_POLL_MS (default 6 hours);<br/>a manual poll uses this same single-flight path"]) --> P2["fetch Priors (timeout 20 s), then validate its shape"]
  P2 --> P3{"Fetch and validation OK?"}
  P3 -->|"no"| P4["Keep the current snapshot and prices.<br/>Poll row = failed, store the error text,<br/>failure streak +1. Try again next interval."]
  P3 -->|"yes"| P5{"Is local-only mode on?"}
  P5 -->|"yes"| P6["Cache the snapshot only. Status 'stored'.<br/>Never switch mode or change prices."]
  P5 -->|"no"| P7{"Same date, same version AND<br/>same promo list as the current state?"}
  P7 -->|"yes"| P8["Status 'unchanged'.<br/>Log the poll only; state and revision untouched."]
  P7 -->|"no"| P9["Status 'updated'. Apply the snapshot:<br/>plan values and offers come from Priors' registry,<br/>stored local observations are re-priced,<br/>log 'priors-applied', cache it, notify."]
  P4 --> PX(["Schedule the next poll one interval later"])
  P6 --> PX
  P8 --> PX
  P9 --> PX
```

### 8c · Scheduler (every 5 seconds, judged on the simulated clock)

```mermaid
flowchart TD
  S1{"Is any active lease past its expiry,<br/>or is there any NEW stale meter?"}
  S1 -->|"no"| S2(["Do nothing. No write, no log entry."])
  S1 -->|"yes"| S3(["Expire those leases; raise stale-meter signals<br/>(critical if a live lease depends on that plan);<br/>log one 'scheduler' event."])
```

### 8d · Advancing the simulated clock (how the demo apps behave)

```mermaid
flowchart TD
  A(["ADVANCE by N minutes (optional 'hidden' outside usage)"]) --> B{"Any active lease that would<br/>evaluate to CONTINUE right now?"}
  B -->|"yes"| C["STEP ONE MINUTE:<br/>each runnable app with a lease spends<br/>min(pace × 1 min, cap − spent) — charged to its lease,<br/>remembered as spend (and waiting in the bucket).<br/>Then EVERY window gets a fresh reading:<br/>if its reset time passed → used starts from 0 and reset time<br/>moves forward by whole window lengths;<br/>used = old used + (waiting normalised $ + hidden normalised $)<br/>÷ the window's normal price;<br/>cap used at 100."]
  C --> D{"Reached target time?"}
  D -->|"no"| B
  D -->|"yes"| E
  B -->|"no"| F["Jump straight to the target time.<br/>Still give every window one fresh reading,<br/>with an explicit reset if its reset time passed."]
  F --> E["Expire leases due by the target time.<br/>Save state + clock in one transaction; notify."]
  E --> Z(["Done"])
```

App paces: Token Solve $1.00/min, Token Build $0.60/min, Token Share $0.35/min. The "normal price" used for meter growth is Priors' normal price when Priors covers the window, otherwise the local epoch or published fallback. `hidden` usage is spread evenly over the interval, moves only the named window's meter and creates no spend event — that is what a stray device looks like.

---

## 9 · Where each part lives in code

| Part | Functions | File |
| --- | --- | --- |
| 1a Priors price | `priorsPlanMatch`, `priorsRateEstimate`, `windowShareFor`, `activeMultiplier`, `priorsPromos` | `src/priors.ts`, `src/promos.ts` |
| 1b Local backup, 1c offers | `estimateRate`, `estimateFromEpoch`, `recentRate`, `weightedMedian`, `seedPriorRate`, `seedPublishedRates`, `repricePromos` | `src/rates.ts`, `src/repricing.ts` |
| 2 Meter pipeline | `addMeterSample`, `processMeterSample`, `classifyMeterDelta`, `finalizeChunk`, `learnObservation`, `checkPriorsConsistency`, `detectStaleMeters` | `src/reconcile.ts` |
| 3 Spend | `recordSpend`, `normalizedSpend`, `rememberSpendInTrackers` | `src/engine.ts`, `src/reconcile.ts` |
| 4 Start | `admitLease`, `reservedPointsForWindow` | `src/budget.ts` |
| 5 Running | `evaluateLease` | `src/budget.ts` |
| 6 Housekeeping | `switchLease`, `renewLease`, `releaseLease`, `expireLeases`, `nextWakeups` | `src/budget.ts`, `src/schedule.ts` |
| 7 Evidence + verdict | `buildEvidencePacket`, `buildInvestigationPrompt`, `parseInvestigationVerdict`, `applyInvestigationVerdict`, `acknowledgeSignal`, `resolveSignal` | `src/evidence.ts` |
| 8 Host loop | `BrokerService` (`_mutate`, `pollPriorsNow`, `runSchedulerTick`, `advance`), `Store`, HTTP/SSE routes | `host/service.mjs`, `host/store.mjs`, `host/server.mjs` |
