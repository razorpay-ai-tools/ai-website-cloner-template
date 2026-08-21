import assert from "node:assert/strict";
import test from "node:test";

import { formatCurrencyMinor } from "./currency-format.mjs";

test("formats INR with Indian grouping and the measured symbol", () => {
  assert.equal(
    formatCurrencyMinor({ code: "INR", symbol: "₹", numberLocale: "en-IN" }, 12345600),
    "₹1,23,456",
  );
});

test("formats EUR with locale-native placement and separators", () => {
  const value = formatCurrencyMinor({ code: "EUR", symbol: "€", numberLocale: "fr-FR" }, 123450);
  assert.match(value, /1[\s\u00a0\u202f]234,50\s*€/);
});

test("invalid optional metadata cannot crash a mirror", () => {
  assert.equal(
    formatCurrencyMinor({ code: "NOT-A-CODE", symbol: "¤", numberLocale: "bad_locale" }, 99900),
    "¤999",
  );
});

test("invalid minor amounts never render NaN", () => {
  assert.equal(
    formatCurrencyMinor({ code: "USD", symbol: "$", numberLocale: "en-US" }, undefined),
    "$0",
  );
});

test("zero-decimal currencies do not divide checkout minor amounts by 100", () => {
  assert.equal(
    formatCurrencyMinor({ code: "JPY", symbol: "¥", numberLocale: "ja-JP", minorUnit: 0 }, 2495),
    "¥2,495",
  );
});
