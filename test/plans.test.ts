import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  KIND_LABEL,
  PUBLISHED_WINDOWS,
  TOOL_COMPANY,
  formatMixedPercent,
  isRollingKind,
  publishedNormalRate,
  rateKey,
  splitRollover,
} from "../src/index.ts";

describe("5-hour mixed-number rollover", () => {
  it("splits 159% as 1x plus 59%", () => {
    const split = splitRollover(159);
    assert.equal(split.extraWindows, 1);
    assert.equal(split.remainderPercent, 59);
    assert.equal(formatMixedPercent(159), "1× + 59%");
  });

  it("keeps the current window on the slider and counts complete extras", () => {
    assert.deepEqual(splitRollover(0), { totalPercent: 0, extraWindows: 0, remainderPercent: 0 });
    assert.deepEqual(splitRollover(59), { totalPercent: 59, extraWindows: 0, remainderPercent: 59 });
    assert.deepEqual(splitRollover(100), { totalPercent: 100, extraWindows: 0, remainderPercent: 100 });
    assert.equal(splitRollover(200).extraWindows, 1);
    assert.equal(splitRollover(200).remainderPercent, 100);
    assert.equal(splitRollover(250).extraWindows, 2);
    assert.equal(splitRollover(250).remainderPercent, 50);
    assert.equal(formatMixedPercent(200), "1× + 100%");
    assert.equal(formatMixedPercent(100), "100%");
  });

  it("rounds display values without changing the split", () => {
    assert.equal(formatMixedPercent(159.44, 1), "1× + 59.4%");
    assert.equal(formatMixedPercent(99.96, 1), "100%");
  });

  it("rejects non-finite budgets", () => {
    assert.throws(() => splitRollover(Number.NaN));
    assert.throws(() => splitRollover(Number.POSITIVE_INFINITY));
  });

  it("only the 5-hour session rolls", () => {
    assert.equal(isRollingKind("session"), true);
    assert.equal(isRollingKind("weekly"), false);
    assert.equal(isRollingKind("monthly"), false);
  });
});

describe("published plan figures", () => {
  it("has no published Claude 5-hour dollar figure but has a weekly fallback", () => {
    assert.equal(publishedNormalRate("claude", "Claude Pro", "five_hour"), null);
    assert.equal(publishedNormalRate("claude", "Claude Pro", "seven_day"), (20 * 93.4) / 2 / (30.4 / 7) / 100);
  });

  it("uses the published OpenCode Go splits", () => {
    assert.equal(publishedNormalRate("opencode", "OpenCode Go", "go_rolling"), 0.2);
    assert.equal(publishedNormalRate("opencode", "OpenCode Go", "go_weekly"), 0.5);
    assert.equal(publishedNormalRate("opencode", "OpenCode Go", "go_monthly"), 1);
  });

  it("calculates Google's weekly fallback from the chart", () => {
    assert.equal(publishedNormalRate("google", "Google AI Pro", "gemini-weekly"), (19.99 * 26.07) / (30.4 / 7) / 100);
    assert.equal(publishedNormalRate("google", "Google AI Pro", "gemini-5h"), null);
  });

  it("returns null for an unknown plan", () => {
    assert.equal(publishedNormalRate("claude", "Imaginary Plan", "five_hour"), null);
  });

  it("keys rates by tool, plan and window", () => {
    assert.equal(rateKey("claude", "Claude Pro", "five_hour"), "claude|Claude Pro|five_hour");
    assert.equal(rateKey("opencode", "OpenCode Go", "go_weekly"), "opencode|OpenCode Go|go_weekly");
  });

  it("maps every tool to its company and kind to a label", () => {
    assert.deepEqual(TOOL_COMPANY, { claude: "Anthropic", google: "Google", opencode: "OpenCode" });
    assert.equal(KIND_LABEL.session, "5-hour");
    assert.equal(KIND_LABEL.weekly, "weekly");
    assert.equal(KIND_LABEL.monthly, "monthly");
    assert.ok(PUBLISHED_WINDOWS.every((w) => w.normalRate === null || w.normalRate > 0));
  });
});
