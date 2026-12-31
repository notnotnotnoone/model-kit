# Flight Deck reference host

`host/` is the reference host for Model Kit and the source of the **Flight Deck** dashboard: a guided, fully simulated day inside the budget broker. The simulation is only on the provider side. The engine, SQLite persistence, single-writer service, scheduler, Priors poller, SSE stream and HTTP API are real code an embedding app can copy or call.

## Run it

```bash
npm run deck                              # http://127.0.0.1:4317 · host/data/deck.sqlite
npm run deck -- --port 4400               # any flag below passes through
npm run deck -- --no-poll                 # no automatic Priors polling (manual Poll still works)
npm run deck -- --db :memory:             # ephemeral world
```

| Flag | Env | Default | Meaning |
| --- | --- | --- | --- |
| `--port` | `DECK_PORT` | `4317` | HTTP port |
| `--host` | `DECK_HOST` | `127.0.0.1` | Bind address. There is no auth — keep it on loopback unless you put an authenticating proxy in front. |
| `--db` | `DECK_DB` | `host/data/deck.sqlite` | SQLite file (`:memory:` allowed) |
| `--poll-ms` | `DECK_PRIORS_POLL_MS` | `21600000` (6 h) | Interval between automatic Priors polls; minimum 5 s (env and flag are clamped) |
| `--poll-url` | `DECK_PRIORS_URL` | `https://mypriors.com/api/v1/subsidies` | Priors endpoint |
| `--no-poll` | `DECK_PRIORS_POLL=off` | polling on | Disable automatic polling |
| — | `DECK_SCHEDULER_MS` | `5000` (min 1 s) | Scheduler loop cadence |

The first automatic poll runs about a second after start; later polls run every interval after the previous one settles. A manual poll (top-bar button, Priors tab, `POST /api/priors/refresh`) uses the same single-flight path and does not disturb the schedule cadence. On SIGINT/SIGTERM the server closes SSE clients, stops timers, awaits any in-flight poll and closes SQLite.

Requirements: Node 22.19+. `node:sqlite` is built in (experimental in Node 22, so the npm script passes `--disable-warning=ExperimentalWarning`). No runtime dependencies; the UI is plain HTML/CSS/ES module.

## Architecture

```
browser (Flight Deck: index.html + app.js)
   │  GET /api/snapshot · POST /api/* · GET /api/stream (SSE change frames)
   ▼
host/server.mjs      HTTP routing, JSON validation, static files, SSE broadcast, CLI
   ▼
host/service.mjs     BrokerService — the single writer
   │                 · mutate(): engine call → SQLite commit (state + event + meta + poll row)
   │                   on any error: in-memory state restored from the pre-mutation snapshot
   │                 · Priors poller (setTimeout chain, single-flight, last-good snapshot)
   │                 · scheduler tick (lease expiry, stale meters, only writes when needed)
   │                 · simulator (clock, app spend, meter samples, hidden usage, resets)
   ▼
host/store.mjs       SQLite (WAL): engine_state, meta, events, priors_polls
   ▼
src/*.ts             model-kit engine (pure, JSON-serialisable state)
```

### Persistence model

One SQLite file with four tables:

| Table | Contents |
| --- | --- |
| `engine_state` | Single row (`id = 1`): full serialized `EngineState`, revision, wall timestamp |
| `meta` | JSON host settings: simulated clock, dollar cap, Priors mode, last cached Priors snapshot, poll status, simulator spend counter |
| `events` | Append-only activity log (last 600 kept): simulated timestamp, wall timestamp, type, summary, JSON detail |
| `priors_polls` | One row per poll attempt (last 120 kept): wall time, ok, status, version, date, error, duration |

Every mutation goes through `BrokerService._mutate`: the engine function runs on the in-process state, then the new snapshot, the activity event, any meta updates and an optional poll row are written in one `BEGIN IMMEDIATE … COMMIT`. If the engine throws or the commit fails, the old snapshot string is deserialized back, so memory and disk stay aligned and no event is written. A rejected request therefore leaves revision, state and log untouched.

Restarting on the same file reloads the engine state and all host meta (clock, cap, mode, cached Priors, poll status, spend counter). The simulated clock is independent of wall-clock time, so a resumed deck continues where it stopped; only Priors polling and poll timestamps use wall time.

