// Reference-host tests: durability, rollback, Priors polling, scheduler, the eight-beat day and HTTP/SSE.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BrokerService, APP_PACES, DEFAULT_CAP_USD, DEMO_CLOCK0, DEMO_WINDOWS } from "../host/service.mjs";
import { createDeckServer } from "../host/server.mjs";
import * as mk from "../src/index.ts";
import { addMeterSample, createEngine, detectStaleMeters } from "../src/index.ts";

let dbCounter = 0;
function tmpDb(label) {
  dbCounter += 1;
  return join(tmpdir(), `model-kit-host-${process.pid}-${Date.now()}-${dbCounter}-${label}.sqlite`);
}
function cleanupDb(path) {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      rmSync(path + suffix, { force: true });
    } catch {
      // Best effort cleanup.
    }
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function winOf(snap, plan, window) {
  return snap.plans.find((p) => p.plan === plan).windows.find((w) => w.window === window);
}
function planOf(snap, plan) {
  return snap.plans.find((p) => p.plan === plan);
}
function spent(advance) {
  return advance.spendLog.reduce((sum, s) => sum + s.usd, 0);
}

const PRIORS_V2 = {
  date: "2027-01-02",
  version: "test-version-v2",
  page: "https://example.invalid/priors",
  sources: [],
  companies: [
    {
      id: "anthropic",
      name: "Anthropic",
      plans: [
        { name: "Claude Pro", feeUsd: 20, valuePerDollar: 80, models: [] },
        { name: "Claude Max 5x", feeUsd: 100, valuePerDollar: 80, models: [] },
      ],
    },
    {
      id: "opencode",
      name: "OpenCode",
      plans: [{ name: "OpenCode Go", feeUsd: 10, valuePerDollar: 6, models: [] }],
    },
    {
      id: "google",
      name: "Google",
      plans: [{ name: "Google AI Pro", feeUsd: 19.99, valuePerDollar: 26.1, models: [] }],
    },
  ],
  promotions: [],
};

function fakeFetchSequence(responses) {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    const next = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (next instanceof Error) throw next;
    return { ok: true, status: 200, json: async () => structuredClone(next) };
  };
  return { impl, calls };
}

// ---------------------------------------------------------------------------------------------

test("library: stale-meter signals bump state.revision", () => {
  const state = createEngine({ priors: null, now: DEMO_CLOCK0 });
  addMeterSample(state, { tool: "claude", plan: "Claude Pro", window: "five_hour", kind: "session", at: DEMO_CLOCK0, usedPercent: 10, resetsAt: DEMO_CLOCK0 + 3_600_000 }, DEMO_CLOCK0);
  assert.equal(detectStaleMeters(state, DEMO_CLOCK0 + 60_000).length, 0, "a fresh meter raises nothing");
  const before = state.revision;
  const added = detectStaleMeters(state, DEMO_CLOCK0 + 10 * 60_000);
  assert.equal(added.length, 1);
  assert.equal(added[0].kind, "stale-meter");
  assert.ok(state.revision > before, "adding stale signals bumps revision so caches and hosts can notice");
  const rev = state.revision;
  assert.equal(detectStaleMeters(state, DEMO_CLOCK0 + 11 * 60_000).length, 0, "the same stale sample is not re-sent");
  assert.equal(state.revision, rev, "a no-op scan leaves revision alone");
});

test("host: state, clock, leases, cap and activity survive a restart", async () => {
  const db = tmpDb("persist");
  try {
    let svc = new BrokerService({ dbPath: db, autoStart: false });
    const adm = svc.admitLease({ runId: "run-persist", app: "token-solve", tool: "claude", plan: "Claude Pro", capUsd: 22 });
    assert.equal(adm.verdict, "start");
    const adv = svc.advance({ minutes: 5 });
    assert.equal(adv.spendLog.length, 5);
    svc.setCap(11.5);
    const before = svc.snapshot();
    await svc.close();

    svc = new BrokerService({ dbPath: db, autoStart: false });
    const after = svc.snapshot();
    assert.equal(after.clock.now, before.clock.now);
    assert.equal(after.clock.now, DEMO_CLOCK0 + 5 * 60_000);
    assert.equal(after.revision, before.revision);
    assert.equal(after.capUsd, 11.5);
    assert.equal(after.leases.length, 1);
    assert.equal(after.leases[0].id, adm.leaseId);
    assert.ok(Math.abs(after.leases[0].spentUsd - 5) < 1e-9, "five simulated minutes at $1/min are durable");
    assert.equal(after.leases[0].evaluation.verdict, "continue");
    assert.ok(after.activity.some((e) => e.type === "admit" && e.summary.includes("run-persist")));
    assert.ok(after.activity.some((e) => e.type === "advance" && e.summary.includes("5 min")));
    assert.ok(after.activity.some((e) => e.type === "cap" && e.summary.includes("$11.50")));
    await svc.close();
  } finally {
    cleanupDb(db);
  }
});

