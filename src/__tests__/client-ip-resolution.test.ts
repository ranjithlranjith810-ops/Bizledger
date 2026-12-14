// Client-IP trust tests for the app rate limiter.
//
//   npx tsx --test-reporter=tap src/__tests__/client-ip-resolution.test.ts
//
// Entirely pure and DB-free: no server, no database, no live request, no rate
// limit is actually consumed.
//
// The invariant under test is the one the old code violated:
//
//   "An external client cannot choose an arbitrary rate-limit identity by
//    supplying X-Forwarded-For."
//
// The old implementation returned `forwarded.split(",")[0]`. Because every
// standard reverse proxy APPENDS the real connecting address to the client's
// own header, that first token is attacker-controlled in BOTH topologies:
// direct exposure (no proxy at all) and behind a well-behaved proxy.
//
// This suite also pins our resolver to Better Auth's own implementation. If
// better-auth ever changes its chain-walking semantics, the differential test
// fails loudly instead of the two limiters silently drifting apart.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  getIpFromHeader,
  getClientIpFromRequest,
  normalizeIp,
  parseCidr,
  isValidIp,
} from "../lib/auth/client-ip";
import { parseTrustedProxies, resolveIpAddressConfig } from "../lib/auth/trust-config";

const SRC = path.join(import.meta.dirname, "..");

function req(headers: Record<string, string>): Request {
  return new Request("http://localhost/api/team/invite", { headers });
}

/** The exact config production would hand BOTH limiters. */
const PROD_UNCONFIGURED = resolveIpAddressConfig("production", undefined);
const PROD_ONE_PROXY = resolveIpAddressConfig("production", "10.0.0.4");
const DEV = resolveIpAddressConfig("development", undefined);

// ---------------------------------------------------------------------------
// 1. No forwarded header -> safe fallback (never a client-supplied value).
// ---------------------------------------------------------------------------

test("no forwarded header yields no trustworthy IP (caller must share a bucket)", () => {
  assert.equal(getClientIpFromRequest(req({}), PROD_ONE_PROXY), null);
  assert.equal(getClientIpFromRequest(req({}), PROD_UNCONFIGURED), null);
});

// ---------------------------------------------------------------------------
// 2. Untrusted client-supplied X-Forwarded-For cannot select an arbitrary identity.
//    This is the regression that the original finding described.
// ---------------------------------------------------------------------------

test("production with NO declared proxy refuses every forwarded header", () => {
  // PROD_UNCONCONFIGURED is { ipAddressHeaders: [] } - the header is not read.
  assert.deepEqual(PROD_UNCONFIGURED, { ipAddressHeaders: [] });
  for (const forged of ["9.9.9.9", "1.1.1.1", "9.9.9.9, 8.8.8.8", "not-an-ip"]) {
    assert.equal(
      getClientIpFromRequest(req({ "x-forwarded-for": forged }), PROD_UNCONFIGURED),
      null,
      `a forged header (${forged}) must not produce an identity`,
    );
  }
});

test("rotating a forged header cannot produce rotating identities", () => {
  // The original bypass, restated as an assertion. Each forged value used to
  // yield a distinct rate-limit bucket.
  const forged = ["203.0.113.9", "203.0.113.10", "203.0.113.11", "198.51.100.1"];
  const resolved = new Set(
    forged.map((h) => String(getClientIpFromRequest(req({ "x-forwarded-for": h }), PROD_UNCONFIGURED))),
  );
  assert.equal(resolved.size, 1, "forged headers must collapse to one shared identity");
  assert.equal([...resolved][0], "null");
});

test("behind a correct appending proxy the REAL client IP wins, not the forged prefix", () => {
  // nginx $proxy_add_x_forwarded_for / ALB behaviour: the client sends its own
  // token, the proxy appends the true peer. The old code took hop[0] (forged).
  const hops = ["198.51.100.7", "198.51.100.8", "198.51.100.9"];
  const resolved = new Set<string>();
  for (const hop of hops) {
    resolved.add(String(getClientIpFromRequest(
      req({ "x-forwarded-for": `${hop}, 203.0.113.9` }),
      PROD_ONE_PROXY,
    )));
  }
  assert.equal(resolved.size, 1, "all three forged requests must share ONE bucket");
  assert.equal([...resolved][0], "203.0.113.9", "the appended real peer must be the identity");
});

