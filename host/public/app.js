// Model Kit Flight Deck — browser client for the reference host.
// No framework, no build step: plain ES module talking to the host's JSON API + SSE stream.

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const HOUR = 3_600_000;
const MIN = 60_000;
const DAY = 24 * HOUR;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const PLAN_COLORS = { claude: "#6ee7c8", opencode: "#c4b5fd", google: "#f6c76b" };
const VERDICT_CLASS = { start: "mint", continue: "mint", wait: "amber", deny: "rose", stop: "rose" };
const KIND_SHORT = { session: "5-hour", weekly: "weekly", monthly: "monthly" };

const PRESETS = {
  outside: JSON.stringify(
    {
      verdict: "unknown",
      confidence: "medium",
      explanation:
        "Tracked spend explains only half of the weekly meter movement on this Claude Pro account. Another device or app outside the Token Suite is probably spending on the same plan. No rate or promo change is justified; keep Priors primary.",
      suggestedPromos: [],
      suggestedNormalRate: null,
    },
    null,
    2,
  ),
  promo: JSON.stringify(
    {
      verdict: "promo",
      confidence: "medium",
      explanation:
        "Anthropic added a 1.5x extension to the holiday offer, counting from 02:00 UTC on 4 Jan until 02:00 UTC on 5 Jan. Treat the dollar figure as provisional until the provider confirms it.",
      suggestedPromos: [
        {
          company: "Anthropic",
          times: 1.5,
          from: "2027-01-04T02:00:00.000Z",
          to: "2027-01-05T02:00:00.000Z",
          source: "https://example.invalid/demo-only",
        },
      ],
      suggestedNormalRate: null,
    },
    null,
    2,
  ),
};

// ------------------------------------------------------------------ formatting

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function round2(n) {
  return Math.round(n * 100) / 100;
}
function pad2(n) {
  return String(n).padStart(2, "0");
}
function timeHM(ms) {
  const d = new Date(ms);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}
function dayMon(ms) {
  const d = new Date(ms);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}
function clockLabel(ms) {
  const d = new Date(ms);
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} · ${timeHM(ms)} UTC`;
}
function whenLabel(ms) {
  const d = new Date(ms);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${timeHM(ms)} UTC`;
}
function fmtUsd(n, d = 2) {
  return n === null || n === undefined || !Number.isFinite(Number(n)) ? "—" : `$${Number(n).toFixed(d)}`;
}
function fmtRate(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return "—";
  const v = Number(n);
  return `$${v >= 10 ? v.toFixed(2) : v >= 1 ? v.toFixed(3) : v.toFixed(4)}`;
}
function fmtPct(n, d = 1) {
  return n === null || n === undefined || !Number.isFinite(Number(n)) ? "—" : `${Number(n).toFixed(d)}%`;
}
function fmtPoints(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return "—";
  return Number(n) >= 100 ? Number(n).toFixed(0) : Number(n) >= 10 ? Number(n).toFixed(1) : Number(n).toFixed(2);
}
function fmtDur(ms) {
  const a = Math.abs(ms);
  if (a < MIN) return `${Math.max(1, Math.round(a / 1000))}s`;
  if (a < HOUR) return `${Math.round(a / MIN)} min`;
  if (a < DAY) {
    const h = Math.floor(a / HOUR);
    const m = Math.round((a - h * HOUR) / MIN);
    return m ? `${h}h ${m}m` : `${h}h`;
  }
  const d = Math.floor(a / DAY);
  const h = Math.round((a - d * DAY) / HOUR);
  return h ? `${d}d ${h}h` : `${d}d`;
}
function shortVersion(v) {
  return typeof v === "string" && v.length > 14 ? `${v.slice(0, 12)}…` : String(v ?? "");
}
function pctLabel(p) {
  if (p === null || p === undefined || !Number.isFinite(Number(p))) return "—";
  return p >= 100 ? `${p.toFixed(0)}%` : p >= 10 ? `${p.toFixed(1)}%` : `${p.toFixed(2)}%`;
}
function splitMixed(total) {
  if (!(total > 0)) return { totalPercent: 0, extraWindows: 0, remainderPercent: 0 };
  const nearest = Math.round(total / 100) * 100;
  const snapped = Math.abs(total - nearest) < 1e-9 ? nearest : total;
  if (snapped <= 100) return { totalPercent: total, extraWindows: 0, remainderPercent: snapped };
  const extra = Math.ceil(snapped / 100) - 1;
  let remainder = snapped - extra * 100;
  if (Math.abs(remainder) < 1e-9) remainder = 100;
  return { totalPercent: snapped, extraWindows: extra, remainderPercent: remainder };
}
function mixedLabel(total) {
  const s = splitMixed(total);
  const rem = s.remainderPercent.toFixed(1).replace(/\.0$/, "");
  return s.extraWindows > 0 ? `${s.extraWindows}× + ${rem}%` : `${rem}%`;
}

// ------------------------------------------------------------------ state

let S = null;
let refreshing = false;
let refreshQueued = false;
let refreshTimer = null;
let toastTimer = null;

const ui = {
  beat: 0,
  done: new Set(),
  free: false,
  tab: "signals",
  busy: false,
  stageResult: null,
  evidence: null,
  evidenceKey: null,
  evidenceSignalId: null,
  verdictResult: null,
  stateResult: null,
  preset: "outside",
  verdictDirty: false,
  mixerSig: "",
  dragging: false,
  capDraft: null,
};

function planOf(snap, plan) {
  return snap.plans.find((p) => p.plan === plan) || null;
}
function findWindowByKey(snap, key) {
  for (const p of snap.plans) for (const w of p.windows) if (`${w.tool}|${w.plan}|${w.window}` === key) return w;
  return null;
}
function winOf(snap, plan, window) {
  return planOf(snap, plan)?.windows.find((w) => w.window === window) || null;
}

// ------------------------------------------------------------------ API + refresh

async function api(path, body) {
  const init = body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  const res = await fetch(path, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refresh().catch(() => {});
  }, 140);
}

async function refresh() {
  if (refreshing) {
    refreshQueued = true;
    return;
  }
  refreshing = true;
  try {
    S = await api("/api/snapshot");
    render();
  } catch (err) {
    console.error("[deck] refresh failed", err);
    toast(err instanceof TypeError ? `Host unreachable: ${err.message}` : `Refresh failed: ${err.message}`, "bad");
  } finally {
    refreshing = false;
    if (refreshQueued) {
      refreshQueued = false;
      refresh().catch(() => {});
    }
  }
}

function connectStream() {
  try {
    const es = new EventSource("/api/stream");
    es.addEventListener("change", () => scheduleRefresh());
  } catch {
    // Polling via refresh() still works if SSE is unavailable.
  }
}

function toast(message, tone = "") {
  const el = $("#toast");
  el.textContent = message;
  el.className = `toast ${tone}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 4200);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

// ------------------------------------------------------------------ render: top bar + rail

function pollCountdown(poll) {
  if (!poll.enabled) return "auto-poll off";
  if (!poll.nextPollAt) return "poller starting…";
  return `next poll in ${fmtDur(Math.max(0, poll.nextPollAt - Date.now()))}`;
}

function renderTopbar() {
  if (!S) return;
  $("#clockDate").textContent = clockLabel(S.clock.now);
  const poll = S.priors.poll;
  const cur = S.priors.current;
  const snap = cur ? `${esc(cur.date)} · v ${esc(cur.versionShort)}` : "local mode";
  const next = pollCountdown(poll);
  let cls = "wait";
  let text = "";
  if (S.priors.mode === "local") {
    cls = "wait";
    text = `<b>Priors off</b><span class="pill-sub">local estimator · ${poll.enabled ? esc(next) : "auto-poll off"}</span>`;
  } else if (poll.lastOk === true) {
    cls = "ok";
    const what = poll.lastStatus === "updated" ? "updated" : poll.lastStatus === "unchanged" ? "unchanged" : "cached";
    text = `<b>Priors primary</b><span>snapshot ${snap} · last poll ${esc(what)}${poll.lastDurationMs !== null && poll.lastDurationMs !== undefined ? ` in ${poll.lastDurationMs} ms` : ""} · ${esc(next)}</span>`;
  } else if (poll.lastOk === false) {
    cls = "fail";
    text = `<b>Priors poll failed</b><span class="pill-sub">${poll.consecutiveFailures}× in a row · keeping snapshot ${snap} · ${esc(next)}</span>`;
  } else {
    text = `<b>Priors primary</b><span>snapshot ${snap} · ${esc(next)}</span>`;
  }
  const pill = $("#priorsPill");
  pill.className = `priors-pill ${cls}`;
  pill.innerHTML = `<span class="pill-dot"></span><span>${text}</span>`;
}

function renderRail() {
  $("#tourProgress").textContent = `${ui.done.size} / ${BEATS.length}`;
  $("#tourList").innerHTML = BEATS.map((b, i) => {
    const active = i === ui.beat && !ui.free;
    const done = ui.done.has(i);
    return `<li><button class="tour-item ${active ? "active" : ""} ${done ? "done" : ""}" data-action="select-beat" data-beat="${i}">
      <span class="tour-num">${done && !active ? "✓" : i + 1}</span>
      <span class="tour-text"><span class="tour-title">${esc(b.title)}</span><span class="tour-sub">${esc(b.sub)}</span></span>
    </button></li>`;
  }).join("");
  $("#freeToggle").textContent = ui.free ? "← Back to the guided day" : "Switch to free play";
  const a = S.assumptions;
  $("#assumptionsList").innerHTML = [
    ["Claude 5h share", `${(a.claudeSessionShareOfWeekly * 100).toFixed(1)}% of weekly`],
    ["Safety margin", `${a.safetyMarginPoints} points`],
    ["Meter stale after", `${Math.round(a.staleMeterMs / MIN)} min`],
    ["Lease TTL", `${Math.round(a.leaseTtlMs / MIN)} min`],
    ["Priors mismatch band", `±${(a.inconsistencyTolerance * 100).toFixed(0)}%`],
    ["Reservation band", `low end −${(a.priorUncertaintyRatio * 100).toFixed(0)}%`],
    ["Sim step while spending", `${Math.round(a.simStepMs / 1000)}s`],
    ["Priors poll cadence", fmtDur(a.priorsPollDefaultMs)],
  ]
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`)
    .join("");
}