test("host: failed mutations roll back state, revision and disk together", async () => {
  const db = tmpDb("rollback");
  try {
    const svc = new BrokerService({ dbPath: db, autoStart: false });
    const rev = svc.state.revision;
    const eventsBefore = svc.snapshot().activity.length;
    assert.throws(() => svc.recordSpend({ app: "token-solve", runId: "r", tool: "claude", plan: "Claude Pro", usd: 5, leaseId: "lease-nope" }), /Unknown lease id/);
    assert.equal(svc.state.revision, rev);
    assert.equal(svc.snapshot().activity.length, eventsBefore, "a failed mutation writes no event");
    assert.throws(() => svc.addMeterSample({ tool: "claude", plan: "Claude Pro", window: "five_hour", usedPercent: 250 }), /between 0 and 100/);
    assert.equal(svc.state.revision, rev);
    assert.throws(() => svc.admitLease({ runId: "r", app: "a", tool: "claude", plan: "Claude Pro", capUsd: 0 }), /positive dollar/);
    // The host clock rejects future-skewed samples as ignored, not as an error.
    const ignored = svc.addMeterSample({ tool: "claude", plan: "Claude Pro", window: "five_hour", usedPercent: 50, at: DEMO_CLOCK0 + 60 * 60_000 });
    assert.equal(ignored.kind, "ignored");
    assert.equal(svc.state.revision, rev, "an ignored sample is not a state mutation");
    // After reopening, disk must agree with memory.
    const revAfter = svc.state.revision;
    const snap = svc.snapshot();
    assert.equal(snap.revision, revAfter);
    assert.equal(snap.leases.length, 0);
    await svc.close();
    const again = new BrokerService({ dbPath: db, autoStart: false });
    assert.equal(again.snapshot().revision, revAfter);
    await again.close();
  } finally {
    cleanupDb(db);
  }
});