// ---------------------------------------------------------------------------
// 3. Trusted proxy + valid forwarded chain -> real client IP resolved correctly.
// ---------------------------------------------------------------------------

test("a trusted proxy hop is stripped and the first untrusted hop is returned", () => {
  assert.equal(
    getIpFromHeader("203.0.113.9, 10.0.0.4", { trustedProxies: ["10.0.0.4"] }),
    "203.0.113.9",
  );
  assert.equal(
    getIpFromHeader("9.9.9.9, 8.8.8.8, 10.0.0.4", { trustedProxies: ["10.0.0.4"] }),
    "8.8.8.8",
    "only the hop directly left of the trusted proxy is trusted",
  );
});

test("multiple trusted proxy hops are all stripped", () => {
  const config = { trustedProxies: ["10.0.0.4", "10.0.0.5"] };
  assert.equal(getIpFromHeader("203.0.113.9, 10.0.0.5, 10.0.0.4", config), "203.0.113.9");
  assert.equal(getIpFromHeader("9.9.9.9, 8.8.8.8, 10.0.0.5, 10.0.0.4", config), "8.8.8.8");
});

test("a chain of nothing but trusted proxies has no client IP", () => {
  assert.equal(getIpFromHeader("10.0.0.4, 10.0.0.5", { trustedProxies: ["10.0.0.4", "10.0.0.5"] }), null);
});

test("CIDR entries in TRUSTED_PROXIES are honoured", () => {
  const config = { trustedProxies: ["192.0.2.0/24"] };
  assert.equal(getIpFromHeader("203.0.113.9, 192.0.2.10", config), "203.0.113.9");
  // A neighbouring address outside the network is NOT a trusted proxy.
  assert.equal(getIpFromHeader("203.0.113.9, 198.51.100.7", config), "198.51.100.7");
});

test("an invalid TRUSTED_PROXIES entry is ignored, never a wildcard", () => {
  const config = { trustedProxies: ["not-an-ip", "10.0.0.0/99"] };
  // Both entries fail to parse, so no trust anchor remains -> single-value only.
  assert.equal(getIpFromHeader("203.0.113.9", config), "203.0.113.9");
  assert.equal(getIpFromHeader("1.1.1.1, 2.2.2.2", config), null);
  assert.equal(parseCidr("10.0.0.0/99"), null);
  assert.equal(parseCidr("nonsense"), null);
});

// ---------------------------------------------------------------------------
// 4. Without a trust anchor, only a single-value header is believed.
// ---------------------------------------------------------------------------

test("without trusted proxies a multi-value chain is refused, not guessed", () => {
  assert.equal(getIpFromHeader("1.1.1.1, 2.2.2.2", DEV), null);
  assert.equal(getIpFromHeader("203.0.113.9", DEV), "203.0.113.9");
});

// ---------------------------------------------------------------------------
// 5 & 6. Malformed / empty headers -> safe fallback.
// ---------------------------------------------------------------------------