// ------------------------------------------------------------------ render: stage

function renderStage() {
  const runBtn = $("#stageRun");
  const altBtn = $("#stageAlt");
  const stageResult = $("#stageResult");
  const prev = $("#prevBeat");
  const next = $("#nextBeat");
  if (ui.free) {
    $("#stageKicker").textContent = "FREE PLAY";
    $("#stageTitle").textContent = "Drive the broker yourself";
    $("#stageLead").innerHTML =
      "Every form below calls the same host API the guided beats use. Admit a lease, advance the simulated clock, switch plans, report spend or send a meter sample. The broker answers live and every mutation is committed to SQLite. Switch back to the guided day any time; beats are best run in order.";
    runBtn.hidden = true;
    altBtn.hidden = true;
    $("#freePlay").hidden = false;
    prev.hidden = true;
    next.hidden = true;
  } else {
    const b = BEATS[ui.beat];
    $("#freePlay").hidden = true;
    $("#stageKicker").textContent = `BEAT ${ui.beat + 1} / ${BEATS.length} · ${b.kicker}`;
    $("#stageTitle").textContent = b.title;
    $("#stageLead").innerHTML = b.lead;
    runBtn.hidden = b.hideRun ? Boolean(b.hideRun(S)) : false;
    runBtn.textContent = ui.busy ? "Working…" : b.action || "Run beat";
    runBtn.classList.toggle("busy", ui.busy);
    const altLabel = b.altLabel ? b.altLabel(S) : null;
    altBtn.hidden = !altLabel;
    if (altLabel) altBtn.textContent = altLabel;
    prev.hidden = false;
    prev.disabled = ui.beat === 0;
    next.hidden = false;
    next.disabled = ui.busy;
    next.textContent = ui.beat >= BEATS.length - 1 ? "End of the day →" : "Next beat →";
  }
  if (ui.stageResult) {
    stageResult.hidden = false;
    stageResult.className = `result ${ui.stageResult.tone || ""}`;
    stageResult.innerHTML = ui.stageResult.html;
  } else {
    stageResult.hidden = true;
    stageResult.innerHTML = "";
  }
}

// ------------------------------------------------------------------ render: mixer

function mixerWindows() {
  return S.plans.flatMap((p) => p.windows.map((w) => ({ ...w, company: p.company })));
}

function buildMixerRows() {
  const wins = mixerWindows();
  const sig = wins.map((w) => `${w.tool}|${w.plan}|${w.window}|${w.kind}`).join(",");
  if (ui.mixerSig === sig) return;
  ui.mixerSig = sig;
  $("#mixerRows").innerHTML = wins
    .map((w) => {
      const key = `${w.tool}|${w.plan}|${w.window}`;
      const max = w.kind === "session" ? 200 : 100;
      return `<div class="mixer-row" data-window="${esc(key)}" style="--plan-color:${PLAN_COLORS[w.tool] || "#6ee7c8"}">
        <div class="mr-info"><span class="mr-name">${esc(w.plan)}</span><span class="mr-sub">${esc(w.kindLabel)}${w.kind === "session" ? " · rolls over" : ""}</span></div>
        <input class="mr-range" type="range" min="0" max="${max}" step="0.1" value="0" aria-label="${esc(w.plan)} ${esc(w.kindLabel)}: share of the dollar cap" />
        <div class="mr-out"><b class="mr-val">—</b><span class="mr-cap">—</span></div>
      </div>`;
    })
    .join("");
}

function updateMixerValues(cap, opts = {}) {
  const capEl = $("#capInput");
  if (!opts.skipCapInput && document.activeElement !== capEl) capEl.value = String(round2(cap));
  for (const row of $$(".mixer-row", $("#mixerRows"))) {
    const w = findWindowByKey(S, row.dataset.window);
    if (!w) continue;
    const rate = w.rate.effectiveRate;
    const range = $(".mr-range", row);
    const pct = rate && rate > 0 ? cap / rate : null;
    const max = w.kind === "session" ? 200 : 100;
    range.disabled = pct === null;
    if (opts.skipActive || document.activeElement !== range) range.value = String(Math.min(max, Math.max(0, pct ?? 0)));
    $(".mr-val", row).textContent = pct === null ? "no rate" : w.kind === "session" ? mixedLabel(pct) : pctLabel(pct);
    $(".mr-cap", row).textContent =
      pct === null
        ? "no rate yet"
        : `${fmtUsd(cap)} cap · ${fmtPoints(pct)} pts at ${fmtRate(rate)}/pt${w.rate.promoMultiplier !== 1 ? ` · ×${w.rate.promoMultiplier} promo` : ""}`;
  }
  const promo = S.activePromos.length
    ? `Live promo: ${S.activePromos.map((p) => `${esc(p.company)} ×${p.times} until ${whenLabel(p.endsAt)}`).join("; ")}. `
    : "No promo is active right now. ";
  $("#mixerHint").innerHTML = `${promo}The cap is stored once on the host; every percent is recalculated from the live rate. Drag any slider, or type a dollar amount. <b>Ceilings</b> show what each plan can still admit given used %, other leases and the ${S.assumptions.safetyMarginPoints}-point safety margin.`;
}

function renderMixer() {
  buildMixerRows();
  updateMixerValues(ui.capDraft !== null ? ui.capDraft : S.capUsd, { skipActive: ui.dragging || ui.capDraft !== null });
  $("#ceilingChips").innerHTML = S.plans
    .map((p) =>
      p.ceiling.usd === null
        ? `<span class="chip"><b>${esc(p.plan)}</b> ceiling unknown</span>`
        : `<span class="chip"><b>${esc(p.plan)}</b> max ${fmtUsd(p.ceiling.usd)}${p.ceiling.sessionLabel ? ` · 5h ${esc(p.ceiling.sessionLabel)}` : ""}</span>`,
    )
    .join("");
}

async function setCap(capUsd) {
  try {
    await api("/api/cap", { capUsd });
  } catch (err) {
    toast(err.message, "bad");
  }
  ui.capDraft = null;
  await refresh();
}

function onSliderInput(e) {
  const w = findWindowByKey(S, e.target.closest(".mixer-row").dataset.window);
  if (!w || !w.rate.effectiveRate) return;
  ui.capDraft = round2(Number(e.target.value) * w.rate.effectiveRate);
  updateMixerValues(ui.capDraft, { skipActive: true, skipCapInput: document.activeElement === $("#capInput") });
}

async function onSliderCommit(e) {
  ui.dragging = false;
  const w = findWindowByKey(S, e.target.closest(".mixer-row").dataset.window);
  if (!w || !w.rate.effectiveRate) return;
  await setCap(round2(Number(e.target.value) * w.rate.effectiveRate));
}

// ------------------------------------------------------------------ render: plans + leases

function rateChip(w) {
  const local = S.priors.mode === "local";
  const cls = w.rate.source === "priors" ? "priors" : local ? "local" : "";
  const label = w.rate.source === "priors" ? "Priors" : w.rate.source || "none";
  const conf = w.rate.confidence && w.rate.confidence !== "primary" ? ` · ${w.rate.confidence}` : "";
  return `<span class="rate-chip ${cls}" title="${esc(w.rate.note || "")}">${esc(label + conf)}</span>`;
}

function renderPlans() {
  $("#plans").innerHTML = S.plans
    .map((p) => {
      const c = p.ceiling;
      const windowsHtml = p.windows
        .map((w) => {
          const used = w.meter ? w.meter.usedPercent : 0;
          const threshold = 100 - S.assumptions.safetyMarginPoints;
          const fillCls = !w.meter || w.meter.stale || used >= threshold ? "bad" : used >= threshold - 15 ? "warn" : "";
          const flags = [];
          if (w.rate.promoMultiplier !== 1) flags.push(`<span class="rate-chip promo">×${w.rate.promoMultiplier} promo</span>`);
          if (w.rate.changing) flags.push(`<span class="rate-chip changing">changing</span>`);
          if (w.meter && w.meter.stale) flags.push(`<span class="rate-chip stale">meter stale</span>`);
          const resets = w.meter ? `resets ${whenLabel(w.meter.resetsAt)} · ${w.meter.ageMs < MIN ? "fresh" : `${Math.round(w.meter.ageMs / MIN)} min old`}` : "no reading";
          const capEffect = w.capView && w.capView.mixedLabel ? `${fmtUsd(S.capUsd)} cap → <b>${esc(w.capView.mixedLabel)}</b>` : "no cap view";
          const meta = [];
          if (w.note) meta.push(esc(w.note));
          if (S.priors.mode === "local" && w.localEpoch) {
            meta.push(`local epoch v${w.localEpoch.version} · ${esc(w.localEpoch.source)} · ${w.localEpoch.observations} obs${w.localEpoch.pending ? ` · ${w.localEpoch.pending} pending` : ""}${w.rate.points ? ` · ${fmtPoints(w.rate.points)} recent pts` : ""}`);
          }
          if (w.chunk && w.chunk.points > 0) {
            meta.push(`open stretch ${fmtPoints(w.chunk.points)} pts · ${w.chunk.contaminated ? "no tracked spend" : `implies ${fmtRate(w.chunk.rate)}/pt`}`);
          }
          return `<div class="win">
            <div class="win-head">
              <div><span class="win-name">${esc(w.kindLabel)}</span><span class="win-id">${esc(w.window)}</span></div>
              <div class="win-rate">${fmtRate(w.rate.effectiveRate)}<span>/pt</span> ${rateChip(w)} ${flags.join(" ")}</div>
            </div>
            <div class="meter-wrap"><div class="meter"><div class="meter-fill ${fillCls}" style="width:${Math.min(100, Math.max(0, used)).toFixed(1)}%"></div></div><div class="meter-mark" style="left:${threshold}%"></div></div>
            <div class="win-foot"><span><b>${used.toFixed(1)}%</b> used · ${resets}</span><span>${capEffect}</span></div>
            ${meta.length ? `<div class="win-meta">${meta.join(" · ")}</div>` : ""}
          </div>`;
        })
        .join("");
      const bind =
        c.usd === null
          ? `unknown ceiling — ${esc(c.reason || "no rate")}`
          : `tightest limit: <b>${esc(c.bindingWindow || "—")}</b>${c.sessionLabel ? ` · on the 5-hour slider: <b>${esc(c.sessionLabel)}</b>` : ""}`;
      return `<article class="plan-card" style="--plan-color:${PLAN_COLORS[p.tool] || "#6ee7c8"}">
        <header class="plan-head">
          <div><h3>${esc(p.plan)}</h3><span class="plan-sub">${esc(p.company)} · ${S.priors.mode === "priors" ? "Priors primary" : "local estimator"}</span></div>
          <div class="plan-ceil ${c.usd === null ? "unknown" : ""}"><span class="kicker">MAX CAP NOW</span><strong>${c.usd === null ? "unknown" : fmtUsd(c.usd)}</strong></div>
        </header>
        <p class="plan-bind">${bind}</p>
        ${windowsHtml}
        <div class="plan-foot"><span>${p.windows.length} limit${p.windows.length === 1 ? "" : "s"} tracked</span><button class="btn ghost small" data-action="investigate-plan" data-tool="${esc(p.tool)}" data-plan="${esc(p.plan)}">Investigate plan</button></div>
      </article>`;
    })
    .join("");
}

