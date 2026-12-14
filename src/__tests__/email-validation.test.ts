// Focused tests for the shared email validation used by signup/login (client
// forms + contexts) and the server-side Better Auth boundary before-hook.
//
// Run: npm run test:email   (tsx src/__tests__/email-validation.test.ts)

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeEmail,
  isValidEmail,
  EMAIL_INVALID_MESSAGE,
  EMAIL_PATTERN,
} from "../lib/auth/email-validation";

describe("isValidEmail", () => {
  it("accepts a valid Gmail address", () => {
    assert.equal(isValidEmail("user@gmail.com"), true);
  });

  it("accepts valid company/custom domains", () => {
    assert.equal(isValidEmail("finance@company.co.in"), true);
    assert.equal(isValidEmail("lead@acme-corp.in"), true);
    assert.equal(isValidEmail("hello@business-site.com"), true);
  });

  it("accepts common providers without restriction (Outlook, Yahoo)", () => {
    assert.equal(isValidEmail("user@outlook.com"), true);
    assert.equal(isValidEmail("user@yahoo.co.in"), true);
  });

  it("does not restrict to Gmail", () => {
    assert.equal(isValidEmail("anyone@example.org"), true);
  });

  it("accepts uppercased email via normalization", () => {
    assert.equal(isValidEmail("User@Example.COM"), true);
  });

  it("accepts leading/trailing whitespace via normalization", () => {
    assert.equal(isValidEmail("  user@gmail.com  "), true);
  });

  it("accepts whitespace + uppercase combined", () => {
    assert.equal(isValidEmail("  USER@GMAIL.COM  "), true);
  });

  it("rejects email missing the @", () => {
    assert.equal(isValidEmail("usergmail.com"), false);
  });

  it("rejects email missing the domain", () => {
    assert.equal(isValidEmail("user@"), false);
  });

  it("rejects email missing the TLD", () => {
    assert.equal(isValidEmail("user@gmail"), false);
  });

  it("rejects email with whitespace inside", () => {
    assert.equal(isValidEmail("user @gmail.com"), false);
  });

  it("rejects an empty email", () => {
    assert.equal(isValidEmail(""), false);
  });

  it("rejects a whitespace-only email", () => {
    assert.equal(isValidEmail("   "), false);
  });

  it("rejects a malformed email with an empty local part", () => {
    assert.equal(isValidEmail("@gmail.com"), false);
  });

  it("rejects consecutive dots in the local part", () => {
    assert.equal(isValidEmail("user..name@gmail.com"), false);
  });
});

describe("normalizeEmail", () => {
  it("trims surrounding whitespace", () => {
    assert.equal(normalizeEmail("  user@gmail.com "), "user@gmail.com");
  });

  it("lowercases the whole address", () => {
    assert.equal(normalizeEmail("USER@Example.COM"), "user@example.com");
  });
});

describe("contract", () => {
  it("uses the practical format pattern", () => {
    assert.ok(EMAIL_PATTERN instanceof RegExp);
    assert.equal(EMAIL_PATTERN.test("user@gmail.com"), true);
  });

  it("surfaces the exact client error message", () => {
    assert.equal(EMAIL_INVALID_MESSAGE, "Please enter a valid email address.");
  });
});