`GET /api/state` returns the portable engine JSON (`serializeState`). `POST /api/state {json}` validates it with `deserializeState` and replaces the state inside a transaction. The engine JSON carries no host clock, so import aligns the simulated clock with the newest timestamp found in samples, signals, spend and lease creation (or `body.clock` if supplied). Cap and Priors mode are host settings and stay as they are.

## Priors poller

- The bundled snapshot (`src/priors-snapshot.ts`) seeds a fresh world. Every poll calls `fetchPriors({url, timeoutMs: 20000})` and validates with `normalizePriors` before anything is written.
- Outcomes:
  - **`updated`** — version, date or derived promo registry differs from the current state (or Priors is primary and no snapshot is loaded yet). The snapshot and its dated promotions replace the registry via `applyPriorsSnapshot`, local observations are repriced, an activity event and poll row are written in the same transaction, and the cached snapshot in `meta` is refreshed.
  - **`unchanged`** — same version, date and promo registry as the current state. The poll row, poll status and cached snapshot update; the engine state and revision are untouched.
  - **`stored`** — local-only mode is on: the fetched snapshot is cached for the next switch to Priors, but never applied or auto-switched.
  - **`failed`** — network error, timeout, non-2xx or malformed payload. The previous snapshot, promos and rates stay in force; the poll row records the error, `consecutiveFailures` increments, and recovery resets the streak. There is no silent fallback to local estimation as long as a Priors snapshot is loaded.
- Status exposed in `GET /api/snapshot` (`priors.poll`) and `/api/health`: mode, enabled, interval, next poll time, last attempt/success, last result, duration, version/date, failure streak, totals, last error, and the 10 most recent poll rows (`GET /api/priors/polls` returns 40).
- Polls are single-flight: a manual poll during an automatic one returns the same promise. Poll timestamps are wall-clock UTC; the dashboard labels this so it does not look like simulated time.
- Without network the host keeps working: the bundled snapshot stays primary and the activity is identical apart from the failed-poll status. Set `--no-poll` to avoid the periodic attempts entirely.

## Scheduler

`runSchedulerTick()` runs every `DECK_SCHEDULER_MS` (and right after `setClock`):

1. `expireLeases(state, now)` expires active leases whose TTL has passed.
2. Stale-meter candidates are computed first; signals are raised via `scanForStaleMeters` (severity `critical` if an active lease depends on that plan) only when a new stale sample appears.
3. If anything is new, a `scheduler` activity event is committed; otherwise nothing is written (no log spam).

The Timeline tab shows `nextWakeups(state, now)`: lease expiries, meter staleness deadlines, rolling-window refill estimates and promo start/end edges. Advance the simulated clock far enough and the scheduler acts on the first two; refills and promo edges are shown for planning.

## The simulated world

Only the provider side is simulated:

| App | Simulated pace |
| --- | --- |
| Token Solve | $1.00 / simulated minute |
| Token Build | $0.60 / simulated minute |
| Token Share | $0.35 / simulated minute |

Unknown app names spend at $0.50/min. Paces are in API-list-price dollars; the lease is charged the nominal amount and the meter moves by the promo-normalised amount.

Seeded windows at the start (simulated clock `2026-12-31T12:00:00Z`):

| Plan | Window | Kind | Used | Resets at |
| --- | --- | --- | --- | --- |
| Claude Pro | `five_hour` | session | 58% | +2 h, then every 5 h |
| Claude Pro | `seven_day` | weekly | 35% | +3 d, then every 7 d |
| OpenCode Go | `go_rolling` | session | 30% | +2 h, then every 5 h |
| OpenCode Go | `go_weekly` | weekly | 42% | +3 d, then every 7 d |
| OpenCode Go | `go_monthly` | monthly | 22% | +20 d, then every 30.4 d |
| Google AI Pro | `gemini-weekly` | weekly | 20% | +3 d, then every 7 d |

`POST /api/sim/advance {minutes | ms, hidden?}`:

