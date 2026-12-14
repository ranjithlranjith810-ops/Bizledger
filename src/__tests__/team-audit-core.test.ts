// Focused unit + structural tests for the tenant/team security audit trail.
//
// These prove the properties that must hold regardless of database state:
//   * the shared credential sanitizer really strips secrets (and is the ONE rule
//     both audit trails use)
//   * metadata is SIZE-bounded, so a caller cannot bloat the trail
//   * the audit service exposes NO update/delete path
//   * every real team mutation writes its audit event INSIDE its transaction
//   * the raw invitation token can never reach an audit row
//   * no event type exists for a mutation the product does not have
//
// Run: npx tsx src/__tests__/team-audit-core.test.ts

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Module from "node:module";
import {
  sanitizeSnapshot,
  SENSITIVE_KEY_PATTERN,
  MAX_SANITIZE_DEPTH,
} from "../lib/audit/sanitize-audit-json";

// team-audit-service carries `import "server-only"` and pulls in Prisma; only its
// pure bounds helpers are exercised here, so neutralize the guard exactly as the
// sibling suite does.
const moduleInternals = Module as unknown as {
  _load: (request: string, ...rest: unknown[]) => unknown;
};
const originalLoad = moduleInternals._load;
moduleInternals._load = function patchedLoad(this: unknown, request: string, ...rest: unknown[]) {
  if (request === "server-only") return {};
  return originalLoad.call(this, request, ...rest);
} as typeof moduleInternals._load;

const readRepoFile = (relative: string) =>
  fs.readFileSync(path.resolve(process.cwd(), relative), "utf8");

/**
 * Extracts every call to `fnName` in `src` by matching parentheses, rather than by
 * regex. A regex cannot find these four sites reliably: the audit calls are
 * multi-line object literals whose bodies contain braces and parens, and a lazy
 * match would swallow the text between the first call and the first closing paren.
 */