function renderLeases() {
  const leases = S.leases;
  const active = leases.filter((l) => l.status === "active").length;
  $("#leaseSummary").textContent = leases.length ? `${active} active · ${leases.length} total` : "none yet";
  if (!leases.length) {
    $("#leaseList").innerHTML = `<div class="empty"><strong>No leases yet.</strong> When an app asks to run, admission starts a lease, tells it when to wait, or denies it with the maximum cap that would have fit. Run Beat 3 to see all three answers.</div>`;
    return;
  }
  $("#leaseList").innerHTML = leases
    .slice(0, 16)
    .map((l) => {
      const ev = l.evaluation;
      const activeNow = l.status === "active";
      const verdict = ev ? ev.verdict : l.status;
      const pct = Math.min(100, (l.spentUsd / l.capUsd) * 100);
      const fillCls = pct >= 99.5 ? "bad" : pct >= 80 ? "warn" : "";
      const buttons = activeNow
        ? `<button class="btn ghost small" data-action="lease-eval" data-id="${esc(l.id)}">Evaluate</button><button class="btn ghost small" data-action="lease-renew" data-id="${esc(l.id)}">Renew</button><button class="btn ghost small" data-action="lease-release" data-id="${esc(l.id)}">Release</button>`
        : "";
      const expiry = activeNow
        ? ` · expires ${whenLabel(l.expiresAt)} (${l.expiresInMs > 0 ? `in ${fmtDur(l.expiresInMs)}` : "past due"})`
        : l.status === "expired"
          ? ` · expired ${whenLabel(l.expiresAt)}`
          : "";
      const reason = ev && ev.reasons && ev.reasons[0] ? ev.reasons[0] : "";
      return `<div class="lease ${activeNow ? "" : "inactive"}">
        <div class="lease-main">
          <div class="lease-title"><code>${esc(l.id)}</code><span class="lease-run">${esc(l.app)} · ${esc(l.runId)}</span><span class="vbadge ${VERDICT_CLASS[verdict] || "muted"}">${esc(verdict)}</span></div>
          <div class="lease-sub">${esc(l.plan)} · ${esc(l.status)}${expiry} · simulated pace ${fmtUsd(l.paceUsdPerMin)}/min</div>
          ${reason ? `<div class="lease-reason">${esc(reason)}${ev && ev.waitUntilIso ? ` (refill ${whenLabel(Date.parse(ev.waitUntilIso))})` : ""}</div>` : ""}
        </div>
        <div class="lease-side">
          <div class="lease-money">${fmtUsd(l.spentUsd)}<span> / ${fmtUsd(l.capUsd)}</span></div>
          <div class="meter thin"><div class="meter-fill ${fillCls}" style="width:${pct.toFixed(1)}%"></div></div>
          <div class="lease-actions">${buttons}</div>
        </div>
      </div>`;
    })
    .join("");
}

// ------------------------------------------------------------------ render: inspector