test("host: Priors polling applies new snapshots, skips duplicates, survives failures and honours local mode", async () => {
  const { impl, calls } = fakeFetchSequence([PRIORS_V2, PRIORS_V2, new Error("network down"), PRIORS_V2]);
  const svc = new BrokerService({ dbPath: ":memory:", autoStart: false, fetchImpl: impl, pollMs: 60_000, priorsUrl: "https://priors.test/api" });

  const start = svc.snapshot();
  const bundledVersion = start.priors.current.version;
  const weeklyBefore = winOf(start, "Claude Pro", "seven_day").rate.effectiveRate;
  assert.ok(Math.abs(weeklyBefore - (20 * 93.4) / 4.345 / 100) < 0.01);

  // 1. New snapshot: applied, rates repriced, poll logged.
  const first = await svc.pollPriorsNow();
  assert.equal(first.ok, true);
  assert.equal(first.status, "updated");
  assert.equal(calls.length, 1);
  assert.equal(calls[0], "https://priors.test/api");
  let snap = svc.snapshot();
  assert.equal(snap.priors.current.version, "test-version-v2");
  assert.notEqual(snap.priors.current.version, bundledVersion);
  assert.equal(snap.priors.poll.lastStatus, "updated");
  assert.equal(snap.priors.poll.okPolls, 1);
  assert.equal(snap.priors.polls[0].status, "updated");
  // 20 * 80 = $1600/mo, weekly = 1/4.345 of that, no promo → $3.682/point.
  assert.ok(Math.abs(winOf(snap, "Claude Pro", "seven_day").rate.effectiveRate - 1600 / 4.345 / 100) < 0.01);
  assert.ok(snap.activity.some((e) => e.type === "priors-applied" && e.summary.includes("2027-01-02")));
  const revAfterApply = snap.revision;

  // 2. Same snapshot again: unchanged, no engine write, no revision bump.
  const second = await svc.pollPriorsNow();
  assert.equal(second.ok, true);
  assert.equal(second.status, "unchanged");
  snap = svc.snapshot();
  assert.equal(snap.revision, revAfterApply);
  assert.equal(snap.priors.poll.okPolls, 2);
  assert.equal(snap.priors.poll.lastStatus, "unchanged");
  assert.equal(snap.priors.polls.length, 2);

  // 3. Failure: the last snapshot and rates stay in force; failure streak and poll log grow.
  const third = await svc.pollPriorsNow();
  assert.equal(third.ok, false);
  assert.equal(third.status, "failed");
  assert.match(third.error, /network down/);
  snap = svc.snapshot();
  assert.equal(snap.priors.current.version, "test-version-v2");
  assert.equal(snap.revision, revAfterApply);
  assert.equal(snap.priors.poll.lastOk, false);
  assert.equal(snap.priors.poll.consecutiveFailures, 1);
  assert.equal(snap.priors.poll.lastError, "network down");
  assert.equal(snap.priors.polls.length, 3);
  assert.ok(Math.abs(winOf(snap, "Claude Pro", "seven_day").rate.effectiveRate - 1600 / 4.345 / 100) < 0.01);

  // 4. Recovery resets the failure streak.
  const fourth = await svc.pollPriorsNow();
  assert.equal(fourth.ok, true);
  snap = svc.snapshot();
  assert.equal(snap.priors.poll.consecutiveFailures, 0);
  assert.equal(snap.priors.poll.lastStatus, "unchanged");

  // 5. Local mode: polls only cache the snapshot, they never switch modes back.
  svc.setPriorsMode("local");
  snap = svc.snapshot();
  assert.equal(snap.priors.mode, "local");
  assert.equal(snap.priors.current, null);
  assert.equal(winOf(snap, "Claude Pro", "seven_day").rate.source !== "priors", true);
  const stored = await svc.pollPriorsNow();
  assert.equal(stored.ok, true);
  assert.equal(stored.status, "stored");
  snap = svc.snapshot();
  assert.equal(snap.priors.mode, "local", "a poll never flips local mode back to Priors");
  assert.equal(snap.priors.current, null);
  assert.equal(snap.priors.lastPriors.version, "test-version-v2");

  // 6. Back to Priors: the cached polled snapshot (v2) is applied immediately.
  svc.setPriorsMode("priors");
  snap = svc.snapshot();
  assert.equal(snap.priors.mode, "priors");
  assert.equal(snap.priors.current.version, "test-version-v2");
  assert.ok(Math.abs(winOf(snap, "Claude Pro", "seven_day").rate.effectiveRate - 1600 / 4.345 / 100) < 0.01);
  assert.ok(snap.activity.some((e) => e.type === "priors-mode"));
  await svc.close();
});

test("host: automatic Priors polling runs on its interval and stops on close", async () => {
  const { impl, calls } = fakeFetchSequence([PRIORS_V2]);
  const svc = new BrokerService({ dbPath: ":memory:", autoStart: true, fetchImpl: impl, pollMs: 25, schedulerMs: 10_000, priorsUrl: "https://priors.test/api" });
  try {
    await sleep(140);
    const after = calls.length;
    assert.ok(after >= 2, `expected at least two scheduled polls, saw ${after}`);
    const snap = svc.snapshot();
    assert.equal(snap.priors.poll.enabled, true);
    assert.equal(snap.priors.current.version, "test-version-v2");
    assert.ok(snap.priors.poll.totalPolls >= 2);
    assert.ok(snap.priors.polls.length >= 2);
    assert.ok(snap.priors.poll.nextPollAt > Date.now() - 100);
  } finally {
    await svc.close();
  }
  const callsAtClose = calls.length;
  await sleep(90);
  assert.equal(calls.length, callsAtClose, "no polls after close()");
});

