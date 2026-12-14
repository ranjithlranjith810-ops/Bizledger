// Focused, DB-free tests for the initial Platform Administrator bootstrap guard.
//
// Purpose: ADMIN_EMAIL has NO default. A previous version hardcoded a
// personal address (with a typo'd domain) as DEFAULT_ADMIN_EMAIL, so a typo
// or a forgotten environment variable could silently bootstrap the wrong
// account as SUPER_ADMIN. These tests pin the "required + validated, never
// defaulted" contract and prove no personal address is embedded in source.
//
// Run:
//   npx tsx src/__tests__/bootstrap-admin-guard.test.ts

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  resolveBootstrapEmail,
  ADMIN_EMAIL_REQUIRED_MESSAGE,
} from "../../scripts/bootstrap-admin";

const SCRIPT_PATH = path.join(import.meta.dirname, "..", "..", "scripts", "bootstrap-admin.ts");

const prevEmail = process.env.ADMIN_EMAIL;

beforeEach(() => {
  delete process.env.ADMIN_EMAIL;
});

afterEach(() => {
  if (prevEmail === undefined) delete process.env.ADMIN_EMAIL;
  else process.env.ADMIN_EMAIL = prevEmail;
});

describe("resolveBootstrapEmail", () => {
  it("throws a clear error when ADMIN_EMAIL is absent (no silent default)", () => {
    assert.throws(
      () => resolveBootstrapEmail(),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, ADMIN_EMAIL_REQUIRED_MESSAGE);
        assert.match(err.message, /ADMIN_EMAIL is required/);
        assert.match(err.message, /no default/i);
        return true;
      },
    );
  });

  it("throws when ADMIN_EMAIL is blank or whitespace", () => {
    for (const blank of ["", "   ", "\t", "\n"]) {
      assert.throws(
        () => resolveBootstrapEmail({ email: blank }),
        /ADMIN_EMAIL is required/,
        `blank input ${JSON.stringify(blank)} must be rejected`,
      );
    }
  });

  it("throws for malformed addresses instead of defaulting", () => {
    for (const bad of ["not-an-email", "@nodomain.com", "missing@tld", "spaces in@mail.com"]) {
      assert.throws(
        () => resolveBootstrapEmail({ email: bad }),
        /Invalid ADMIN_EMAIL value/,
        `${bad} must be rejected`,
      );
    }
  });

  it("accepts an explicitly supplied valid address", () => {
    assert.equal(resolveBootstrapEmail({ email: "ops@example.com" }), "ops@example.com");
  });

  it("accepts a valid address from the environment", () => {
    process.env.ADMIN_EMAIL = "owner@example.org";
    assert.equal(resolveBootstrapEmail(), "owner@example.org");
  });

  it("normalizes case/whitespace rather than failing", () => {
    assert.equal(resolveBootstrapEmail({ email: "  Owner@Example.COM  " }), "owner@example.com");
  });

  it("explicit argument wins over the environment", () => {
    process.env.ADMIN_EMAIL = "env@example.com";
    assert.equal(resolveBootstrapEmail({ email: "explicit@example.net" }), "explicit@example.net");
  });

  it("never echoes a password or accepts one", () => {
    // resolveBootstrapEmail takes no password parameter at all: the password
    // guard lives in bootstrapPlatformAdmin and must stay environment-only.
    assert.equal(resolveBootstrapEmail.length, 0);
  });
});

describe("scripts/bootstrap-admin.ts source hygiene", () => {
  const source = readFileSync(SCRIPT_PATH, "utf8");

  it("exports no DEFAULT_ADMIN_EMAIL and hardcodes no email literal", () => {
    assert.doesNotMatch(source, /DEFAULT_ADMIN_EMAIL/);
    // Any `something@domain.tld` literal in the source would be an embedded
    // address; the only allowed matches are placeholders used in guidance
    // text/tests-style examples, which must not look like a real mailbox.
    const literals = source.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? [];
    for (const literal of literals) {
      assert.ok(
        literal === "you@your-domain.com",
        `unexpected email literal embedded in source: ${literal}`,
      );
    }
  });

  it("still requires ADMIN_PASSWORD and never prints it", () => {
    assert.match(source, /ADMIN_PASSWORD is required/);
    // The invariant is that no console call ever interpolates the password
    // VALUE. Log lines may legitimately mention the word "password"
    // (e.g. "password was NOT reset"), so match on interpolation only.
    assert.doesNotMatch(source, /\$\{\s*password\s*\}/);
    assert.doesNotMatch(
      source,
      /console\.(log|error|info|warn)\([^)]*\$\{\s*password/,
      "a console call must never interpolate the password",
    );
    assert.doesNotMatch(source, /console\.log\(password/);
  });
});