function renderInspector() {
  $$("#tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === ui.tab));
  $$(".tabpane").forEach((p) => {
    p.hidden = p.dataset.pane !== ui.tab;
  });
  $("#tabSignalCount").textContent = S.signalStats.openWarnings ? String(S.signalStats.openWarnings) : "";
  renderSignalsPane();
  renderTimelinePane();
  renderPriorsPane();
  renderActivityPane();
  renderEvidencePane();
  renderStatePane();
}

function renderSignalsPane() {
  const pane = $("#paneSignals");
  const sigs = S.signals;
  if (!sigs.length) {
    pane.innerHTML = `<div class="empty"><strong>No signals yet.</strong> Clean spend that agrees with Priors stays quiet. Mismatches, unattributed usage, rate changes, stale meters and lease caps land here with the evidence behind them.</div>`;
    return;
  }
  pane.innerHTML = sigs
    .slice(0, 40)
    .map((s) => {
      const open = s.resolvedAt === undefined;
      const target = s.tool && s.plan ? `data-tool="${esc(s.tool)}" data-plan="${esc(s.plan)}" data-window="${esc(s.window || "")}"` : "";
      return `<div class="signal ${esc(s.severity)} ${open ? "" : "resolved"}">
        <div class="sig-top"><span class="sig-dot"></span><strong>${esc(s.title)}</strong><time>${dayMon(s.at)} ${timeHM(s.at)}</time></div>
        <p>${esc(s.detail)}</p>
        <div class="sig-meta"><span>${esc(s.kind)}</span>${s.plan ? `<span>· ${esc(s.plan)}${s.window ? ` / ${esc(s.window)}` : ""}</span>` : ""}${s.acknowledgedAt !== undefined && open ? "<span>· acknowledged</span>" : ""}${!open ? "<span>· resolved</span>" : ""}</div>
        <div class="sig-actions">
          ${open ? `<button class="btn ghost small" data-action="ack-signal" data-id="${esc(s.id)}">Acknowledge</button><button class="btn ghost small" data-action="resolve-signal" data-id="${esc(s.id)}">Resolve</button>` : ""}
          ${s.tool && s.plan ? `<button class="btn ghost small" data-action="investigate-signal" ${target} data-id="${esc(s.id)}">Investigate</button>` : ""}
        </div>
      </div>`;
    })
    .join("");
}

function renderTimelinePane() {
  const pane = $("#paneTimeline");
  const header = `<div class="pane-section"><h4>Next wakeups</h4><p>Deadlines from <code>nextWakeups()</code>, relative to the simulated clock. The scheduler loop acts on lease expiry and stale meters; the rest is here so a host knows when to wake instead of polling blindly.</p></div>`;
  if (!S.wakeups.length) {
    pane.innerHTML = `${header}<div class="empty">Nothing scheduled in the future. Advance the clock or admit a lease to create deadlines.</div>`;
    return;
  }
  pane.innerHTML =
    header +
    S.wakeups
      .map(
        (w) => `<div class="wake">
          <div class="wake-time">${timeHM(w.at)}<small>in ${esc(w.inLabel)}</small></div>
          <div class="wake-body"><div class="wake-label">${esc(w.label)}</div><span class="wake-kind">${esc(w.kind)}</span></div>
        </div>`,
      )
      .join("");
}

function renderPriorsPane() {
  const pane = $("#panePriors");
  const p = S.priors;
  const poll = p.poll;
  const cur = p.current;
  const remaining = poll.enabled && poll.nextPollAt ? Math.max(0, poll.nextPollAt - Date.now()) : null;
  const status =
    poll.lastOk === true
      ? `<span class="pill-ok">${esc(poll.lastStatus)}</span>`
      : poll.lastOk === false
        ? `<span class="pill-fail">failed</span>`
        : `<span class="pill-warn">pending</span>`;
  const promosHtml = S.promos.length
    ? S.promos
        .map((pr) => {
          const state = pr.active ? "active" : pr.endsAt <= S.clock.now ? "ended" : "scheduled";
          const cls = pr.active ? "mint" : pr.endsAt <= S.clock.now ? "" : "violet";
          return `<div class="promo-row"><span class="promo-name">${esc(pr.company)} ×${pr.times}</span><span class="tag ${cls}">${state}</span><span class="promo-when">${whenLabel(pr.startsAt).replace(" UTC", "")} → ${whenLabel(pr.endsAt).replace(" UTC", "")}</span></div>`;
        })
        .join("")
    : `<p class="muted small">No promotions in the registry.</p>`;
  const pollsHtml = p.polls.length
    ? `<table class="mini"><thead><tr><th>Wall time</th><th>Result</th><th>Snapshot</th><th>ms</th></tr></thead><tbody>${p.polls
        .map(
          (r) =>
            `<tr><td class="mono">${timeHM(r.at)}:${pad2(new Date(r.at).getUTCSeconds())}</td><td class="${r.ok ? "pill-ok" : "pill-fail"}" title="${esc(r.error || "")}">${esc(r.status)}</td><td class="mono">${esc(r.date || "—")}</td><td class="mono">${r.durationMs}</td></tr>`,
        )
        .join("")}</tbody></table>`
    : `<p class="muted small">No polls recorded yet.</p>`;
  pane.innerHTML = `
    <div class="pane-section">
      <div class="btn-row" style="justify-content:space-between;align-items:center;margin-bottom:6px">
        <h4 style="margin:0">Poller</h4>
        <button class="btn ghost small" data-action="poll-priors">Poll now</button>
      </div>
      <dl class="kv">
        <dt>Mode</dt><dd>${p.mode === "priors" ? "Priors primary" : "local backup"}</dd>
        <dt>Automatic polling</dt><dd>${poll.enabled ? `every ${fmtDur(poll.intervalMs)}` : "off"}</dd>
        <dt>Next attempt</dt><dd>${remaining !== null ? `in ${fmtDur(remaining)}` : "—"}</dd>
        <dt>Last result</dt><dd>${status}${poll.lastDurationMs !== null && poll.lastDurationMs !== undefined ? ` · ${poll.lastDurationMs} ms` : ""}</dd>
        <dt>Last success</dt><dd>${poll.lastPollAt ? `${fmtDur(Date.now() - poll.lastPollAt)} ago` : "none yet"}</dd>
        <dt>Streak · totals</dt><dd>${poll.consecutiveFailures} failing · ${poll.okPolls}/${poll.totalPolls} ok</dd>
        <dt>Last error</dt><dd>${poll.lastError ? esc(poll.lastError) : "—"}</dd>
      </dl>
    </div>
    <div class="pane-section">
      <h4>Current source</h4>
      ${
        cur
          ? `<p>Priors snapshot <b>${esc(cur.date)}</b>, version <code>${esc(cur.versionShort)}</code> — ${cur.companies} companies and ${cur.promotions} promotions. Plan value and dated promos come from here; live meters, spend and leases never do.</p>`
          : `<p>Priors is off. The local estimator and seeded published rates price every limit; polls keep the latest snapshot warm but do not switch modes.</p>`
      }
      ${p.lastPriors ? `<p>Latest cached Priors snapshot: <b>${esc(p.lastPriors.date)}</b> (v ${esc(p.lastPriors.versionShort)}).</p>` : ""}
      <p class="muted tiny">Poll timestamps are wall-clock UTC — the polls are real; only the simulated clock is frozen.</p>
    </div>
    <div class="pane-section"><h4>Promo registry (${S.promos.length})</h4>${promosHtml}</div>
    <div class="pane-section"><h4>Poll history</h4>${pollsHtml}</div>`;
}

function renderActivityPane() {
  const pane = $("#paneActivity");
  if (!S.activity.length) {
    pane.innerHTML = `<div class="empty"><strong>Nothing yet.</strong> Every mutation the host commits is appended here with the simulated time it happened.</div>`;
    return;
  }
  pane.innerHTML =
    `<div class="pane-section"><h4>Activity log</h4><p>Newest first. Each entry is committed in the same SQLite transaction as the state change it describes.</p></div>` +
    S.activity
      .slice(0, 60)
      .map(
        (e) => `<div class="act"><div class="act-top"><time>${dayMon(e.at)} ${timeHM(e.at)}</time><span>${esc(e.summary)}</span></div><div class="act-type">${esc(e.type)}</div></div>`,
      )
      .join("");
}

function renderEvidencePane() {
  const has = Boolean(ui.evidence);
  $("#invTitle").textContent = has ? ui.evidence.title : "No packet yet";
  if (has) {
    const [tool, plan, window] = ui.evidenceKey.split("|");
    const anomalies = ui.evidence.packet.openAnomalies?.length ?? 0;
    $("#invTarget").textContent = `${plan}${window ? ` · ${window}` : ""} — generated ${whenLabel(ui.evidence.generatedAt)}; ${ui.evidence.packet.observations.length} observation(s), ${ui.evidence.packet.liveChunks.length} live stretch(es), ${anomalies} open anomal${anomalies === 1 ? "y" : "ies"}. Run ids are pseudonymised.`;
  } else {
    $("#invTarget").textContent = "Use “Investigate” on a signal or plan card to build an evidence packet and a prompt for a T3 Code agent.";
  }
  $("#invPrompt").textContent = has ? ui.evidence.prompt : "—";
  const vr = $("#verdictResult");
  if (ui.verdictResult) {
    vr.hidden = false;
    vr.className = `result small ${ui.verdictResult.tone || ""}`;
    vr.innerHTML = ui.verdictResult.html;
  } else {
    vr.hidden = true;
    vr.innerHTML = "";
  }
}

function renderStatePane() {
  const kv = $("#stateKv");
  kv.innerHTML = [
    ["revision", S.revision],
    ["seq", S.seq],
    ["clock", whenLabel(S.clock.now)],
    ["cap", fmtUsd(S.capUsd)],
    ["samples", S.stateInfo.samples],
    ["spend events", S.stateInfo.spendEvents],
    ["trackers", S.stateInfo.trackers],
    ["local epochs", S.stateInfo.epochs],
    ["leases", S.stateInfo.leases],
    ["signals", S.stateInfo.signals],
    ["priors", S.stateInfo.priors ? "embedded" : "off"],
  ]
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`)
    .join("");
  const sr = $("#stateResult");
  if (ui.stateResult) {
    sr.hidden = false;
    sr.className = `result small ${ui.stateResult.tone || ""}`;
    sr.innerHTML = ui.stateResult.html;
  } else {
    sr.hidden = true;
    sr.innerHTML = "";
  }
}

function render() {
  if (!S) return;
  renderTopbar();
  renderRail();
  renderStage();
  renderMixer();
  renderPlans();
  renderLeases();
  renderInspector();
  syncFreePlayOptions();
}

// ------------------------------------------------------------------ free play option lists

function setOptions(select, html) {
  if (!select) return;
  if (select.dataset.sig === html) return;
  const prev = select.value;
  select.innerHTML = html;
  select.dataset.sig = html;
  if (prev && Array.from(select.options).some((o) => o.value === prev)) select.value = prev;
}

function syncFreePlayOptions() {
  const opts = {
    apps: S.apps.map((a) => `<option value="${esc(a.id)}">${esc(a.name)} · ${fmtUsd(a.paceUsdPerMin)}/min</option>`).join(""),
    plans: S.plans.map((p) => `<option value="${esc(p.tool)}|${esc(p.plan)}">${esc(p.plan)} · ${esc(p.company)}</option>`).join(""),
    windows: S.plans
      .flatMap((p) => p.windows)
      .map((w) => `<option value="${esc(`${w.tool}|${w.plan}|${w.window}`)}">${esc(w.plan)} · ${esc(w.kindLabel)}</option>`)
      .join(""),
  };
  const activeLeases = S.leases.filter((l) => l.status === "active");
  opts.activeLeases = activeLeases.length
    ? activeLeases.map((l) => `<option value="${esc(l.id)}">${esc(l.id)} · ${esc(l.runId)} · ${esc(l.plan)}</option>`).join("")
    : `<option value="">no active leases</option>`;
  opts.activeLeasesWithAuto = `<option value="">auto — run's active lease on this plan</option>` + activeLeases.map((l) => `<option value="${esc(l.id)}">${esc(l.id)} · ${esc(l.runId)} · ${esc(l.plan)}</option>`).join("");
  for (const sel of $$("select[data-options]")) {
    const html = opts[sel.dataset.options];
    if (html !== undefined) setOptions(sel, html);
  }
}

// ------------------------------------------------------------------ evidence + verdicts

function openEvidence(result, key, signalId = null) {
  ui.evidence = result;
  ui.evidenceKey = key;
  ui.evidenceSignalId = signalId;
  ui.verdictResult = null;
  ui.preset = "outside";
  ui.verdictDirty = false;
  ui.tab = "investigate";
  const ta = $("#verdictText");
  ta.value = PRESETS.outside;
  ta.dataset.evidenceKey = key;
  $("#verdictConfirm").checked = false;
  renderInspector();
}

async function investigateAndOpen(tool, plan, window, signalId = null) {
  const res = await api("/api/investigate", { tool, plan, window: window || null });
  openEvidence(res, `${tool}|${plan}|${window || ""}`, signalId);
  toast("Evidence packet and T3 prompt are ready in the Investigate tab.", "good");
}

async function applyVerdictFromBox() {
  if (!ui.evidenceKey) {
    toast("Open an evidence packet first — use Investigate on a plan or signal.", "warn");
    return;
  }
  const [tool, plan, window] = ui.evidenceKey.split("|");
  const text = $("#verdictText").value;
  const confirm = $("#verdictConfirm").checked;
  try {
    const res = await api("/api/verdict", { tool, plan, window: window || null, text, confirm });
    const promoPart = res.promosAdded?.length
      ? ` Added promo: ${res.promosAdded.map((p) => `${p.company} ×${p.times}, ${whenLabel(Date.parse(p.from))} → ${whenLabel(Date.parse(p.to))}`).join("; ")}.`
      : "";
    const ratePart = res.rateApplied ? ` Normal rate set to ${fmtRate(res.rateApplied)}/pt.` : "";
    ui.verdictResult = { tone: "", html: `<b>Verdict applied (${esc(res.verdict)}).</b> ${esc(res.notes.join(" "))}${esc(promoPart)}${esc(ratePart)}` };
    $("#verdictConfirm").checked = false;
    ui.verdictDirty = true;
    await refresh();
  } catch (err) {
    ui.verdictResult = { tone: "bad", html: `<b>Not applied.</b> ${esc(err.message)}` };
  }
  renderEvidencePane();
}

// ------------------------------------------------------------------ beats

function admitLine(label, r) {
  const cls = VERDICT_CLASS[r.verdict] || "muted";
  const bits = [];
  if (r.leaseId) bits.push(`<code>${esc(r.leaseId)}</code>`);
  if (r.verdict === "wait" && r.waitUntil) bits.push(`refill at ${whenLabel(r.waitUntil)}`);
  const reason = r.reasons && r.reasons[0] ? `<br><span class="muted small">${esc(r.reasons[0])}</span>` : "";
  return `<li><span class="vbadge ${cls}">${esc(r.verdict)}</span> <b>${esc(label)}</b>${bits.length ? ` · ${bits.join(" · ")}` : ""}${reason}</li>`;
}

const BEATS = [
  {
    title: "Morning rates",
    sub: "Priors is primary",
    kicker: "RATES",
    action: "Poll Priors now",
    lead: "It is Thursday 31 December 2026, 12:00 UTC inside the deck. The host starts with a Priors snapshot: plan value comes from fee × value-per-dollar × window share, with Anthropic's 2× holiday offer live until 4 Jan 00:00 UTC. Poll Priors now to see the real fetch path: success applies or confirms the snapshot; failure keeps the last good one.",
    async run() {
      let poll;
      try {
        poll = await api("/api/priors/refresh", {});
      } catch (err) {
        return { failed: true, tone: "bad", html: `<p>Poll request failed: ${esc(err.message)}</p>` };
      }
      await refresh();
      const p = S.priors.poll;
      const nextTxt = p.enabled && p.nextPollAt ? `in ${fmtDur(Math.max(0, p.nextPollAt - Date.now()))}` : "not scheduled";
      if (!poll.ok) {
        return {
          tone: "warn",
          html: `<p><b>Live poll failed:</b> ${esc(poll.error)}. The previous snapshot <b>${esc(S.priors.current.date)} · v ${esc(S.priors.current.versionShort)}</b> stays in force — a failed poll never wipes the registry.</p><p>The next automatic attempt is ${esc(nextTxt)}; every attempt is recorded in the Priors tab.</p>`,
        };
      }
      const what = poll.status === "updated" ? "applied and rates repriced" : poll.status === "stored" ? "cached — local mode is on, so it was not applied" : "no change — the snapshot already matches";
      const wk = winOf(S, "Claude Pro", "seven_day");
      const fh = winOf(S, "Claude Pro", "five_hour");
      const promo = S.activePromos.map((x) => `${x.company} ×${x.times}`).join(", ");
      return {
        html: `<p><b>Priors poll OK</b> in ${poll.durationMs} ms: snapshot <b>${esc(poll.date)}</b> (v ${esc(shortVersion(poll.version))}), ${poll.promotions} promotion(s) — ${esc(what)}.</p><p>The host polls automatically every <b>${esc(fmtDur(p.intervalMs))}</b>; next attempt ${esc(nextTxt)}. Claude Pro now prices at <b>${fmtRate(fh.rate.effectiveRate)}</b> per 5-hour point and <b>${fmtRate(wk.rate.effectiveRate)}</b> per weekly point${promo ? ` under the live ${esc(promo)} promo` : ""}.</p><p class="muted small">A 5-hour slider value above 100% rolls over: a cap of ${fmtUsd(fh.rate.effectiveRate * 159)} would read <b>${esc(mixedLabel(159))}</b>.</p>`,
      };
    },
  },
  {
    title: "The linked cap",
    sub: "One dollar figure",
    kicker: "CAP",
    action: "Set a $12 cap",
    altLabel: () => "Reset cap to $8",
    lead: "The cap is stored once, in API-list-price dollars. Every slider below is that same money expressed in another limit's percent — <code>percent = cap ÷ effectiveRate</code> — so dragging any one moves all of them. A 5-hour value above 100% is shown as a mixed number (<code>1× + 59%</code>). Try dragging; then set a $12 cap and watch the numbers move.",
    async run() {
      await api("/api/cap", { capUsd: 12 });
      ui.capDraft = null;
      await refresh();
      const rows = [
        ["Claude Pro 5-hour", winOf(S, "Claude Pro", "five_hour")],
        ["Claude Pro weekly", winOf(S, "Claude Pro", "seven_day")],
        ["OpenCode Go rolling", winOf(S, "OpenCode Go", "go_rolling")],
        ["OpenCode Go weekly", winOf(S, "OpenCode Go", "go_weekly")],
        ["OpenCode Go monthly", winOf(S, "OpenCode Go", "go_monthly")],
        ["Google AI Pro weekly", winOf(S, "Google AI Pro", "gemini-weekly")],
      ];
      return {
        html: `<p><b>$12 is now the one canonical cap</b>, persisted on the host. The same money reads differently on every limit:</p><ul>${rows
          .map(([label, w]) => (w ? `<li>${esc(label)} → <b>${esc(w.capView.mixedLabel)}</b></li>` : ""))
          .join("")}</ul><p>Drag a slider: the cap moves once and every other slider and readout follows. The plan cards also show each plan's ceiling — the most it could safely be given right now.</p><p class="muted small">Rate notes: Claude's 5-hour share is a configurable 14% of weekly — an explicit assumption, shown in the rail. The 5-hour ceiling badge (e.g. <b>${esc(planOf(S, "Claude Pro").ceiling.sessionLabel || "—")}</b>) is the tightest limit expressed on the rolling slider.</p>`,
      };
    },
    async alt() {
      await api("/api/cap", { capUsd: 8 });
      ui.capDraft = null;
      await refresh();
      return { html: `<p>Cap restored to <b>$8</b>.</p>` };
    },
  },
  {
    title: "A run asks for money",
    sub: "Start · wait · deny",
    kicker: "ADMISSION",
    action: "Send three requests",
    lead: "Admission checks every limit before promising anything: <code>used + other leases' reservations + this cap at the conservative rate + safety margin ≤ 100%</code>. A non-rolling weekly or monthly limit must fit in full. A rolling 5-hour limit only needs room right now. Watch three requests arrive at once, plus an idempotent retry.",
    async run() {
      const a = await api("/api/leases/admit", { runId: "run-solve-1", app: "token-solve", tool: "claude", plan: "Claude Pro", capUsd: 22 });
      const b = await api("/api/leases/admit", { runId: "run-build-1", app: "token-build", tool: "claude", plan: "Claude Pro", capUsd: 20 });
      const c = await api("/api/leases/admit", { runId: "run-share-big", app: "token-share", tool: "claude", plan: "Claude Pro", capUsd: 500 });
      const d = await api("/api/leases/admit", { runId: "run-solve-1", app: "token-solve", tool: "claude", plan: "Claude Pro", capUsd: 22 });
      await refresh();
      const retryLine =
        d.leaseId && a.leaseId && d.leaseId === a.leaseId
          ? `<li><span class="vbadge mint">same lease</span> <b>Token Solve retries with a fresh id · $22</b> · <code>${esc(d.leaseId)}</code> — idempotent, no double reservation</li>`
          : admitLine("Token Solve retry · $22", d);
      return {
        html: `<ul>${admitLine("Token Solve · run-solve-1 · $22", a)}${admitLine("Token Build · run-build-1 · $20", b)}${admitLine("Token Share · run-share-big · $500", c)}${retryLine}</ul><p><b>Start</b> reserves the cap. <b>Wait</b> means the weekly limits fit but the rolling 5-hour limit is already spoken for — the answer carries the refill time (${b.waitUntil ? whenLabel(b.waitUntil) : "its reset"}). <b>Deny</b> comes with the largest cap that would have fit: <b>${c.maxCapUsd ? fmtUsd(c.maxCapUsd) : "—"}</b>${c.bindingWindow ? ` (binding: ${esc(c.bindingWindow)})` : ""}.</p><p class="muted small">Admission uses the low end of the Priors rate band as its reservation rate, so rounding, promo edges and meter lag do not push a plan over its line. The next beat spends the $22.</p>`,
      };
    },
  },
  {
    title: "The day spends",
    sub: "Leases, meters, reconciliation",
    kicker: "RUN DAY",
    action: "Run 25 minutes",
    lead: "While a run holds a <code>continue</code> verdict, it spends at its app's pace — Token Solve is simulated at <code>$1.00/min</code>. Each minute the slice is charged to its lease first, then recorded as spend, then the simulation ticks the meters. The engine reconciles the two: meter movement ÷ normalised spend becomes a measured rate. Watch the $22 cap arrive and a clean 5-point stretch close.",
    async run() {
      const before = S;
      const adv = await api("/api/sim/advance", { minutes: 25 });
      await refresh();
      const total = round2(adv.spendLog.reduce((s, x) => s + x.usd, 0));
      if (!adv.spendLog.length) {
        return { failed: true, tone: "warn", html: `<p>The clock moved to <b>${whenLabel(S.clock.now)}</b>, but no runnable lease was active, so nothing was spent. Run <b>Beat 3</b> first, or admit a lease in free play.</p>` };
      }
      const ids = [...new Set(adv.spendLog.map((e) => e.leaseId))];
      const leaseLines = ids
        .map((id) => {
          const l = S.leases.find((x) => x.id === id);
          if (!l) return "";
          const ev = l.evaluation;
          return `<li><code>${esc(l.id)}</code> ${esc(l.app)} · ${esc(l.runId)} spent <b>${fmtUsd(l.spentUsd)}</b> of ${fmtUsd(l.capUsd)} → <span class="vbadge ${VERDICT_CLASS[ev.verdict] || "muted"}">${esc(ev.verdict)}</span> ${esc(ev.reasons[0] || "")}</li>`;
        })
        .join("");
      const cBefore = planOf(before, "Claude Pro");
      const cAfter = planOf(S, "Claude Pro");
      const meterLines = cAfter.windows
        .map((w) => {
          const b = cBefore.windows.find((x) => x.window === w.window);
          const epoch = w.localEpoch ? ` · local epoch now ${fmtRate(w.localEpoch.normalRate)}/pt from ${w.localEpoch.observations} observation(s)` : "";
          const chunk = w.chunk && w.chunk.points > 0 ? ` · open stretch ${fmtPoints(w.chunk.points)} pts (implies ${fmtRate(w.chunk.rate)}/pt)` : "";
          return `<li>${esc(w.kindLabel)} meter: <b>${b.meter.usedPercent.toFixed(1)}% → ${w.meter.usedPercent.toFixed(1)}%</b>${epoch}${chunk}</li>`;
        })
        .join("");
      const newKinds = [...new Set(S.signals.filter((s) => s.at >= before.clock.now && s.at <= S.clock.now).map((s) => s.kind))];
      return {
        html: `<p><b>${fmtUsd(total)} of simulated spend</b> landed across 25 simulated minutes (${adv.spendLog.length} spend events, one per simulated minute), then the meters ticked and every window reconciled its pending spend.</p><ul>${leaseLines}${meterLines}</ul><p>New signals: ${newKinds.length ? newKinds.map((k) => `<code>${esc(k)}</code>`).join(" ") : "none"}. Clean 5-point stretches closed into observations that agree with Priors; the open stretch at the end is shown on each card and is not yet a full observation.</p><p class="muted small">Notice the 5-hour meter at ${winOf(S, "Claude Pro", "five_hour").meter.usedPercent.toFixed(1)}% is still under the 95% safety line: admission reserved the full $22 cap in advance, so the run reaches its dollar cap before the plan does.</p>`,
      };
    },
  },
  {
    title: "Midnight at the promo cliff",
    sub: "A 2× offer ends",
    kicker: "PROMO EDGE",
    action: "Jump to the cliff",
    lead: "A dollar cap is safe only while the rate behind it holds. Priors' dated promotions expire on their own at a known instant: here the Anthropic 2× holiday offer ends at 4 January 2027, 00:00 UTC. We jump to 23:55, admit a large Token Solve run at the promotional rate, then step ten minutes across midnight.",
    async run() {
      const cliffStart = Date.parse("2027-01-03T23:55:00.000Z");
      if (S.clock.now > cliffStart + 2 * HOUR) {
        return { failed: true, tone: "warn", html: `<p>The clock is already at <b>${whenLabel(S.clock.now)}</b>, past this beat's window. Use <b>Reset deck</b> to replay the day in order, or carry on in free play.</p>` };
      }
      if (S.clock.now < cliffStart) {
        await api("/api/sim/advance", { ms: cliffStart - S.clock.now });
        await refresh();
      }
      const before = S;
      const adm = await api("/api/leases/admit", { runId: "run-solve-2", app: "token-solve", tool: "claude", plan: "Claude Pro", capUsd: 250 });
      if (!adm.admitted) {
        await refresh();
        return { failed: true, tone: "warn", html: `<p>Could not open the cliff run: <b>${esc(adm.verdict)}</b> — ${esc(adm.reasons[0] || "")}</p>` };
      }
      const evBefore = await api(`/api/leases/${adm.leaseId}/evaluate`, {});
      const adv = await api("/api/sim/advance", { minutes: 10 });
      const evAfter = await api(`/api/leases/${adm.leaseId}/evaluate`, {});
      await refresh();
      const after = S;
      const bClaude = planOf(before, "Claude Pro");
      const aClaude = planOf(after, "Claude Pro");
      const rateLines = aClaude.windows
        .map((w) => {
          const b = bClaude.windows.find((x) => x.window === w.window);
          return `<li>${esc(w.kindLabel)}: <b>${fmtRate(b.rate.effectiveRate)} → ${fmtRate(w.rate.effectiveRate)}</b> per point (promo ×${b.rate.promoMultiplier} → ×${w.rate.promoMultiplier}) · your ${fmtUsd(S.capUsd)} cap now reads <b>${pctLabel(b.capView.percent)} → ${pctLabel(w.capView.percent)}</b> of the limit</li>`;
        })
        .join("");
      const spent = round2(adv.spendLog.reduce((s, x) => s + x.usd, 0));
      return {
        tone: "warn",
        html: `<p>At <b>${whenLabel(cliffStart)}</b> a big Token Solve run (<code>${esc(adm.leaseId)}</code>, <b>$250</b> cap) was admitted at the 2× rate, evaluated <span class="vbadge mint">${esc(evBefore.verdict)}</span>. Then ten simulated minutes crossed midnight UTC and the offer expired:</p><ul>${rateLines}<li>The run spent <b>${fmtUsd(spent)}</b> before the cliff; the first evaluation after it returned <span class="vbadge rose">${esc(evAfter.verdict)}</span> — ${esc(evAfter.reasons[0] || "")}</li></ul><p>No meter had to jump: <code>evaluateLease</code> re-projects the <i>remaining</i> cap at today's conservative rate, so a run that fit under a promo stops before the safety line is breached when the promo lapses. The same ${fmtUsd(S.capUsd)} also buys far more limit now.</p><p class="muted small">The run was not released automatically — a stopped lease still holds its reservation until the app switches or releases it. Next beat releases it first.</p>`,
      };
    },
  },
  {
    title: "The meter disagrees",
    sub: "Sensor, evidence, verdict",
    kicker: "INVESTIGATION",
    action: "Run 12 minutes with outside usage",
    lead: "Priors is primary, but the meter is still a smoke detector. Here the apps report $12 of Claude Pro spend while a stray device burns another $12 on the same account. Clean local stretches will disagree with Priors by 50% — enough to raise <code>prior-mismatch</code> without ever rewriting the Priors rate. The evidence packet and T3 Code prompt go to the Investigate tab.",
    async run() {
      const cliffLease = S.leases.find((l) => l.runId === "run-solve-2" && l.status === "active");
      if (cliffLease) await api(`/api/leases/${cliffLease.id}/release`, {});
      for (const l of S.leases.filter((l) => l.runId === "run-solve-3" && l.status === "active")) await api(`/api/leases/${l.id}/release`, {});
      await refresh();
      const adm = await api("/api/leases/admit", { runId: "run-solve-3", app: "token-solve", tool: "claude", plan: "Claude Pro", capUsd: 20 });
      if (!adm.admitted) {
        await refresh();
        return { failed: true, tone: "warn", html: `<p>Could not open the test run: <b>${esc(adm.verdict)}</b> — ${esc(adm.reasons[0] || "")}</p><p class="muted small">This beat follows Beat 5. If the deck is in a different state, reset and replay the day.</p>` };
      }
      const before = S;
      const mismatchesBefore = before.signals.filter((s) => s.kind === "prior-mismatch").length;
      const adv = await api("/api/sim/advance", { minutes: 12, hidden: [{ tool: "claude", plan: "Claude Pro", window: "seven_day", nominalUsd: 12 }] });
      await refresh();
      const mismatchSigs = S.signals.filter((s) => s.kind === "prior-mismatch");
      const fresh = mismatchSigs.slice(0, Math.max(0, mismatchSigs.length - mismatchesBefore));
      const inv = await api("/api/investigate", { tool: "claude", plan: "Claude Pro", window: "seven_day" });
      openEvidence(inv, "claude|Claude Pro|seven_day", mismatchSigs[0]?.id || null);
      const ev = mismatchSigs[0]?.evidence || {};
      const wk = winOf(S, "Claude Pro", "seven_day");
      const newKinds = [...new Set(S.signals.filter((s) => s.at >= before.clock.now && s.at <= S.clock.now).map((s) => s.kind))];
      const rel = Number(ev.relativeDifference ?? 0);
      const rateBits = ev.expectedNormalRate
        ? `A clean weekly stretch (${Number(ev.points).toFixed(1)} points, ${fmtUsd(ev.nominalUsd)} tracked spend) measured <b>${fmtRate(ev.observedNormalRate)}/pt</b> against Priors' expected <b>${fmtRate(ev.expectedNormalRate)}/pt</b> — about ${Math.abs(rel * 100).toFixed(0)}% ${rel < 0 ? "below" : "above"} Priors' expectation.`
        : `The weekly stretch disagreed with Priors.`;
      return {
        tone: "warn",
        html: `<p><b>${fresh.length} prior-mismatch signal${fresh.length === 1 ? "" : "s"} raised.</b> Token Solve ran 12 minutes and spent <b>${fmtUsd(adv.spendLog.reduce((s, x) => s + x.usd, 0))}</b>, but the provider meter also counted <b>$12</b> of usage nobody reported. ${rateBits}</p><p>Priors stayed primary and was <b>not</b> rewritten. New signals: ${newKinds.map((k) => `<code>${esc(k)}</code>`).join(" ")}${wk.localEpoch ? `. The local estimator opened a new measured epoch at <b>${fmtRate(wk.localEpoch.normalRate)}/pt</b> — its only witness is the meter` : ""}.</p><p>The <b>Investigate</b> tab now holds the evidence packet (run ids pseudonymised) and the ready-to-paste T3 Code prompt. Pick a preset verdict, tick <i>confirm</i>, and apply it — or acknowledge and resolve the signal if no change is warranted.</p>`,
      };
    },
  },
  {
    title: "Switch and survive",
    sub: "Switch · renew · release · expire",
    kicker: "OPERATIONS",
    action: "Run the handoff",
    lead: "Runs do not live forever and plans do not stay roomy. This beat jumps to 05:20 UTC where Claude Pro has a fresh 5-hour window, then exercises the whole lease lifecycle: admit, atomic switch to a backup plan, a refused switch that must leave the old lease untouched, renew, time passing, release and expiry.",
    async run() {
      const t7 = Date.parse("2027-01-04T05:20:00.000Z");
      if (S.clock.now > t7 + 6 * HOUR) {
        return { failed: true, tone: "warn", html: `<p>The clock is already at <b>${whenLabel(S.clock.now)}</b>, past this beat's setup window. Reset the deck to replay the day in order.</p>` };
      }
      if (S.clock.now < t7) {
        await api("/api/sim/advance", { ms: t7 - S.clock.now });
        await refresh();
      }
      for (const l of S.leases.filter((l) => l.status === "active" && ["run-solve-2", "run-solve-3"].includes(l.runId))) await api(`/api/leases/${l.id}/release`, {});
      await refresh();
      const out = [];
      const r1 = await api("/api/leases/admit", { runId: "run-build-2", app: "token-build", tool: "claude", plan: "Claude Pro", capUsd: 30 });
      out.push(admitLine("Admit Token Build on Claude Pro · $30", r1));
      let r2 = null;
      if (r1.admitted) {
        r2 = await api(`/api/leases/${r1.leaseId}/switch`, { runId: "run-build-2", app: "token-build", tool: "opencode", plan: "OpenCode Go", capUsd: 20 });
        out.push(
          `<li><span class="vbadge ${r2.switched ? "mint" : "rose"}">${r2.switched ? "switched" : "not switched"}</span> <b>Switch Token Build → OpenCode Go · $20</b>${r2.switched ? ` · new lease <code>${esc(r2.admission.leaseId)}</code>, old <code>${esc(r2.releasedLeaseId)}</code> released` : ` — ${esc(r2.reasons[0] || "")}`}</li>`,
        );
      }
      const r3 = await api("/api/leases/admit", { runId: "run-share-1", app: "token-share", tool: "google", plan: "Google AI Pro", capUsd: 25 });
      out.push(admitLine("Admit Token Share on Google AI Pro · $25", r3));
      let r5 = null;
      if (r3.admitted) {
        const r4 = await api(`/api/leases/${r3.leaseId}/switch`, { runId: "run-share-1", app: "token-share", tool: "opencode", plan: "OpenCode Go", capUsd: 900 });
        out.push(
          r4.switched
            ? `<li><span class="vbadge mint">switched</span> <b>Try to switch Token Share → OpenCode Go · $900</b> · unexpectedly admitted</li>`
            : `<li><span class="vbadge rose">refused</span> <b>Try to switch Token Share → OpenCode Go · $900</b> — replacement denied, old lease stays active: ${esc(r4.reasons[0] || "")}</li>`,
        );
        r5 = await api(`/api/leases/${r3.leaseId}/renew`, { ttlMs: 45 * 60000 });
        out.push(`<li><span class="vbadge ${r5 ? "mint" : "muted"}">${r5 ? "renewed" : "not renewed"}</span> <b>Renew Token Share</b>${r5 && r5.expiresAt ? ` → expires ${whenLabel(r5.expiresAt)}` : " — already expired or released"}</li>`);
      }
      await api("/api/sim/advance", { minutes: 35 });
      await refresh();
      const tracked = [r2 && r2.admission && r2.admission.leaseId, r3.leaseId].filter(Boolean);
      for (const l of S.leases.filter((x) => tracked.includes(x.id))) {
        out.push(`<li><code>${esc(l.id)}</code> ${esc(l.runId)} on ${esc(l.plan)} · <b>${esc(l.status)}</b> · spent ${fmtUsd(l.spentUsd)} of ${fmtUsd(l.capUsd)} · <span class="vbadge ${VERDICT_CLASS[l.evaluation.verdict] || "muted"}">${esc(l.evaluation.verdict)}</span> ${esc(l.evaluation.reasons[0] || "")}</li>`);
      }
      if (r3.admitted) {
        const rel = await api(`/api/leases/${r3.leaseId}/release`, {});
        out.push(`<li><span class="vbadge muted">${esc(rel.status)}</span> <b>Release Token Share</b> · <code>${esc(r3.leaseId)}</code></li>`);
      }
      await api("/api/sim/advance", { minutes: 15 });
      await refresh();
      const op = planOf(S, "OpenCode Go");
      return {
        tone: "warn",
        html: `<p>The clock jumped to <b>${whenLabel(t7)}</b>: Claude Pro has a fresh 5-hour window, and the 1.5× promo from Beat 6 (if you applied it) is live. Then the handoff ran:</p><ul>${out.join("")}</ul><p><code>switchLease</code> admits the replacement <i>first</i> and releases the old lease only if that succeeds — so the refused $900 switch leaves the Google lease untouched. Meanwhile Token Build's new OpenCode Go lease spent against three limits at once; its rolling window hit the 95% safety line (<b>${fmtPct(winOf(S, "OpenCode Go", "go_rolling").meter.usedPercent)}</b>), stopped spending, waited, and expired. Dry meter: OpenCode Go is now at ${op.windows.map((w) => `${esc(w.kindLabel)} ${w.meter.usedPercent.toFixed(0)}%`).join(" · ")}.</p>`,
      };
    },
  },
  {
    title: "Lights out (local backup)",
    sub: "Priors off, estimator on",
    kicker: "FALLBACK",
    action: "Turn Priors off",
    hideRun: (snap) => snap.priors.mode === "local",
    altLabel: (snap) => (snap.priors.mode === "local" ? "Turn Priors back on" : null),
    lead: "What if Priors is unreachable or a plan is not covered? The local backup estimator prices limits from clean measured stretches, with seeded chart/published priors where measurement is thin. Turning Priors off shows what the meter alone believes — including the stretch where it disagreed with Priors.",
    async run() {
      if (S.priors.mode !== "local") {
        await api("/api/priors/mode", { mode: "local" });
        await refresh();
      }
      const rows = S.plans
        .flatMap((p) => p.windows)
        .map(
          (w) =>
            `<tr><td>${esc(w.plan)}</td><td>${esc(w.kindLabel)}</td><td class="mono">${fmtRate(w.rate.effectiveRate)}</td><td>${esc(w.rate.source || "—")} · ${esc(w.rate.confidence)}</td><td>${w.localEpoch ? `${w.localEpoch.observations} obs${w.localEpoch.pending ? `, ${w.localEpoch.pending} pending` : ""}` : "seeded prior"}</td></tr>`,
        )
        .join("");
      const wk = winOf(S, "Claude Pro", "seven_day");
      const fh = winOf(S, "Claude Pro", "five_hour");
      return {
        tone: "warn",
        html: `<p><b>Priors is off.</b> The local backup estimator now prices every limit from clean measured stretches, with seeded published/chart priors where measurement is thin. Automatic polls keep running but only cache the latest snapshot.</p><table class="mini"><thead><tr><th>Plan</th><th>Limit</th><th>$/pt</th><th>Source</th><th>Evidence</th></tr></thead><tbody>${rows}</tbody></table><p>The local estimator has no idea Priors exists: it trusts the meter. Claude Pro weekly reads <b>${fmtRate(wk.rate.effectiveRate)}/pt</b> here, while the 5-hour limit reads <b>${fmtRate(fh.rate.effectiveRate)}/pt</b>. That weekly number comes from the stretches contaminated by the stray device — a 50% error against Priors' normal rate. It is exactly why Priors stays primary by default and a mismatch goes to a human instead of silently repricing.</p><p class="muted small">Use “Turn Priors back on” to restore Priors as the primary source (its own dated promo registry is restored with the snapshot). The State tab can export or import the whole engine JSON.</p>`,
      };
    },
    async alt() {
      if (S.priors.mode !== "local") return { tone: "warn", html: `<p>Priors is already on.</p>` };
      await api("/api/priors/mode", { mode: "priors" });
      await refresh();
      const cur = S.priors.current;
      return {
        html: `<p><b>Priors is primary again</b> — snapshot <b>${esc(cur.date)}</b> (v ${esc(cur.versionShort)}). Plan value and dated promotions come from the snapshot registry again: Claude Pro weekly is back at <b>${fmtRate(winOf(S, "Claude Pro", "seven_day").rate.effectiveRate)}/pt</b>.</p>`,
      };
    },
  },
];

// ------------------------------------------------------------------ actions

async function runBeat() {
  if (ui.busy || !S || ui.free) return;
  const b = BEATS[ui.beat];
  if (!b || !b.run) return;
  ui.busy = true;
  ui.stageResult = null;
  renderStage();
  try {
    const res = await b.run();
    ui.stageResult = { tone: res?.tone || "", html: res?.html || "" };
    if (!res?.failed) ui.done.add(ui.beat);
  } catch (err) {
    ui.stageResult = { tone: "bad", html: `<p><b>${esc(b.title)} failed:</b> ${esc(err.message)}</p>` };
  }
  ui.busy = false;
  await refresh();
}

async function runAlt() {
  if (ui.busy || !S || ui.free) return;
  const b = BEATS[ui.beat];
  if (!b || !b.alt) return;
  ui.busy = true;
  renderStage();
  try {
    const res = await b.alt();
    ui.stageResult = { tone: res?.tone || "", html: res?.html || "" };
  } catch (err) {
    ui.stageResult = { tone: "bad", html: `<p><b>Failed:</b> ${esc(err.message)}</p>` };
  }
  ui.busy = false;
  await refresh();
}

function resetUiForDeck() {
  ui.beat = 0;
  ui.done = new Set();
  ui.free = false;
  ui.tab = "signals";
  ui.busy = false;
  ui.stageResult = null;
  ui.evidence = null;
  ui.evidenceKey = null;
  ui.evidenceSignalId = null;
  ui.verdictResult = null;
  ui.stateResult = null;
  ui.preset = "outside";
  ui.verdictDirty = false;
  ui.capDraft = null;
  const ta = $("#verdictText");
  ta.value = "";
  ta.dataset.evidenceKey = "";
  $("#verdictConfirm").checked = false;
  $("#stateText").value = "";
}

async function onAction(action, el) {
  switch (action) {
    case "poll-priors": {
      const res = await api("/api/priors/refresh", {});
      await refresh();
      toast(res.ok ? `Priors poll: ${res.status} — snapshot ${res.date}` : `Priors poll failed: ${res.error}`, res.ok ? "good" : "bad");
      break;
    }
    case "reset-deck": {
      await api("/api/reset", {});
      resetUiForDeck();
      await refresh();
      toast("Deck reset to 31 Dec 2026 · 12:00 UTC", "good");
      break;
    }
    case "toggle-free": {
      ui.free = !ui.free;
      ui.stageResult = null;
      render();
      break;
    }
    case "select-beat": {
      ui.free = false;
      ui.beat = Number(el.dataset.beat);
      ui.stageResult = null;
      render();
      break;
    }
    case "prev-beat": {
      if (ui.beat > 0) {
        ui.beat--;
        ui.stageResult = null;
        render();
      }
      break;
    }
    case "next-beat": {
      ui.done.add(ui.beat);
      if (ui.beat < BEATS.length - 1) {
        ui.beat++;
        ui.stageResult = null;
        render();
      } else {
        ui.free = true;
        ui.stageResult = null;
        render();
        toast("Tour complete — free play unlocked.", "good");
      }
      break;
    }
    case "run-beat":
      await runBeat();
      break;
    case "alt-beat":
      await runAlt();
      break;
    case "ack-signal":
    case "resolve-signal": {
      const id = el.dataset.id;
      await api(`/api/signals/${encodeURIComponent(id)}/${action === "ack-signal" ? "ack" : "resolve"}`, {});
      if (ui.evidenceSignalId === id) ui.evidenceSignalId = id;
      await refresh();
      toast(action === "ack-signal" ? "Signal acknowledged." : "Signal resolved.", "good");
      break;
    }
    case "investigate-signal": {
      await investigateAndOpen(el.dataset.tool, el.dataset.plan, el.dataset.window || "", el.dataset.id || null);
      break;
    }
    case "investigate-plan": {
      await investigateAndOpen(el.dataset.tool, el.dataset.plan, "", null);
      break;
    }
    case "verdict-preset": {
      const preset = el.dataset.preset;
      if (!PRESETS[preset]) break;
      ui.preset = preset;
      ui.verdictDirty = true;
      const ta = $("#verdictText");
      ta.value = PRESETS[preset];
      ta.dataset.evidenceKey = ui.evidenceKey || "";
      ui.tab = "investigate";
      renderInspector();
      break;
    }
    case "apply-verdict":
      await applyVerdictFromBox();
      break;
    case "ack-latest":
    case "resolve-latest": {
      const id = ui.evidenceSignalId;
      if (!id) {
        toast("No signal attached — open Investigate from a signal card first.", "warn");
        break;
      }
      if (action === "ack-latest") await api(`/api/signals/${encodeURIComponent(id)}/ack`, {});
      else await api(`/api/signals/${encodeURIComponent(id)}/resolve`, {});
      await refresh();
      toast(action === "ack-latest" ? "Signal acknowledged." : "Signal resolved.", "good");
      break;
    }
    case "copy-prompt": {
      if (!ui.evidence) {
        toast("No prompt to copy yet.", "warn");
        break;
      }
      const ok = await copyText(ui.evidence.prompt);
      toast(ok ? "Prompt copied to the clipboard." : "Copy failed — select the prompt text manually.", ok ? "good" : "bad");
      break;
    }
    case "export-state": {
      const res = await api("/api/state");
      $("#stateText").value = res.json;
      ui.stateResult = { tone: "", html: `Exported revision <b>${res.revision}</b> · ${res.bytes.toLocaleString()} bytes. Edit or copy it; “Import from box” loads a snapshot back into the host.` };
      renderStatePane();
      break;
    }
    case "copy-state": {
      const text = $("#stateText").value;
      if (!text.trim()) {
        toast("The box is empty — export state first.", "warn");
        break;
      }
      const ok = await copyText(text);
      toast(ok ? "State JSON copied." : "Copy failed — select the text manually.", ok ? "good" : "bad");
      break;
    }
    case "import-state": {
      const json = $("#stateText").value;
      try {
        const res = await api("/api/state", { json });
        ui.stateResult = { tone: "", html: `Imported revision <b>${res.revision}</b>. The engine state is live and persisted on the host.` };
        await refresh();
      } catch (err) {
        ui.stateResult = { tone: "bad", html: `<b>Import rejected.</b> ${esc(err.message)}` };
        renderStatePane();
      }
      break;
    }
    case "lease-eval": {
      const res = await api(`/api/leases/${encodeURIComponent(el.dataset.id)}/evaluate`, {});
      await refresh();
      toast(`${res.leaseId} → ${res.verdict}: ${res.reasons[0] || ""}`, res.verdict === "stop" ? "warn" : "good");
      break;
    }
    case "lease-renew": {
      const res = await api(`/api/leases/${encodeURIComponent(el.dataset.id)}/renew`, {});
      await refresh();
      toast(res ? `Renewed ${res.id} → expires ${whenLabel(res.expiresAt)}` : "Lease is not renewable (already expired or released).", res ? "good" : "warn");
      break;
    }
    case "lease-release": {
      const res = await api(`/api/leases/${encodeURIComponent(el.dataset.id)}/release`, {});
      await refresh();
      toast(`Lease ${res.id} → ${res.status}`, "good");
      break;
    }
    default:
      break;
  }
}

async function onSubmit(event) {
  const form = event.target.closest("form[data-form]");
  if (!form) return;
  event.preventDefault();
  const kind = form.dataset.form;
  const data = new FormData(form);
  const val = (name) => String(data.get(name) ?? "").trim();
  try {
    if (kind === "admit") {
      const [tool, plan] = val("plan").split("|");
      const res = await api("/api/leases/admit", { runId: val("runId") || `run-${Date.now() % 10000}`, app: val("app"), tool, plan, capUsd: Number(val("capUsd")) });
      await refresh();
      toast(`Admit → ${res.verdict}${res.leaseId ? ` (${res.leaseId})` : ""}${res.reasons[0] ? `: ${res.reasons[0]}` : ""}`, res.admitted ? "good" : "warn");
    } else if (kind === "advance") {
      const hiddenUsd = Number(val("hidden") || "0");
      const res = await api("/api/sim/advance", { minutes: Number(val("minutes")), ...(hiddenUsd > 0 ? { hidden: [{ tool: "claude", plan: "Claude Pro", window: "seven_day", nominalUsd: hiddenUsd }] } : {}) });
      await refresh();
      const spent = round2(res.spendLog.reduce((s, x) => s + x.usd, 0));
      toast(`Advanced to ${whenLabel(res.to)} · ${fmtUsd(spent)} spent${hiddenUsd > 0 ? ` · ${fmtUsd(hiddenUsd)} outside usage` : ""}`, "good");
    } else if (kind === "switch") {
      const leaseId = val("leaseId");
      const old = S.leases.find((l) => l.id === leaseId);
      if (!old) {
        toast("Pick an active lease to switch.", "warn");
        return;
      }
      const [tool, plan] = val("plan").split("|");
      const res = await api(`/api/leases/${encodeURIComponent(leaseId)}/switch`, { runId: val("runId") || `${old.runId}-alt`, app: old.app, tool, plan, capUsd: Number(val("capUsd")) });
      await refresh();
      toast(res.switched ? `Switched to ${res.admission.leaseId}; released ${res.releasedLeaseId}.` : `Replacement ${res.admission.verdict}: ${res.reasons[0] || "denied"}. Old lease kept.`, res.switched ? "good" : "warn");
    } else if (kind === "spend") {
      const [tool, plan] = val("plan").split("|");
      const body = { runId: val("runId"), app: val("app"), tool, plan, usd: Number(val("usd")) };
      if (val("leaseId")) body.leaseId = val("leaseId");
      const res = await api("/api/spend", body);
      await refresh();
      toast(`Spend recorded: ${fmtUsd(res.event.usd)}${res.event.leaseId ? ` → ${res.event.leaseId}` : " (unleased)"}`, "good");
    } else if (kind === "meter") {
      const key = val("windowKey");
      const w = findWindowByKey(S, key);
      if (!w) {
        toast("Pick a window.", "warn");
        return;
      }
      const resetsInMin = val("resetsInMin");
      const resetsAt = resetsInMin ? S.clock.now + Number(resetsInMin) * MIN : (w.meter ? w.meter.resetsAt : null);
      const res = await api("/api/meter", { tool: w.tool, plan: w.plan, window: w.window, kind: w.kind, usedPercent: Number(val("usedPercent")), resetsAt, source: "manual" });
      await refresh();
      toast(`Meter sample accepted: ${res.kind}${res.deltaPoints ? `, +${res.deltaPoints.toFixed(2)} pts` : ""}.`, "good");
    }
  } catch (err) {
    toast(err.message, "bad");
  }
}

// ------------------------------------------------------------------ wiring

function bindEvents() {
  document.addEventListener("click", (event) => {
    const el = event.target.closest("[data-action]");
    if (!el) return;
    event.preventDefault();
    onAction(el.dataset.action, el).catch((err) => toast(err.message, "bad"));
  });
  document.addEventListener("submit", (event) => {
    onSubmit(event).catch((err) => toast(err.message, "bad"));
  });
  $("#tabs").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-tab]");
    if (!btn) return;
    ui.tab = btn.dataset.tab;
    renderInspector();
  });

  const mixer = $("#mixerRows");
  mixer.addEventListener("pointerdown", () => {
    ui.dragging = true;
  });
  mixer.addEventListener("input", (event) => {
    if (event.target.matches(".mr-range")) onSliderInput(event);
  });
  mixer.addEventListener("change", (event) => {
    if (event.target.matches(".mr-range")) onSliderCommit(event).catch((err) => toast(err.message, "bad"));
  });
  document.addEventListener("pointerup", () => {
    ui.dragging = false;
  });

  const capInput = $("#capInput");
  capInput.addEventListener("input", () => {
    const raw = capInput.value.trim();
    const v = Number(raw);
    if (raw === "" || !Number.isFinite(v) || v < 0) return;
    ui.capDraft = round2(v);
    updateMixerValues(ui.capDraft, { skipCapInput: true });
  });
  capInput.addEventListener("change", () => {
    const raw = capInput.value.trim();
    const v = Number(raw);
    if (raw === "" || !Number.isFinite(v) || v < 0) {
      ui.capDraft = null;
      renderMixer();
      return;
    }
    setCap(round2(v)).catch((err) => toast(err.message, "bad"));
  });

  $("#verdictText").addEventListener("input", () => {
    ui.verdictDirty = true;
  });
  // The verdict and state boxes stay editable across SSE refreshes.
}

async function init() {
  bindEvents();
  connectStream();
  await refresh();
  setInterval(() => {
    if (S) renderTopbar();
  }, 4000);
  setInterval(() => {
    if (S && ui.tab === "priors") renderPriorsPane();
  }, 15000);
}

init();