test("malformed and empty headers resolve to no identity", () => {
  for (const bad of ["", "   ", "not-an-ip", "<script>alert(1)</script>", "999.999.999.999", ",,,"]) {
    assert.equal(getIpFromHeader(bad, PROD_ONE_PROXY), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test("a malformed hop inside a chain aborts resolution rather than guessing", () => {
  assert.equal(getIpFromHeader("garbage, 10.0.0.4", { trustedProxies: ["10.0.0.4"] }), null);
  assert.equal(getIpFromHeader("203.0.113.9, garbage", { trustedProxies: ["10.0.0.4"] }), null);
});

test("an empty header string on the request resolves to no identity", () => {
  assert.equal(getClientIpFromRequest(req({ "x-forwarded-for": "" }), PROD_ONE_PROXY), null);
});

test("arbitrary non-IP strings can no longer become bucket keys", () => {
  // Unbounded key cardinality was a secondary effect of the old bug: every
  // distinct junk string inserted a new rate_limit row.
  const junk = new Set(
    ["<script>", "'; DROP TABLE", "a".repeat(500), "café", "%%%"].map(
      (h) => String(getClientIpFromRequest(req({ "x-forwarded-for": h }), DEV)),
    ),
  );
  assert.equal(junk.size, 1);
  assert.equal([...junk][0], "null");
});

// ---------------------------------------------------------------------------
// 7 & 8. IPv4 and IPv6.
// ---------------------------------------------------------------------------

test("IPv4 addresses resolve and normalize", () => {
  assert.equal(getIpFromHeader("203.0.113.9", DEV), "203.0.113.9");
  assert.equal(normalizeIp("203.0.113.9"), "203.0.113.9");
  assert.equal(isValidIp("203.0.113.9"), true);
});

test("IPv6 addresses resolve and are bucketed by their /64 prefix", () => {
  assert.equal(getIpFromHeader("2001:db8::1", DEV), "2001:0db8:0000:0000:0000:0000:0000:0000");
  // Same /64 -> same bucket, so one client cannot rotate buckets inside its prefix.
  assert.equal(normalizeIp("2001:db8::1"), normalizeIp("2001:db8::dead:beef"));
  // Different /64 -> different bucket.
  assert.notEqual(normalizeIp("2001:db8::1"), normalizeIp("2001:db9::1"));
});

test("an IPv4-mapped IPv6 address collapses to its IPv4 form", () => {
  assert.equal(normalizeIp("::ffff:192.0.2.1"), "192.0.2.1");
  assert.equal(getIpFromHeader("::ffff:192.0.2.1", DEV), "192.0.2.1");
});

test("a trusted IPv6 proxy hop is stripped", () => {
  assert.equal(
    getIpFromHeader("2001:db8::1, 2001:db8:ffff::4", { trustedProxies: ["2001:db8:ffff::4"] }),
    "2001:0db8:0000:0000:0000:0000:0000:0000",
  );
});

// ---------------------------------------------------------------------------
// 9 & 10. Bucket stability / separation.
// ---------------------------------------------------------------------------

test("the same real client keeps a stable identity across requests", () => {
  const config = PROD_ONE_PROXY;
  const a = getClientIpFromRequest(req({ "x-forwarded-for": "203.0.113.9, 10.0.0.4" }), config);
  const b = getClientIpFromRequest(req({ "x-forwarded-for": "203.0.113.9, 10.0.0.4" }), config);
  assert.equal(a, b);
  assert.equal(a, "203.0.113.9");
});

test("different real clients get different identities", () => {
  const config = PROD_ONE_PROXY;
  const one = getClientIpFromRequest(req({ "x-forwarded-for": "203.0.113.9, 10.0.0.4" }), config);
  const two = getClientIpFromRequest(req({ "x-forwarded-for": "198.51.100.7, 10.0.0.4" }), config);
  assert.notEqual(one, two);
});

// ---------------------------------------------------------------------------
// 11-14. Every bucket still routes through the same limiter.
// ---------------------------------------------------------------------------

test("all rate-limited routes share this one resolver (no per-route copies)", () => {
  const src = readFileSync(path.join(SRC, "lib", "rate-limit.ts"), "utf8");
  assert.match(src, /getClientIpFromRequest\(request, config\)/);
  // The vulnerable pattern must not come back.
  assert.doesNotMatch(src, /split\(","\)\[0\]/);
  assert.doesNotMatch(src, /headers\.get\("x-forwarded-for"\)/);
});

test("the limiter's trust decision is the SAME function Better Auth uses", () => {
  const rateLimit = readFileSync(path.join(SRC, "lib", "rate-limit.ts"), "utf8");
  const auth = readFileSync(path.join(SRC, "lib", "auth.ts"), "utf8");
  assert.match(rateLimit, /resolveIpAddressConfig\(/);
  assert.match(auth, /resolveIpAddressConfig\(/);
  // Both must read the same environment variable, so there is one definition.
  assert.match(rateLimit, /process\.env\.TRUSTED_PROXIES/);
  assert.match(auth, /process\.env\.TRUSTED_PROXIES/);
});

test("the shared bucket fallback is never a client-supplied value", () => {
  const src = readFileSync(path.join(SRC, "lib", "rate-limit.ts"), "utf8");
  // Scope to getClientIp only: the module's other returns (responses, decision
  // objects) are unrelated to the identity question.
  const body = src.match(/export function getClientIp\([\s\S]*?\n\}/)?.[0];
  assert.ok(body, "getClientIp not found in rate-limit.ts");
  const returns = [...body.matchAll(/return ([^;]+);/g)].map((m) => (m[1] ?? "").trim());
  assert.deepEqual(returns, ["resolved", 'process.env.NODE_ENV === "development" ? "dev-local" : "unknown"']);
  // The forwarded header must only ever be read through the shared resolver.
  assert.doesNotMatch(body, /x-forwarded-for/);
});

// ---------------------------------------------------------------------------
// 15 & 16. Better Auth parity + no header can bypass.
// ---------------------------------------------------------------------------

test("Better Auth behaviour is not weakened (its config path is untouched)", () => {
  const auth = readFileSync(path.join(SRC, "lib", "auth.ts"), "utf8");
  assert.match(auth, /ipAddress: resolveIpAddressConfig\(/);
  assert.match(auth, /rateLimit: \{/);
  assert.match(auth, /storage: "database"/);
  assert.match(auth, /"\/sign-in\/email": \{ window: 60, max: 10 \}/);
  // We must not have relaxed the production posture to fix our own limiter.
  const trust = readFileSync(path.join(SRC, "lib", "auth", "trust-config.ts"), "utf8");
  assert.match(trust, /return \{ ipAddressHeaders: \[\] \}/);
});

test("parseTrustedProxies still rejects blank input", () => {
  assert.deepEqual(parseTrustedProxies(undefined), []);
  assert.deepEqual(parseTrustedProxies(""), []);
  assert.deepEqual(parseTrustedProxies(" , , "), []);
  assert.deepEqual(parseTrustedProxies("10.0.0.4, 192.0.2.0/24"), ["10.0.0.4", "192.0.2.0/24"]);
});

// ---------------------------------------------------------------------------
// Differential test against Better Auth's real implementation.
// ---------------------------------------------------------------------------

test("our resolver agrees with @better-auth/core getIPFromHeader on every case", async () => {
  const mod = (await import("@better-auth/core/utils/ip")) as {
    getIPFromHeader: (v: string, o?: unknown) => string | null;
  };
  const reference = mod.getIPFromHeader;
  assert.equal(
    typeof reference,
    "function",
    "@better-auth/core/utils/ip is unavailable; cannot pin parity",
  );

  const configs: Array<Parameters<typeof getIpFromHeader>[1]> = [
    {},
    DEV,
    { trustedProxies: ["10.0.0.4"] },
    { trustedProxies: ["10.0.0.4", "10.0.0.5"] },
    { trustedProxies: ["192.0.2.0/24"] },
    { trustedProxies: ["2001:db8:ffff::4"] },
    { trustedProxies: ["not-an-ip"] },
  ];
  const headers = [
    "",
    "   ",
    "203.0.113.9",
    "203.0.113.9, 10.0.0.4",
    "9.9.9.9, 8.8.8.8, 10.0.0.4",
    "10.0.0.4",
    "10.0.0.4, 10.0.0.5",
    "203.0.113.9, 192.0.2.10",
    "not-an-ip",
    "not-an-ip, 10.0.0.4",
    "203.0.113.9, garbage",
    "2001:db8::1",
    "2001:db8::1, 10.0.0.4",
    "2001:db8:ffff::4, 2001:db8::1",
    "::ffff:192.0.2.1",
    "999.999.999.999",
    ",,,",
  ];

  let compared = 0;
  for (const config of configs) {
    for (const header of headers) {
      const mine = getIpFromHeader(header, config);
      const theirsValue = reference(header, config) as string | null;
      assert.equal(
        mine,
        theirsValue,
        `resolver drift for header=${JSON.stringify(header)} config=${JSON.stringify(config)}`,
      );
      compared++;
    }
  }
  assert.ok(compared >= 100, `expected a broad differential sweep, only ran ${compared}`);
});