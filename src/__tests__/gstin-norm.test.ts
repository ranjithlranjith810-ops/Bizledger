// Focused tests for the GSTIN normalization + format validation shared by the
// onboarding wizard (client) and the server-side business creation service. The
// normalizer is what makes " 33-aaaaa 0000a 1z5 " and "33AAAAA0000A1Z5" the SAME
// value, which is the foundation of the duplicate-business protection.
//
// Run: npx tsx src/__tests__/gstin-norm.test.ts

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeGstinValue, validateGstin } from "../lib/validation";

describe("normalizeGstinValue", () => {
  it("trims surrounding whitespace", () => {
    assert.equal(normalizeGstinValue("  33AAAAA0000A1Z5  "), "33AAAAA0000A1Z5");
  });

  it("converts to uppercase", () => {
    assert.equal(normalizeGstinValue("33aaaaa0000a1z5"), "33AAAAA0000A1Z5");
  });

  it("removes accidental spaces", () => {
    assert.equal(normalizeGstinValue("33 AAAA A0000A1Z5"), "33AAAAA0000A1Z5");
  });

  it("removes accidental hyphens", () => {
    assert.equal(normalizeGstinValue("33-AAAAA-0000A1Z5"), "33AAAAA0000A1Z5");
  });

  it("removes both spaces and hyphens together", () => {
    assert.equal(normalizeGstinValue(" 33-aaaaa 0000A 1z5 "), "33AAAAA0000A1Z5");
  });

  it("treats an empty/whitespace-only input as no GSTIN (empty string)", () => {
    assert.equal(normalizeGstinValue(""), "");
    assert.equal(normalizeGstinValue("   "), "");
  });

  it("is stable/idempotent on an already-normalized value", () => {
    const v = "33AAAAA0000A1Z5";
    assert.equal(normalizeGstinValue(normalizeGstinValue(v)), v);
  });
});

describe("validateGstin on normalized values", () => {
  it("accepts a valid 15-char GSTIN with a known state code", () => {
    assert.equal(validateGstin().validate(normalizeGstinValue("33AAAAA0000A1Z5")), null);
  });

  it("rejects a too-short value after normalization", () => {
    const err = validateGstin().validate(normalizeGstinValue("33AAAA0000A1Z"));
    assert.notEqual(err, null);
    assert.match(err as string, /GSTIN/);
  });

  it("rejects non-alphanumeric characters after normalization", () => {
    assert.notEqual(validateGstin().validate(normalizeGstinValue("33AAAAA0000A1!5")), null);
  });

  it("rejects a value with an unknown state-code prefix", () => {
    assert.notEqual(validateGstin().validate(normalizeGstinValue("50AAAAA0000A1Z5")), null);
  });
});