test("host: scheduler expires leases and raises stale-meter signals when the clock moves", async () => {
  const svc = new BrokerService({ dbPath: ":memory:", autoStart: false });
  const adm = svc.admitLease({ runId: "run-expire", app: "token-solve", tool: "claude", plan: "Claude Pro", capUsd: 10 });
  assert.equal(adm.verdict, "start");
  svc.setClock({ at: DEMO_CLOCK0 + 60 * 60_000 });
  const snap = svc.snapshot();
  assert.equal(snap.clock.now, DEMO_CLOCK0 + 60 * 60_000);
  assert.equal(snap.leases.find((l) => l.id === adm.leaseId).status, "expired");
  const stale = snap.signals.filter((s) => s.kind === "stale-meter");
  assert.ok(stale.length >= DEMO_WINDOWS.length, "every window whose meter was not refreshed goes stale");
  assert.ok(stale.every((s) => s.severity === "warning" || s.severity === "critical"));
  assert.ok(snap.activity.some((e) => e.type === "scheduler"));
  // A second pass with nothing new to report must not append events.
  const eventsBefore = svc.snapshot().activity.length;
  const tick = svc.runSchedulerTick();
  assert.equal(tick.expired.length + tick.stale.length, 0);
  assert.equal(svc.snapshot().activity.length, eventsBefore);
  await svc.close();
});