function extractCalls(src: string, fnName: string): string[] {
  const calls: string[] = [];
  const needle = `${fnName}(`;
  let index = src.indexOf(needle);
  while (index !== -1) {
    const open = index + fnName.length;
    let depth = 0;
    let i = open;
    for (; i < src.length; i += 1) {
      const ch = src[i];
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    calls.push(src.slice(index, i + 1));
    index = src.indexOf(needle, i + 1);
  }
  return calls;
}

after(() => {
  moduleInternals._load = originalLoad;
});

describe("audit JSON sanitizer", () => {
  it("drops credential-like keys at the top level", () => {
    const out = sanitizeSnapshot({
      invitedRole: "MANAGER",
      token: "raw-secret",
      tokenHash: "a".repeat(64),
      password: "hunter2",
      apiKey: "k",
      authorization: "Bearer x",
      cookie: "session",
      privateKey: "pem",
      credential: "c",
      signature: "s",
      salt: "x",
    }) as Record<string, unknown>;
    assert.deepEqual(Object.keys(out), ["invitedRole"]);
  });

  it("drops credential-like keys nested in objects and arrays", () => {
    const out = sanitizeSnapshot({
      ok: 1,
      nested: { keep: true, token: "leak" },
      list: [{ sessionToken: "leak" }, { safe: "yes" }],
    }) as Record<string, unknown>;
    assert.equal(out.nested && (out.nested as Record<string, unknown>).keep, true);
    assert.equal("token" in ((out.nested as Record<string, unknown>) ?? {}), false);
    const list = out.list as Array<Record<string, unknown>>;
    assert.equal(Object.keys(list[0]!).length, 0);
    assert.equal(list[1]!.safe, "yes");
  });

  it("is case-insensitive on key names", () => {
    const out = sanitizeSnapshot({ TOKEN: "x", TokenHash: "y", sEcReT: "z", fine: 1 }) as Record<
      string,
      unknown
    >;
    assert.deepEqual(Object.keys(out), ["fine"]);
  });

  it("covers this schema's real secret columns", () => {
    // Account.accessToken / refreshToken / idToken / password, Verification.token,
    // Session.token are all named columns in prisma/schema.prisma. The rule must
    // catch each of them if such an object were ever passed in.
    for (const key of [
      "accessToken",
      "refreshToken",
      "idToken",
      "password",
      "token",
      "tokenHash",
      "sessionToken",
    ]) {
      assert.ok(SENSITIVE_KEY_PATTERN.test(key), `${key} must be treated as sensitive`);
      assert.equal("key" in (sanitizeSnapshot({ [key]: "v" }) as Record<string, unknown>), false);
    }
  });

  it("bounds nesting depth instead of recursing forever", () => {
    let deep: Record<string, unknown> = { end: true };
    for (let i = 0; i < MAX_SANITIZE_DEPTH + 10; i += 1) deep = { deeper: deep };
    // Must terminate and must not throw; beyond the depth bound it yields null.
    const out = sanitizeSnapshot(deep);
    assert.ok(out === null || typeof out === "object");
  });

  it("handles cyclic objects without hanging", () => {
    const cyclic: Record<string, unknown> = { safe: 1 };
    cyclic.self = cyclic;
    const out = sanitizeSnapshot(cyclic) as Record<string, unknown>;
    // Cut off by the depth bound rather than overflowing the stack.
    assert.notEqual(out, null);
  });

  it("returns null for null/undefined and drops non-JSON values", () => {
    assert.equal(sanitizeSnapshot(null), null);
    assert.equal(sanitizeSnapshot(undefined), null);
    assert.equal(sanitizeSnapshot(() => undefined), null);
    assert.equal(sanitizeSnapshot(Symbol("x")), null);
  });
});

describe("audit module surface", () => {
  const auditSrc = readRepoFile("src/lib/team/team-audit-service.ts");

  it("exposes no update or delete of audit rows", () => {
    assert.equal(/\.teamAuditLog\.(update|updateMany|delete|deleteMany|upsert)\s*\(/.test(auditSrc), false);
    // No exported symbol may be named like a mutator.
    assert.equal(/export\s+(async\s+)?function\s+\w*(update|delete|remove|purge|clear)\w*\s*\(/i.test(auditSrc), false);
  });

  it("only ever INSERTs", () => {
    const writes = auditSrc.match(/tx\.teamAuditLog\.\w+\s*\(/g) ?? [];
    assert.ok(writes.length > 0, "expected at least one audit write");
    for (const write of writes) assert.ok(write.includes("create"), `unexpected write: ${write}`);
  });

  it("has no parameter through which a caller could pass businessId or actorId", () => {
    // recordTeamAuditEvent takes (input, tx). The identity fields live on the input
    // interface, and the ONLY thing carrying them is `ctx` — the authorized result
    // of requireBusinessRole(). So the interface must not expose businessId,
    // actorUserId or actorRole as its own parameters.
    const iface = /export interface RecordTeamAuditEventInput \{([\s\S]*?)\n\}/.exec(auditSrc);
    assert.ok(iface, "RecordTeamAuditEventInput not found");
    const body = iface[1]!;
    assert.ok(/\bctx\s*:/.test(body), "must take the authorized ctx");
    for (const forbidden of ["businessId", "actorUserId", "actorRole"]) {
      assert.equal(
        new RegExp(`^\\s*${forbidden}\\s*[?:]`, "m").test(body),
        false,
        `must not accept ${forbidden} as a caller-supplied parameter`,
      );
    }
    // And the writer itself must read the tenant/actor off ctx, never off `input`.
    assert.ok(/businessId:\s*input\.ctx\.business\.id/.test(auditSrc));
    assert.ok(/actorUserId:\s*input\.ctx\.membership\.userId/.test(auditSrc));
  });

  it("the accept event derives tenant from the invitation row, not a raw id", () => {
    const fn = /export async function recordTeamInvitationAcceptedEvent\(([\s\S]*?)\n\): Promise/.exec(
      auditSrc,
    );
    assert.ok(fn, "recordTeamInvitationAcceptedEvent signature not found");
    const signature = fn[1]!;
    // It accepts the invitation object (which carries businessId), and no bare
    // businessId parameter that a caller could substitute.
    assert.ok(/invitation\s*:/.test(signature));
    assert.equal(/^\s*businessId\s*[?:]/m.test(signature), false, "must not accept a bare businessId");
    // The action itself is fixed inside the writer, so a call site cannot invent
    // an event type or omit the invariant fields.
    assert.ok(/action:\s*"TEAM_INVITATION_ACCEPTED"/.test(auditSrc));
    assert.ok(/businessId:\s*input\.invitation\.businessId/.test(auditSrc));
  });

  it("caps metadata size and rejects non-objects", () => {
    const bounds = /TEAM_AUDIT_MAX_METADATA_BYTES\s*=\s*(\d+)/.exec(auditSrc);
    assert.ok(bounds, "metadata byte cap constant not found");
    const cap = Number(bounds[1]);
    assert.ok(cap > 0 && cap <= 16384, `unexpected cap ${cap}`);
    assert.ok(/audit metadata must be an object/.test(auditSrc));
  });

  it("bounds the read page size and orders newest-first", () => {
    assert.ok(/TEAM_AUDIT_MAX_LIMIT\s*=\s*\d+/.test(auditSrc));
    assert.ok(/createdAt:\s*"desc"/.test(auditSrc), "must order newest first");
    assert.ok(/businessId:\s*ctx\.business\.id/.test(auditSrc), "must scope by the authorized id");
  });
});

describe("event types match real mutations only", () => {
  const schema = readRepoFile("prisma/schema.prisma");
  const enumBlock = /enum TeamAuditAction \{([\s\S]*?)\}/.exec(schema);

  it("TeamAuditAction exists with exactly the four supported actions", () => {
    assert.ok(enumBlock, "TeamAuditAction enum not found in schema");
    const values = (enumBlock[1]!.match(/TEAM_[A-Z_]+/g) ?? []).sort();
    assert.deepEqual(values, [
      "TEAM_INVITATION_ACCEPTED",
      "TEAM_INVITATION_CREATED",
      "TEAM_INVITATION_REVOKED",
      "TEAM_MEMBER_REMOVED",
    ]);
  });

  it("declares no event type for a mutation the application does not have", () => {
    // There is no member role-change, permission-change, member suspend or
    // ownership-transfer mutation in this codebase. An event type for one of those
    // would be a promise the audit trail cannot keep.
    for (const invented of [
      "TEAM_MEMBER_SUSPENDED",
      "TEAM_MEMBER_REACTIVATED",
      "TEAM_MEMBER_ROLE_CHANGED",
      "TEAM_MEMBER_PERMISSIONS_CHANGED",
      "TEAM_OWNER_CHANGED",
    ]) {
      assert.equal(values_in_schema(invented), false, `${invented} must not exist`);
    }
  });

  function values_in_schema(name: string) {
    return new RegExp(`\\b${name}\\b`).test(enumBlock?.[1] ?? "");
  }
});

describe("team mutation wiring", () => {
  const teamSrc = readRepoFile("src/lib/team/team-service.ts");
  const acceptSrc = readRepoFile("src/lib/team/team-invitation-service.ts");

  it("invites, member-removal and invitation-revocation each record exactly one event", () => {
    for (const action of [
      "TEAM_INVITATION_CREATED",
      "TEAM_MEMBER_REMOVED",
      "TEAM_INVITATION_REVOKED",
    ]) {
      const count = teamSrc.split(`action: "${action}"`).length - 1;
      assert.equal(count, 1, `${action} must be written exactly once (found ${count})`);
    }
  });

  it("acceptance records its event exactly once", () => {
    // The call site passes no action (the writer fixes it), so the invariant is one
    // call in the accept path and one hardcoded action in the writer.
    const calls = extractCalls(acceptSrc, "recordTeamInvitationAcceptedEvent");
    assert.equal(calls.length, 1, `expected exactly 1 accepted-event write (found ${calls.length})`);
    assert.equal(acceptSrc.split('"TEAM_INVITATION_ACCEPTED"').length - 1, 0);
  });

  it("every audit write is handed a transaction client, never the root client", () => {
    // A write on the root `prisma` would commit outside the mutation and could
    // leave an audit row describing a change that then rolled back.
    const calls = [
      ...extractCalls(teamSrc, "recordTeamAuditEvent"),
      ...extractCalls(acceptSrc, "recordTeamInvitationAcceptedEvent"),
    ];
    assert.equal(calls.length, 4, `expected 4 audit write sites (found ${calls.length})`);
    for (const call of calls) {
      // Last argument must be the transaction client. Compare against the call's
      // INTERIOR (between the outermost parens) with the trailing comma removed —
      // otherwise that trailing comma is the final comma and everything after it is
      // just whitespace.
      const trimmed = call.trim();
      const interior = trimmed
        .slice(trimmed.indexOf("(") + 1, -1)
        .replace(/,\s*$/, "");
      const lastArg = interior.slice(interior.lastIndexOf(",") + 1).trim();
      assert.equal(lastArg, "tx", `audit write must pass tx as its last argument, got "${lastArg}"`);
    }
  });

  it("no audit write ever forwards the raw token or its hash", () => {
    // The call sites may only forward ids, roles, counts and booleans. A token
    // reaching metadata would turn the trail into a credential store.
    const calls = [
      ...extractCalls(teamSrc, "recordTeamAuditEvent"),
      ...extractCalls(acceptSrc, "recordTeamInvitationAcceptedEvent"),
    ];
    assert.equal(calls.length, 4);
    for (const call of calls) {
      assert.equal(/\btoken\b/i.test(call), false, `audit call references a token: ${call.slice(0, 160)}`);
      assert.equal(/tokenHash/.test(call), false, "audit call references a token hash");
    }
  });

  it("still forbids the invitation placeholder-User regression", () => {
    // Pre-existing invariant from the invitation work; the audit change must not
    // have reintroduced a user mint during invite.
    assert.ok(/NO placeholder/i.test(teamSrc));
  });
});

describe("audit read route", () => {
  const routeSrc = readRepoFile("src/app/api/team/audit/route.ts");

  it("refuses every mutating verb", () => {
    for (const verb of ["POST", "PATCH", "PUT", "DELETE"]) {
      assert.ok(new RegExp(`export async function ${verb}\\(`).test(routeSrc), `${verb} must be refused`);
      assert.ok(
        new RegExp(`export async function ${verb}\\(\\)[\\s\\S]{0,120}405`).test(routeSrc),
        `${verb} must answer 405`,
      );
    }
  });

  it("reads the businessId from the query string but scopes by the authorized id", () => {
    assert.ok(/nextUrl\.searchParams/.test(routeSrc), "must read the query string");
    assert.ok(/\.get\("businessId"\)/.test(routeSrc), "must read businessId from the query");
    const serviceSrc = readRepoFile("src/lib/team/team-audit-service.ts");
    assert.ok(/businessId:\s*ctx\.business\.id/.test(serviceSrc));
    assert.ok(/requireBusinessRole\([^)]*\["OWNER",\s*"ADMIN"\]/.test(serviceSrc));
  });
});