- If any active lease currently evaluates to `continue`, the advance is stepped one simulated minute at a time: each runnable lease is charged `min(pace × minutes, remaining cap)`, recorded as a spend event at the end of that minute, and then every window gets a fresh meter sample at the same instant. That order lets the engine reconcile cleanly: pending spend is consumed by the meter rise and closes into observations once a window moves five points.
- If nothing is runnable the clock jumps straight to the target and still emits one fresh sample per window, so meters never go stale just because time was skipped.
- A window whose `resetsAt` has passed is reset first (used becomes zero, `resetsAt` advances by whole window lengths); the post-reset reading is explicit, matching the engine rule that wall-clock passing a reset never zeroes usage.
- Meter growth is `(pending normalised spend + hidden normalised usage) ÷ the window's normal rate`. The normal rate comes from the loaded Priors snapshot when it covers the window, otherwise the local epoch or published fallback. That keeps ordinary spend consistent with Priors; `hidden` is usage the tracked apps never reported.
- `hidden: [{tool, plan, window, nominalUsd}]` spreads extra usage evenly across the simulated interval (e.g. a stray device on the same Claude Pro account). It moves only the named window's meter and creates no spend event — exactly what produces a clean stretch that disagrees with Priors.
- Leases are not auto-released when their evaluation flips to `stop` or `wait`; like a real app they keep their reservation until the owner switches, releases it, or the TTL expires.

## HTTP API

All request bodies and responses are JSON. Errors are `{ "error": "message" }` with status 400; unknown endpoints are 404.

| Method & path | Body | Result / notes |
| --- | --- | --- |
| `GET /api/health` | — | Liveness, simulated clock, engine revision, poller summary |
| `GET /api/snapshot` | — | Full view model for the UI: clock, cap, plans/windows/rates/meters/ceilings, leases with live evaluations, signals, promos, wakeups, activity, poll status/history, assumptions |
| `GET /api/stream` | — | SSE. `event: hello` on connect, then `event: change` with `{reason, revision, clock}` after every committed write (including background polls and scheduler ticks) |
| `POST /api/cap` | `{capUsd}` | Set the canonical dollar cap (`$0 … $1,000,000`) |
| `POST /api/meter` | `{tool, plan, window, kind?, usedPercent, resetsAt?, at?, source?}` | `addMeterSample` with the host clock as the skew guard |
| `POST /api/spend` | `{id?, runId, app, tool, plan, usd, leaseId?, at?, model?}` | `recordSpend`; unknown lease / run-app-plan mismatch throws |
| `POST /api/leases/admit` | `{id?, runId, app, tool, plan, capUsd, ttlMs?}` | `admitLease` → `start` / `wait` / `deny` with reasons, `waitUntil`, `maxCapUsd` |
| `POST /api/leases/:id/evaluate` | — | `evaluateLease` → `continue` / `wait` / `stop` |
| `POST /api/leases/:id/switch` | lease request | `switchLease`; admits first, releases only on success |
| `POST /api/leases/:id/renew` | `{ttlMs?}` | `renewLease`; `null` if not renewable |
| `POST /api/leases/:id/release` | — | `releaseLease` |
| `POST /api/signals/:id/ack` · `/resolve` | — | `acknowledgeSignal` / `resolveSignal` |
| `POST /api/investigate` | `{tool, plan, window?}` | `buildEvidencePacket` + `buildInvestigationPrompt` + `investigationTitle` |
| `POST /api/verdict` | `{tool, plan, window?, text \| verdict, confirm: true}` | `parseInvestigationVerdict` + `applyInvestigationVerdict`; refuses without explicit `confirm: true` |
| `POST /api/priors/refresh` | — | Poll Priors once → `{ok, status: updated\|unchanged\|stored\|failed, date, version, promotions, durationMs, error?}` |
| `POST /api/priors/mode` | `{mode: "priors" \| "local"}` | Switch primary source; local mode seeds published/chart priors and uses the local promo fallback; switching back applies the cached snapshot |
| `POST /api/sim/advance` | `{minutes \| ms, hidden?}` | Advance the simulated clock (max 45 days per call) |
| `POST /api/clock` | `{at}` | Jump the clock without simulating; runs a scheduler pass |
| `GET /api/state` | — | `{json, revision, bytes, exportedAt, clock, capUsd, priorsMode}` |
| `POST /api/state` | `{json, clock?}` | Import a serialized engine state; clock aligns to the newest timestamp inside it unless `clock` is given |
| `POST /api/reset` | — | Fresh deck: bundled snapshot, seeded meters, `$8` cap, clock back to 2026-12-31 12:00 UTC, activity cleared |
| `POST /api/scheduler/tick` | — | Run one scheduler pass now (mostly for tests/ops) |

## Flight Deck UI