test("host: the eight-beat Flight Deck day works end to end", async () => {
  const svc = new BrokerService({ dbPath: ":memory:", autoStart: false });
  // Beat 1 / 2: initial rates and the linked cap.
  let s = svc.snapshot();
  assert.equal(s.plans.length, 3);
  assert.equal(s.assumptions.claudeSessionShareOfWeekly, 0.14);
  const fiveHour = winOf(s, "Claude Pro", "five_hour");
  assert.ok(Math.abs(fiveHour.capView.percent - DEFAULT_CAP_USD / fiveHour.rate.effectiveRate) < 0.01);
  assert.equal(planOf(s, "Claude Pro").ceiling.bindingWindow, "seven_day");
  svc.setCap(12);
  assert.equal(svc.snapshot().capUsd, 12);
  s = svc.snapshot();
  assert.ok(winOf(s, "Claude Pro", "five_hour").capView.percent > fiveHour.capView.percent);
  assert.ok(winOf(s, "OpenCode Go", "go_weekly").capView.percent < winOf(s, "OpenCode Go", "go_rolling").capView.percent, "the same cap is a smaller share of a larger window");
  // Rolling 5-hour values above 100% are shown as a mixed number: 159% -> 1x + 59%.
  assert.equal(mk.formatMixedPercent(159, 1), "1× + 59%");
  svc.setCap(8);

  // Beat 3: start / wait / deny + idempotent retry.
  const started = svc.admitLease({ runId: "run-solve-1", app: "token-solve", tool: "claude", plan: "Claude Pro", capUsd: 22 });
  const waiting = svc.admitLease({ runId: "run-build-1", app: "token-build", tool: "claude", plan: "Claude Pro", capUsd: 20 });
  const denied = svc.admitLease({ runId: "run-share-big", app: "token-share", tool: "claude", plan: "Claude Pro", capUsd: 500 });
  const retried = svc.admitLease({ runId: "run-solve-1", app: "token-solve", tool: "claude", plan: "Claude Pro", capUsd: 22 });
  assert.equal(started.verdict, "start");
  assert.equal(waiting.verdict, "wait");
  assert.equal(waiting.waitUntil, DEMO_CLOCK0 + 2 * 3_600_000);
  assert.equal(denied.verdict, "deny");
  assert.ok(denied.maxCapUsd > 0 && denied.maxCapUsd < 500);
  assert.equal(retried.leaseId, started.leaseId, "fresh id, same run/app/plan/cap → same lease");
  assert.equal(svc.snapshot().leases.filter((l) => l.status === "active").length, 1);

  // Beat 4: 25 minutes, 22 one-minute slices, cap reached, 5-point stretches close.
  const adv4 = svc.advance({ minutes: 25 });
  assert.equal(adv4.spendLog.length, 22);
  assert.ok(Math.abs(spent(adv4) - 22) < 1e-9);
  s = svc.snapshot();
  const l1 = s.leases.find((l) => l.id === started.leaseId);
  assert.equal(l1.evaluation.verdict, "stop");
  assert.match(l1.evaluation.reasons[0], /Dollar cap reached/);
  assert.ok(s.signals.some((x) => x.kind === "lease-cap" && x.evidence.leaseId === started.leaseId));
  assert.ok(s.signals.some((x) => x.kind === "epoch-opened"));
  assert.ok(winOf(s, "Claude Pro", "five_hour").meter.usedPercent > 94 && winOf(s, "Claude Pro", "five_hour").meter.usedPercent < 95);
  assert.ok(Math.abs(winOf(s, "Claude Pro", "five_hour").localEpoch.normalRate - 0.3011) < 0.002);
  assert.ok(Math.abs(winOf(s, "Claude Pro", "seven_day").localEpoch.normalRate - 2.1505) < 0.01);
  assert.ok(winOf(s, "Claude Pro", "seven_day").localEpoch.observations >= 1);

  // Beat 5: jump to the cliff, admit at 2×, cross midnight, get stopped by the projection.
  const cliffStart = Date.parse("2027-01-03T23:55:00.000Z");
  svc.advance({ ms: cliffStart - svc.now() });
  s = svc.snapshot();
  assert.equal(s.leases.find((l) => l.id === started.leaseId).status, "expired");
  assert.equal(winOf(s, "Claude Pro", "five_hour").meter.usedPercent, 0, "5-hour window reset explicitly on the jump");
  assert.equal(winOf(s, "Claude Pro", "seven_day").meter.usedPercent, 0, "weekly window reset on the jump");
  assert.ok(winOf(s, "Claude Pro", "five_hour").meter.resetsAt > cliffStart);
  const big = svc.admitLease({ runId: "run-solve-2", app: "token-solve", tool: "claude", plan: "Claude Pro", capUsd: 250 });
  assert.equal(big.verdict, "start");
  assert.equal(svc.evaluateLease(big.leaseId).verdict, "continue");
  const adv5 = svc.advance({ minutes: 10 });
  assert.ok(Math.abs(spent(adv5) - 5) < 1e-9, "the run spends for the five minutes before midnight, then the lapsed promo stops it");
  s = svc.snapshot();
  assert.equal(winOf(s, "Claude Pro", "five_hour").rate.promoMultiplier, 1);
  assert.ok(Math.abs(winOf(s, "Claude Pro", "seven_day").rate.effectiveRate - 2.1507) < 0.01);
  const bigAfter = s.leases.find((l) => l.id === big.leaseId);
  assert.equal(bigAfter.evaluation.verdict, "stop");
  assert.match(bigAfter.evaluation.reasons[0], /safety line would be exceeded/);

  // Beat 6: hidden usage raises prior-mismatch; Priors stays primary; evidence + confirmed verdict.
  svc.releaseLease(big.leaseId);
  const small = svc.admitLease({ runId: "run-solve-3", app: "token-solve", tool: "claude", plan: "Claude Pro", capUsd: 20 });
  assert.equal(small.verdict, "start");
  const adv6 = svc.advance({ minutes: 12, hidden: [{ tool: "claude", plan: "Claude Pro", window: "seven_day", nominalUsd: 12 }] });
  assert.ok(Math.abs(spent(adv6) - 12) < 1e-9);
  s = svc.snapshot();
  const mismatches = s.signals.filter((x) => x.kind === "prior-mismatch");
  assert.ok(mismatches.length >= 1, "local clean stretches that disagree with Priors raise prior-mismatch");
  assert.ok(mismatches.every((x) => x.plan === "Claude Pro" && x.window === "seven_day"));
  assert.ok(Math.abs(winOf(s, "Claude Pro", "seven_day").rate.effectiveRate - 2.1507) < 0.01, "Priors' rate is not rewritten");
  assert.equal(winOf(s, "Claude Pro", "seven_day").rate.source, "priors");
  const weeklyLocal = winOf(s, "Claude Pro", "seven_day").localEpoch;
  assert.ok(Math.abs(weeklyLocal.normalRate - 1.0754) < 0.02, "local estimator opened a new epoch from the meter alone");
  assert.ok(weeklyLocal.version >= 2);
  assert.ok(s.signals.some((x) => x.kind === "rate-change-confirmed"));
  const inv = svc.investigate({ tool: "claude", plan: "Claude Pro", window: "seven_day" });
  assert.match(inv.title, /unusual rate for weekly on Claude Pro/);
  assert.match(inv.prompt, /Evidence packet \(JSON\)/);
  assert.ok(inv.packet.openAnomalies.length >= 1);
  assert.equal(inv.packet.redaction, "run-ids-pseudonymised");
  assert.ok(inv.packet.liveChunks.length >= 1 || inv.packet.observations.length >= 1);

  const verdictText = JSON.stringify({
    verdict: "promo",
    confidence: "medium",
    explanation: "Anthropic added a 1.5x extension.",
    suggestedPromos: [{ company: "Anthropic", times: 1.5, from: "2027-01-04T02:00:00.000Z", to: "2027-01-05T02:00:00.000Z", source: "https://example.invalid/demo" }],
    suggestedNormalRate: null,
  });
  assert.throws(() => svc.applyVerdict({ tool: "claude", plan: "Claude Pro", window: "seven_day", text: verdictText }), /confirmed/);
  assert.throws(() => svc.applyVerdict({ tool: "claude", plan: "Claude Pro", window: "seven_day", text: "not json at all", confirm: true }), /Could not parse/);
  const applied = svc.applyVerdict({ tool: "claude", plan: "Claude Pro", window: "seven_day", text: verdictText, confirm: true });
  assert.equal(applied.verdict, "promo");
  assert.equal(applied.promosAdded.length, 1);
  assert.equal(applied.promosAdded[0].times, 1.5);
  assert.match(applied.notes[0], /Added 1 promo/);
  s = svc.snapshot();
  assert.equal(s.promos.length, 2);
  assert.equal(winOf(s, "Claude Pro", "seven_day").rate.promoMultiplier, 1, "the new promo starts in the future, so today's rate is unchanged");
  // Signals can be acknowledged and resolved.
  const target = s.signals.find((x) => x.kind === "prior-mismatch");
  svc.acknowledgeSignal(target.id);
  svc.resolveSignal(target.id);
  s = svc.snapshot();
  const resolved = s.signals.find((x) => x.id === target.id);
  assert.ok(resolved.acknowledgedAt !== undefined && resolved.resolvedAt !== undefined);

  // Beat 7: jump to 05:20 (promo live), switch, refused switch, renew, expiry, release.
  const t7 = Date.parse("2027-01-04T05:20:00.000Z");
  svc.advance({ ms: t7 - svc.now() });
  s = svc.snapshot();
  assert.equal(winOf(s, "Claude Pro", "five_hour").meter.usedPercent, 0);
  assert.equal(winOf(s, "Claude Pro", "seven_day").rate.promoMultiplier, 1.5);
  for (const l of s.leases.filter((l) => l.status === "active")) svc.releaseLease(l.id);
  const build = svc.admitLease({ runId: "run-build-2", app: "token-build", tool: "claude", plan: "Claude Pro", capUsd: 30 });
  assert.equal(build.verdict, "start");
  const switched = svc.switchLease(build.leaseId, { runId: "run-build-2", app: "token-build", tool: "opencode", plan: "OpenCode Go", capUsd: 20 });
  assert.equal(switched.switched, true);
  assert.equal(switched.admission.verdict, "start");
  assert.equal(switched.releasedLeaseId, build.leaseId);
  assert.equal(svc.state.leases[build.leaseId].status, "released");
  const backupLeaseId = switched.admission.leaseId;
  const share = svc.admitLease({ runId: "run-share-1", app: "token-share", tool: "google", plan: "Google AI Pro", capUsd: 25 });
  assert.equal(share.verdict, "start");
  const refused = svc.switchLease(share.leaseId, { runId: "run-share-1", app: "token-share", tool: "opencode", plan: "OpenCode Go", capUsd: 900 });
  assert.equal(refused.switched, false);
  assert.equal(svc.state.leases[share.leaseId].status, "active", "a refused switch never releases the old lease");
  const renewed = svc.renewLease(share.leaseId, 45 * 60_000);
  assert.ok(renewed);
  assert.equal(renewed.expiresAt, t7 + 45 * 60_000);
  const adv7 = svc.advance({ minutes: 35 });
  assert.ok(adv7.spendLog.length > 0);
  s = svc.snapshot();
  assert.equal(s.clock.now, t7 + 35 * 60_000);
  const backupLease = s.leases.find((l) => l.id === backupLeaseId);
  assert.equal(backupLease.status, "expired");
  assert.equal(backupLease.evaluation.verdict, "stop");
  assert.ok(Math.abs(winOf(s, "OpenCode Go", "go_rolling").meter.usedPercent - 95) < 0.01, "the rolling limit stops at the safety line");
  const shareAfter = s.leases.find((l) => l.id === share.leaseId);
  assert.equal(shareAfter.status, "active");
  assert.equal(shareAfter.evaluation.verdict, "continue");
  assert.ok(Math.abs(shareAfter.spentUsd - 12.25) < 1e-6);
  assert.equal(svc.releaseLease(share.leaseId).status, "released");
  svc.advance({ minutes: 15 });

  // Beat 8: local backup mode and back.
  svc.setPriorsMode("local");
  s = svc.snapshot();
  assert.equal(s.priors.mode, "local");
  assert.equal(s.priors.current, null);
  assert.equal(s.stateInfo.priors, false);
  const localWeekly = winOf(s, "Claude Pro", "seven_day");
  assert.equal(localWeekly.rate.source, "measured");
  assert.ok(Math.abs(localWeekly.rate.effectiveRate - 1.0754) < 0.02, "local mode trusts the mismatched weekly stretches");
  const localFive = winOf(s, "Claude Pro", "five_hour");
  assert.equal(localFive.rate.confidence, "confident");
  assert.ok(Math.abs(localFive.rate.effectiveRate - 0.3011) < 0.002);
  assert.ok(winOf(s, "Google AI Pro", "gemini-weekly").rate.effectiveRate > 1);
  svc.setPriorsMode("priors");
  s = svc.snapshot();
  assert.equal(s.priors.mode, "priors");
  assert.equal(winOf(s, "Claude Pro", "seven_day").rate.source, "priors");
  assert.ok(Math.abs(winOf(s, "Claude Pro", "seven_day").rate.effectiveRate - 2.1507) < 0.01);
  // One rate key was available in every window touched by the day.
  for (const w of DEMO_WINDOWS) assert.ok(winOf(s, w.plan, w.window).rate.effectiveRate > 0, `${w.plan}/${w.window} priced`);

  // Portable state: export → reset → import restores the exact world.
  const exported = svc.exportState();
  const revBefore = exported.revision;
  svc.reset();
  s = svc.snapshot();
  assert.equal(s.clock.now, DEMO_CLOCK0);
  assert.equal(s.capUsd, DEFAULT_CAP_USD);
  assert.equal(s.leases.length, 0);
  assert.equal(s.signals.length, 0);
  assert.equal(s.activity.length, 1);
  svc.importState({ json: exported.json });
  s = svc.snapshot();
  assert.equal(s.revision, revBefore);
  assert.equal(s.clock.now, t7 + 50 * 60_000);
  assert.equal(s.leases.length, 6);
  assert.equal(s.priors.mode, "priors");
  assert.ok(APP_PACES["token-solve"] === 1);
  await svc.close();
});

