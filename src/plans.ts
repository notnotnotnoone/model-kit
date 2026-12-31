// Plans, limits, the 5-hour mixed-number view, and pure helpers shared by rates and budgets.
import type { LimitKind, Tool } from "./types.ts";

export const TOOL_COMPANY: Record<Tool, string> = {
  claude: "Anthropic",
  google: "Google",
  opencode: "OpenCode",
};

export const KIND_LABEL: Record<LimitKind, string> = {
  session: "5-hour",
  weekly: "weekly",
  monthly: "monthly",
};

/** How long one window lasts; used to spot an unlogged reset when the provider gives no resetsAt. */
export const WINDOW_LENGTH_MS: Record<LimitKind, number> = {
  session: 5 * 3_600_000,
  weekly: 7 * 24 * 3_600_000,
  monthly: 30.4 * 24 * 3_600_000,
};

export function rateKey(tool: Tool, plan: string, window: string): string {
  return `${tool}|${plan}|${window}`;
}

/** True for limits whose budget can roll into whole extra windows (only the 5-hour session). */
export function isRollingKind(kind: LimitKind): boolean {
  return kind === "session";
}

export interface RolloverSplit {
  totalPercent: number;
  /** Whole 100% windows beyond the one shown on the slider. */
  extraWindows: number;
  /** What the slider shows, in (0, 100] for positive budgets. */
  remainderPercent: number;
}

/**
 * Split a 5-hour budget expressed in percent of the full limit into the side badge and slider value.
 * 159% -> 1x beside it and 59% on the slider. 200% -> 1x and 100%. 100% -> no badge and 100%.
 */
export function splitRollover(totalPercent: number): RolloverSplit {
  if (!Number.isFinite(totalPercent)) throw new Error("totalPercent must be finite.");
  if (totalPercent <= 0) return { totalPercent: 0, extraWindows: 0, remainderPercent: 0 };
  // Snap tiny floating-point drift around an exact multiple of 100 before splitting, so a
  // budget that mathematically equals 100.00000000000001% does not render as "1× + 100%".
  const nearestHundred = Math.round(totalPercent / 100) * 100;
  const snapped = Math.abs(totalPercent - nearestHundred) < 1e-9 ? nearestHundred : totalPercent;
  if (snapped <= 100) return { totalPercent, extraWindows: 0, remainderPercent: snapped };
  const extraWindows = Math.ceil(snapped / 100) - 1;
  let remainderPercent = snapped - extraWindows * 100;
  if (Math.abs(remainderPercent) < 1e-9) remainderPercent = 100;
  return { totalPercent: snapped, extraWindows, remainderPercent };
}

export function formatMixedPercent(totalPercent: number, digits = 0): string {
  const split = splitRollover(totalPercent);
  const value = Number(split.remainderPercent.toFixed(digits));
  const pct = `${value}%`;
  return split.extraWindows > 0 ? `${split.extraWindows}× + ${pct}` : pct;
}

export interface PublishedWindow {
  tool: Tool;
  plan: string;
  window: string;
  kind: LimitKind;
  /** Normal-rate dollars for 1% of the limit, or null when nothing published gives one. */
  normalRate: number | null;
  source: "chart" | "published";
  note: string;
}

const WEEKS_A_MONTH = 30.4 / 7;
// Subsidies chart: Claude's values include the 2x offer, so divide by 2 for the normal rate.
const CLAUDE_PRO_MONTHLY_NORMAL = (20 * 93.4) / 2;
const GOOGLE_AI_PRO_MONTHLY_NORMAL = 19.99 * 26.07;

export const PUBLISHED_WINDOWS: readonly PublishedWindow[] = [
  {
    tool: "claude",
    plan: "Claude Pro",
    window: "five_hour",
    kind: "session",
    normalRate: null,
    source: "chart",
    note: "No published 5-hour figure; it has to be measured from this computer.",
  },
  {
    tool: "claude",
    plan: "Claude Pro",
    window: "seven_day",
    kind: "weekly",
    normalRate: CLAUDE_PRO_MONTHLY_NORMAL / WEEKS_A_MONTH / 100,
    source: "chart",
    note: "Chart monthly use divided by weeks, at the normal rate.",
  },
  {
    tool: "google",
    plan: "Google AI Pro",
    window: "gemini-5h",
    kind: "session",
    normalRate: null,
    source: "chart",
    note: "No published 5-hour figure.",
  },
  {
    tool: "google",
    plan: "Google AI Pro",
    window: "gemini-weekly",
    kind: "weekly",
    normalRate: GOOGLE_AI_PRO_MONTHLY_NORMAL / WEEKS_A_MONTH / 100,
    source: "chart",
    note: "Chart monthly use divided by weeks.",
  },
  {
    tool: "opencode",
    plan: "OpenCode Go",
    window: "go_rolling",
    kind: "session",
    normalRate: 0.2,
    source: "published",
    note: "OpenCode Go $100/month split 20% to the rolling window.",
  },
  {
    tool: "opencode",
    plan: "OpenCode Go",
    window: "go_weekly",
    kind: "weekly",
    normalRate: 0.5,
    source: "published",
    note: "OpenCode Go $100/month split 50% to the weekly window.",
  },
  {
    tool: "opencode",
    plan: "OpenCode Go",
    window: "go_monthly",
    kind: "monthly",
    normalRate: 1,
    source: "published",
    note: "OpenCode Go $100/month monthly window.",
  },
];

export function publishedWindow(tool: Tool, plan: string, window: string): PublishedWindow | undefined {
  return PUBLISHED_WINDOWS.find((w) => w.tool === tool && w.plan === plan && w.window === window);
}

export function publishedNormalRate(tool: Tool, plan: string, window: string): number | null {
  return publishedWindow(tool, plan, window)?.normalRate ?? null;
}