Open <http://127.0.0.1:4317>. Layout: tour rail (left), stage + linked cap mixer + plan cards + leases (centre), inspector with Signals / Investigate / Timeline / Priors / Activity / State tabs (right). The UI subscribes to `/api/stream` and refetches the snapshot on change; edits in progress (cap field, verdict JSON, state box) are not overwritten.

Guided beats (best run in order; **Reset deck** replays them):

1. **Morning rates** — polls Priors through the real fetch path; shows the snapshot, promo and rate bands. A failed poll keeps the last good snapshot and says so.
2. **The linked cap** — sets a $12 cap; drag any slider and every other slider and readout moves with it (`percent = cap ÷ effectiveRate`; 5-hour values above 100% are shown as `1× + n%`). The mixer and plan ceilings show what each plan can still admit.
3. **A run asks for money** — Token Solve $22 starts, Token Build $20 waits for the 5-hour refill, Token Share $500 is denied with the binding limit and the max cap that would have fit, and a retry returns the same lease.
4. **The day spends** — 25 simulated minutes, 22 one-minute spend events, the lease hits its dollar cap and stops, the 5-hour meter reaches 94.5% without crossing the 95% safety line, and clean five-point stretches close into local observations.
5. **Midnight at the promo cliff** — jumps to 23:55 UTC on 3 January, admits a $250 run at the 2× rate, steps across midnight; the 2× offer expires, rates halve, the same cap buys twice the limit, and the post-cliff evaluation stops the run before the weekly safety line would be breached.
6. **The meter disagrees** — 12 simulated minutes with $12 of reported spend and $12 of hidden usage. Clean weekly stretches imply about $1.075/point against Priors' $2.151 — two `prior-mismatch` signals and a new local epoch, while Priors stays primary. The Investigate tab receives the evidence packet (run ids pseudonymised) and T3 Code prompt; preset verdicts show both outcomes: no actionable change, or a user-confirmed 1.5× Anthropic promo (forward-dated from 02:00 UTC) that is added and repriced. Acknowledge/Resolve clear the attached signal.
7. **Switch and survive** — jumps to 05:20 UTC where the added promo is live, admits Token Build on Claude Pro, switches it to OpenCode Go (atomic replace), admits Token Share on Google AI Pro, tries a $900 switch that is refused while the old lease stays active, renews, advances 35 minutes (the OpenCode lease hits the 95% rolling line, waits, then expires; Google stays within its cap), releases, advances again.
8. **Lights out (local backup)** — turns Priors off: the local estimator shows its measured epochs, including the 50% weekly error the stray device caused, which is the point of keeping Priors primary and investigating mismatches. "Turn Priors back on" restores the snapshot as primary. The State tab exports/imports the portable engine JSON.

After the last beat (or via “Switch to free play”) the stage becomes a control console: admit a lease, advance the clock with optional outside usage, switch a lease, report spend, send a meter sample; lease rows also expose Evaluate / Renew / Release.

## Notes and limits

- **Single process, one writer.** `BrokerService` assumes one Node process owns the SQLite file. Do not open the same file from two hosts. This matches how the owning service is meant to be built; it is not a multi-process lock.
- **Localhost only by default.** No authentication, no TLS, no CORS headers. The API can change caps, spend and prices; treat it as a local operator console or put it behind your own auth and proxy.
- **No real providers.** No provider credentials or logs are read. Meters and spend enter through the same endpoints the simulator uses, so a real adapter is an ingestion client against `/api/meter` and `/api/spend`.
- **Simulation shortcuts.** Meter growth uses the current normal rate so clean spend matches Priors by construction; hidden usage is spread evenly; provider-side rate changes can only be simulated by hidden usage, editing the promo registry through a confirmed verdict, or switching to local mode.
- **Bounded by the engine's rules.** Window-share assumptions, the single tool/plan key (no account dimension) and the inherent ambiguity between hidden usage and a quiet rate cut are unchanged from the library and documented in the main README.

## Tests

`npm test` runs the library suites and `test/host.test.mjs`:

- stale-meter signals bump `state.revision`;
- state, clock, leases, cap and activity survive a restart;
- failed mutations roll back memory, revision, disk and event log;
- Priors polling: apply, duplicate no-op, failure keeps snapshot, recovery, local-mode caching, switch back to cached snapshot;
- automatic polling fires on its interval and stops on close;
- scheduler expiry + stale detection + no-op quiet passes;
- the eight-beat day end to end, including export → reset → import;
- HTTP API, static UI, SSE change frames, error codes and state transfer.