test("deck server: HTTP API, static UI, SSE change stream, errors and state transfer", async () => {
  const deck = await createDeckServer({ port: 0, host: "127.0.0.1", dbPath: ":memory:", pollEnabled: false, autoStart: false });
  const base = deck.url;
  const post = async (path, body) => {
    const res = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
    return { status: res.status, body: await res.json() };
  };
  try {
    const health = await (await fetch(base + "/api/health")).json();
    assert.equal(health.ok, true);
    assert.equal(health.clock.iso, "2026-12-31T12:00:00.000Z");
    assert.equal(health.priors.mode, "priors");

    const home = await fetch(base + "/");
    assert.equal(home.status, 200);
    assert.match(home.headers.get("content-type"), /text\/html/);
    const html = await home.text();
    assert.match(html, /Flight Deck/);
    for (const id of ["stageRun", "mixerRows", "plans", "leaseList", "invPrompt", "verdictText", "freePlay"]) assert.ok(html.includes(`id="${id}"`), `index.html has #${id}`);
    assert.equal((await fetch(base + "/app.js")).status, 200);
    assert.equal((await fetch(base + "/styles.css")).status, 200);
    assert.equal((await fetch(base + "/api/nope")).status, 404);

    const snap = await (await fetch(base + "/api/snapshot")).json();
    assert.equal(snap.product, "model-kit-flight-deck");
    assert.equal(snap.plans.length, 3);

    // SSE: subscribe, mutate via HTTP, receive the change frame.
    const ac = new AbortController();
    const stream = await fetch(base + "/api/stream", { signal: ac.signal });
    const reader = stream.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const readUntil = async (marker) => {
      const deadline = Date.now() + 2500;
      while (!buf.includes(marker)) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for SSE ${marker}; have: ${buf.slice(0, 200)}`);
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
      }
    };
    await readUntil("event: hello");
    const admit = await post("/api/leases/admit", { runId: "run-http-1", app: "token-solve", tool: "claude", plan: "Claude Pro", capUsd: 22 });
    assert.equal(admit.status, 200);
    assert.equal(admit.body.verdict, "start");
    await readUntil("event: change");
    assert.match(buf, /"reason":"admit"/);

    // Advance, evaluate, export, reset, import.
    const adv = await post("/api/sim/advance", { minutes: 25 });
    assert.equal(adv.status, 200);
    assert.equal(adv.body.spendLog.length, 22);
    const ev = await post(`/api/leases/${admit.body.leaseId}/evaluate`, {});
    assert.equal(ev.body.verdict, "stop");
    const exported = await (await fetch(base + "/api/state")).json();
    assert.ok(exported.json.length > 1000);
    assert.equal((await post("/api/reset", {})).status, 200);
    assert.equal((await (await fetch(base + "/api/snapshot")).json()).leases.length, 0);
    const imported = await post("/api/state", { json: exported.json });
    assert.equal(imported.status, 200);
    assert.equal(imported.body.revision, exported.revision);
    const reSnap = await (await fetch(base + "/api/snapshot")).json();
    assert.equal(reSnap.clock.now, exported.clock);
    assert.equal(reSnap.leases.length, 1);
    assert.equal(reSnap.leases[0].evaluation.verdict, "stop");

    // Error paths: validation errors are 400 with a message; bad JSON is 400; import garbage is 400.
    const badLease = await post("/api/spend", { app: "token-solve", runId: "run-http-1", tool: "claude", plan: "Claude Pro", usd: 5, leaseId: "missing-lease" });
    assert.equal(badLease.status, 400);
    assert.match(badLease.body.error, /Unknown lease id/);
    const badJson = await fetch(base + "/api/cap", { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
    assert.equal(badJson.status, 400);
    assert.match((await badJson.json()).error, /Invalid JSON/);
    const badImport = await post("/api/state", { json: "{\"version\":99}" });
    assert.equal(badImport.status, 400);
    assert.match(badImport.body.error, /Unsupported/);
    const noConfirm = await post("/api/verdict", { tool: "claude", plan: "Claude Pro", window: "seven_day", text: "{}", confirm: false });
    assert.equal(noConfirm.status, 400);
    assert.match(noConfirm.body.error, /confirmed/);
    const unknownSignal = await post("/api/signals/nope/resolve", {});
    assert.equal(unknownSignal.status, 400);
    const unknownLease = await post("/api/leases/nope/evaluate", {});
    assert.equal(unknownLease.status, 400);

    // Cap + versioned API round trip.
    const cap = await post("/api/cap", { capUsd: 12 });
    assert.equal(cap.body.capUsd, 12);
    const snapCap = await (await fetch(base + "/api/snapshot")).json();
    assert.equal(snapCap.capUsd, 12);
    assert.ok(Math.abs(winOf(snapCap, "Claude Pro", "five_hour").capView.percent - 12 / winOf(snapCap, "Claude Pro", "five_hour").rate.effectiveRate) < 0.01);

    ac.abort();
  } finally {
    await deck.close();
  }
});
