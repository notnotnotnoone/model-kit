import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  HOLIDAY_PROMO,
  activeMultiplier,
  activePromos,
  hasPromoBoundaryNear,
  isPromoActive,
  promoBoundaries,
  promoEnd,
  promoStart,
  validatePromo,
  validatePromos,
  type Promo,
} from "../src/index.ts";

const START = Date.parse("2026-12-21T11:00:00-08:00");
const END = Date.parse("2027-01-03T16:00:00-08:00");

describe("promo multipliers", () => {
  it("is active from start inclusive to end exclusive", () => {
    assert.equal(activeMultiplier([HOLIDAY_PROMO], "Anthropic", START - 1), 1);
    assert.equal(activeMultiplier([HOLIDAY_PROMO], "Anthropic", START), 2);
    assert.equal(activeMultiplier([HOLIDAY_PROMO], "Anthropic", START + 3_600_000), 2);
    assert.equal(activeMultiplier([HOLIDAY_PROMO], "Anthropic", END - 1), 2);
    assert.equal(activeMultiplier([HOLIDAY_PROMO], "Anthropic", END), 1);
    assert.equal(isPromoActive(HOLIDAY_PROMO, END), false);
  });

  it("does not apply a company's promo to another company", () => {
    assert.equal(activeMultiplier([HOLIDAY_PROMO], "Google", START + 1000), 1);
    assert.equal(activeMultiplier([HOLIDAY_PROMO], "OpenCode", START + 1000), 1);
  });

  it("multiplies overlapping promos for the same company", () => {
    const second: Promo = { id: "double-again", company: "Anthropic", times: 1.5, from: "2026-12-25", to: "2026-12-26" };
    const at = Date.parse("2026-12-25T12:00:00Z");
    assert.equal(activeMultiplier([HOLIDAY_PROMO, second], "Anthropic", at), 3);
    assert.equal(activePromos([HOLIDAY_PROMO, second], "Anthropic", at).length, 2);
  });

  it("treats a date-only promo as the whole UTC day", () => {
    const day: Promo = { id: "one-day", company: "Google", times: 2, from: "2027-02-01", to: "2027-02-01" };
    assert.equal(isPromoActive(day, Date.parse("2027-02-01T00:00:00Z")), true);
    assert.equal(isPromoActive(day, Date.parse("2027-02-01T23:59:59.000Z")), true);
    assert.equal(isPromoActive(day, Date.parse("2027-02-02T00:00:00Z")), false);
  });

  it("matches companies case-insensitively so 'anthropic' still applies", () => {
    const lower: Promo = { id: "lower", company: " anthropic ", times: 2, from: "2026-12-21T00:00:00Z", to: "2026-12-22T00:00:00Z" };
    const at = Date.parse("2026-12-21T12:00:00Z");
    assert.equal(activeMultiplier([lower], "Anthropic", at), 2);
    assert.equal(activeMultiplier([lower], "anthropic", at), 2);
    assert.equal(activeMultiplier([lower], "Google", at), 1);
  });

  it("rejects the same offer entered twice under different ids", () => {
    assert.throws(() => validatePromos([
      { id: "a", company: "Anthropic", times: 2, from: "2027-01-01", to: "2027-01-02" },
      { id: "b", company: "anthropic", times: 2, from: "2027-01-01", to: "2027-01-02" },
    ]), /Duplicate promo offer/);
  });

  it("reports promo boundaries and finds one near an interval", () => {
    const boundaries = promoBoundaries([HOLIDAY_PROMO], "Anthropic");
    assert.deepEqual(boundaries, [START, END]);
    assert.equal(promoStart(HOLIDAY_PROMO), START);
    assert.equal(promoEnd(HOLIDAY_PROMO), END);
    assert.equal(hasPromoBoundaryNear([HOLIDAY_PROMO], "Anthropic", END - 10 * 60_000, END + 5 * 60_000, 30 * 60_000), true);
    assert.equal(hasPromoBoundaryNear([HOLIDAY_PROMO], "Anthropic", START - 120 * 60_000, START - 90 * 60_000, 30 * 60_000), false);
    assert.equal(hasPromoBoundaryNear([HOLIDAY_PROMO], "Google", END - 60_000, END + 60_000, 30 * 60_000), false);
  });

  it("validates promos and rejects impossible ones", () => {
    const clean = validatePromo({ id: "", company: "Anthropic", times: 2, from: "2027-01-01", to: "2027-01-02" });
    assert.equal(clean.id, "anthropic-2027-01-01-2");
    assert.throws(() => validatePromo({ id: "x", company: "", times: 2, from: "2027-01-01", to: "2027-01-02" }));
    assert.throws(() => validatePromo({ id: "x", company: "Anthropic", times: 0, from: "2027-01-01", to: "2027-01-02" }));
    assert.throws(() => validatePromo({ id: "x", company: "Anthropic", times: 21, from: "2027-01-01", to: "2027-01-02" }));
    assert.throws(() => validatePromo({ id: "x", company: "Anthropic", times: 2, from: "not-a-date", to: "2027-01-02" }));
    assert.throws(() => validatePromo({ id: "x", company: "Anthropic", times: 2, from: "2027-02-02", to: "2027-02-01" }));
    assert.throws(() => validatePromos([
      { id: "dup", company: "Anthropic", times: 2, from: "2027-01-01", to: "2027-01-02" },
      { id: "dup", company: "Google", times: 2, from: "2027-01-01", to: "2027-01-02" },
    ]));
  });
});
