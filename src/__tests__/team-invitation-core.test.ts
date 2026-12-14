// Focused unit tests for the team-invitation primitives that must hold
// regardless of database state:
//
//   src/lib/team/invitation-token.ts  256-bit token, SHA-256 at rest, TTL, compare
//   src/lib/auth/mail.ts              the Resend payload an invitee actually gets
//   src/lib/auth/safe-redirect.ts     the post-auth `?next=` guard
//
// Plus structural pins on the two service modules: the placeholder-User creation
// that made the invitation lifecycle impossible must not come back, and the raw
// token must never reach a database write or a log.
//
// Run: npx tsx src/__tests__/team-invitation-core.test.ts

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Module from "node:module";
import {
  TEAM_INVITATION_TTL_DAYS,
  buildInvitationUrl,
  hashInvitationToken,
  invitationExpiry,
  isInvitationExpired,
  isWellFormedToken,
  issueInvitationToken,
  tokenHashMatches,
} from "../lib/team/invitation-token";
import { postAuthRedirect, safeInternalRedirect } from "../lib/auth/safe-redirect";

// `src/lib/auth/mail.ts` and the api-error module carry Next's
// `import "server-only"` guard, which throws under plain node (tsx) because there
// is no React Server Component runtime. Everything exercised below is pure, so
// neutralize just that guard.
const moduleInternals = Module as unknown as {
  _load: (request: string, ...rest: unknown[]) => unknown;
};
const originalLoad = moduleInternals._load;
moduleInternals._load = function patchedLoad(this: unknown, request: string, ...rest: unknown[]) {
  if (request === "server-only") return {};
  return originalLoad.call(this, request, ...rest);
} as typeof moduleInternals._load;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const mail = require("../lib/auth/mail") as typeof import("../lib/auth/mail");

const ORIGINAL_BASE_URL = process.env.BETTER_AUTH_URL;
const ORIGINAL_RESEND_KEY = process.env.RESEND_API_KEY;
const ORIGINAL_MAIL_FROM = process.env.MAIL_FROM;

const readRepoFile = (relative: string) =>
  fs.readFileSync(path.resolve(process.cwd(), relative), "utf8");

after(() => {
  moduleInternals._load = originalLoad;
  const restore = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  restore("BETTER_AUTH_URL", ORIGINAL_BASE_URL);
  restore("RESEND_API_KEY", ORIGINAL_RESEND_KEY);
  restore("MAIL_FROM", ORIGINAL_MAIL_FROM);
});

describe("invitation token: entropy and encoding", () => {
  it("issues 256-bit base64url tokens", () => {
    const { raw } = issueInvitationToken();
    // 32 random bytes -> 43 base64url characters, no padding.
    assert.equal(raw.length, 43);
    assert.match(raw, /^[A-Za-z0-9_-]+$/);
  });

  it("never repeats a token across many draws", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 5000; i += 1) seen.add(issueInvitationToken().raw);
    assert.equal(seen.size, 5000);
  });

  it("is not derived from the invitation id, business, or email", () => {
    // Two issues for the same conceptual invitation must differ; a predictable
    // derivation (hash of email+business, sequential id) would collide.
    const a = issueInvitationToken();
    const b = issueInvitationToken();
    assert.notEqual(a.raw, b.raw);
    assert.notEqual(a.tokenHash, b.tokenHash);
  });
});

describe("invitation token: hash at rest", () => {
  it("stores a 64-character hex SHA-256 digest", () => {
    const { raw, tokenHash } = issueInvitationToken();
    assert.match(tokenHash, /^[0-9a-f]{64}$/);
    assert.equal(tokenHash, hashInvitationToken(raw));
  });

  it("never stores or returns the raw token as the digest", () => {
    const { raw, tokenHash } = issueInvitationToken();
    assert.notEqual(tokenHash, raw);
    assert.ok(!tokenHash.includes(raw));
  });

  it("is deterministic for the same input", () => {
    const raw = "a".repeat(43);
    assert.equal(hashInvitationToken(raw), hashInvitationToken(raw));
  });

  it("separates inputs by full digest (no truncation collision)", () => {
    const a = issueInvitationToken();
    const b = issueInvitationToken();
    assert.notEqual(a.tokenHash.slice(0, 32), b.tokenHash.slice(0, 32));
  });
});

describe("invitation token: comparison", () => {
  it("accepts the matching token and rejects everything else", () => {
    const { raw, tokenHash } = issueInvitationToken();
    assert.equal(tokenHashMatches(raw, tokenHash), true);
    assert.equal(tokenHashMatches(`${raw}x`, tokenHash), false);
    assert.equal(tokenHashMatches(raw.slice(0, -1), tokenHash), false);
    assert.equal(tokenHashMatches(issueInvitationToken().raw, tokenHash), false);
  });

  it("rejects a mismatched-length digest without throwing", () => {
    const { raw } = issueInvitationToken();
    assert.equal(tokenHashMatches(raw, "deadbeef"), false);
    assert.equal(tokenHashMatches(raw, ""), false);
  });
});

describe("invitation token: shape validation", () => {
  it("rejects anything that cannot be a real token", () => {
    assert.equal(isWellFormedToken(undefined), false);
    assert.equal(isWellFormedToken(null), false);
    assert.equal(isWellFormedToken(12345), false);
    assert.equal(isWellFormedToken({}), false);
    assert.equal(isWellFormedToken(""), false);
    assert.equal(isWellFormedToken("short"), false);
    assert.equal(isWellFormedToken("a".repeat(129)), false);
  });

  it("accepts a real issued token", () => {
    assert.equal(isWellFormedToken(issueInvitationToken().raw), true);
  });
});

describe("invitation expiry", () => {
  it("expires after the documented window", () => {
    const now = new Date("2026-01-01T00:00:00.000Z");
    const expiresAt = invitationExpiry(now);
    const days = (expiresAt.getTime() - now.getTime()) / (24 * 60 * 60 * 1000);
    assert.equal(days, TEAM_INVITATION_TTL_DAYS);
    assert.equal(TEAM_INVITATION_TTL_DAYS, 7);
  });

  it("treats the expiry instant itself as expired (inclusive boundary)", () => {
    const at = new Date("2026-01-08T00:00:00.000Z");
    assert.equal(isInvitationExpired(at, new Date(at.getTime() - 1)), false);
    assert.equal(isInvitationExpired(at, at), true);
    assert.equal(isInvitationExpired(at, new Date(at.getTime() + 1)), true);
  });
});

describe("invitation URL", () => {
  it("targets the app accept page against BETTER_AUTH_URL", () => {
    process.env.BETTER_AUTH_URL = "https://app.bizledger.test";
    const { raw } = issueInvitationToken();
    const url = buildInvitationUrl(raw);
    assert.ok(url.startsWith("https://app.bizledger.test/team/invitations/accept?token="));
    assert.ok(url.endsWith(encodeURIComponent(raw)));
  });

  it("falls back to a relative path when no origin is configured", () => {
    delete process.env.BETTER_AUTH_URL;
    const { raw } = issueInvitationToken();
    assert.ok(buildInvitationUrl(raw).startsWith("/team/invitations/accept?token="));
  });

  it("percent-encodes the token so it cannot break out of the query", () => {
    process.env.BETTER_AUTH_URL = "https://app.bizledger.test";
    const hostile = "a&b=c#d/e?f";
    const url = buildInvitationUrl(hostile);
    assert.ok(!url.includes("#d"));
    assert.ok(url.includes(encodeURIComponent(hostile)));
  });
});

describe("post-auth redirect guard", () => {
  it("accepts same-origin relative paths", () => {
    assert.equal(safeInternalRedirect("/team"), "/team");
    assert.equal(
      safeInternalRedirect("/team/invitations/accept?token=abc"),
      "/team/invitations/accept?token=abc",
    );
    assert.equal(safeInternalRedirect("  /team  "), "/team");
  });

  it("rejects every open-redirect shape", () => {
    for (const hostile of [
      "https://evil.example",
      "http://evil.example",
      "//evil.example",
      "/\\evil.example",
      "javascript:alert(1)",
      "team",
      "",
      null,
      undefined,
      42,
      { href: "/x" },
      "/team\nSet-Cookie: x=1",
    ]) {
      assert.equal(safeInternalRedirect(hostile), null, `should reject ${JSON.stringify(hostile)}`);
    }
  });

  it("defaults to the app root", () => {
    assert.equal(postAuthRedirect("/team"), "/team");
    assert.equal(postAuthRedirect("//evil.example"), "/");
    assert.equal(postAuthRedirect(undefined), "/");
  });
});

describe("invitation email", () => {
  const invitation = {
    to: "invitee@example.test",
    inviterName: "Priya Owner",
    businessName: "Acme & Co <Pvt>",
    roleLabel: "Accountant",
    acceptUrl: "https://app.bizledger.test/team/invitations/accept?token=abc123",
    expiresInDays: TEAM_INVITATION_TTL_DAYS,
  };

  before(() => {
    mail.resetMailWarningForTests();
  });

  it("names the business, the inviter, the role, and the window", () => {
    const message = mail.buildTeamInvitationMessage(invitation);
    assert.equal(message.to, invitation.to);
    assert.ok(message.subject.includes("Acme & Co <Pvt>"));
    assert.ok(message.subject.includes("Priya Owner"));
    assert.ok(message.text.includes(invitation.acceptUrl));
    assert.ok(message.text.includes("Accountant"));
    assert.ok(message.text.includes("expires in 7 days"));
    assert.ok(message.text.includes("can only be used once"));
    assert.ok(message.html.includes(encodeURI(invitation.acceptUrl)));
  });

  it("tells a brand-new recipient to register first, and grants nothing implicitly", () => {
    const message = mail.buildTeamInvitationMessage(invitation);
    assert.ok(message.text.includes("do not have a BizLedger account yet"));
    assert.ok(message.text.includes("no access is granted until you accept"));
  });

  it("HTML-escapes interpolated values so a business name cannot inject markup", () => {
    const message = mail.buildTeamInvitationMessage({
      ...invitation,
      businessName: "<script>alert(1)</script>",
      inviterName: '"><img src=x>',
    });
    assert.ok(!message.html.includes("<script>"));
    assert.ok(!message.html.includes("<img src=x>"));
    assert.ok(message.html.includes("&lt;script&gt;"));
  });

  it("is a no-op provider when mail is unconfigured, so tests never touch the network", () => {
    delete process.env.RESEND_API_KEY;
    delete process.env.MAIL_FROM;
    assert.equal(mail.isMailConfigured(), false);
    assert.equal(mail.providerName(), "noop");
  });

  it("hands Resend exactly the message body containing the single-use link", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const provider = mail.createResendProvider(
      {
        emails: {
          send: async (payload: Record<string, unknown>) => {
            sent.push(payload);
            return { data: { id: "resend-1" } };
          },
        },
      },
      "no-reply@bizledger.test",
    );
    const message = mail.buildTeamInvitationMessage(invitation);
    await provider.send(message);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].from, "no-reply@bizledger.test");
    assert.equal(sent[0].to, invitation.to);
    assert.ok(String(sent[0].text).includes(invitation.acceptUrl));
    assert.ok(String(sent[0].html).includes(invitation.acceptUrl));
  });

  it("never leaks the token or provider payload into a delivery failure", async () => {
    const provider = mail.createResendProvider(
      {
        emails: {
          send: async () => ({
            error: {
              name: "validation_error",
              message: `rejected body containing ${invitation.acceptUrl}`,
              statusCode: 422,
            },
          }),
        },
      },
      "no-reply@bizledger.test",
    );
    await assert.rejects(
      () => provider.send(mail.buildTeamInvitationMessage(invitation)),
      (error: Error) => {
        assert.ok(!error.message.includes(invitation.acceptUrl));
        assert.ok(!error.message.includes("rejected body"));
        assert.ok(!error.message.includes("validation_error"));
        return true;
      },
    );
  });

  it("survives a thrown network error without echoing anything", async () => {
    const provider = mail.createResendProvider(
      {
        emails: {
          send: async () => {
            throw new Error(`socket hang up while sending ${invitation.acceptUrl}`);
          },
        },
      },
      "no-reply@bizledger.test",
    );
    await assert.rejects(
      () => provider.send(mail.buildTeamInvitationMessage(invitation)),
      (error: Error) => {
        assert.ok(!error.message.includes(invitation.acceptUrl));
        assert.ok(!error.message.includes("socket hang up"));
        return true;
      },
    );
  });
});

describe("service structure: the placeholder User must not return", () => {
  const teamService = readRepoFile("src/lib/team/team-service.ts");
  const invitationService = readRepoFile("src/lib/team/team-invitation-service.ts");
  const acceptRoute = readRepoFile("src/app/api/team/invite/accept/route.ts");

  it("never creates a User from the invite path", () => {
    // The original defect: `tx.user.create({ data: { email } })` minted a
    // placeholder that consumed the unique user.email and blocked Better Auth
    // sign-up forever.
    assert.ok(!/tx\.user\.create/.test(teamService), "invite must not create a User row");
    assert.ok(!/prisma\.user\.create/.test(teamService), "invite must not create a User row");
    assert.ok(!/from "node:crypto"/.test(teamService), "id generation via randomUUID is gone");
  });

  it("persists only the token digest, never the raw token", () => {
    assert.ok(/tokenHash:\s*token\.tokenHash/.test(teamService));
    assert.ok(!/token:\s*token\.raw/.test(teamService));
    // The raw token may leave the process only inside the mail body.
    const mailCalls = teamService.match(/sendTeamInvitationMail\(/g) ?? [];
    assert.equal(mailCalls.length, 1);
    assert.ok(/acceptUrl:\s*buildInvitationUrl\(token\.raw\)/.test(teamService));
  });

  it("actually sends the invitation email", () => {
    assert.ok(/sendTeamInvitationMail/.test(teamService));
    assert.ok(/void sendTeamInvitationMail/.test(teamService), "delivery must not block the response");
  });

  it("binds acceptance to the stored digest and a constant-time compare", () => {
    assert.ok(/where:\s*\{\s*tokenHash:\s*hashInvitationToken\(token\)\s*\}/.test(invitationService));
    assert.ok(/tokenHashMatches\(token, invitation\.tokenHash\)/.test(invitationService));
  });

  it("consumes the invitation conditionally so a double submit cannot win twice", () => {
    const consume = /teamInvitation\.updateMany\(\{[\s\S]*?consumedAt:\s*null[\s\S]*?revokedAt:\s*null[\s\S]*?\}\)/.exec(
      invitationService,
    );
    assert.ok(consume, "acceptance must consume with a conditional updateMany");
    assert.ok(/consumed\.count !== 1/.test(invitationService));
  });

  it("keeps acceptance authenticated, and never on GET", () => {
    assert.ok(/requireUser\(\)/.test(invitationService));
    assert.ok(/assertInvitedAddress/.test(invitationService));
    const getBody = acceptRoute.slice(
      acceptRoute.indexOf("export async function GET"),
      acceptRoute.indexOf("export async function POST"),
    );
    assert.ok(!/acceptTeamInvitation/.test(getBody), "GET must not accept");
    assert.ok(/getInvitationPreview/.test(getBody));
    assert.ok(/export async function POST/.test(acceptRoute));
  });

  it("keeps one canonical acceptance path and no membership PATCH/PUT route", () => {
    const routesDir = path.resolve(process.cwd(), "src/app/api/team");
    const memberRoute = fs.readFileSync(path.join(routesDir, "[id]", "route.ts"), "utf8");
    assert.ok(/export async function DELETE/.test(memberRoute));
    assert.ok(!/export async function PATCH/.test(memberRoute));
    assert.ok(!/export async function PUT/.test(memberRoute));
  });
});

describe("the stored grant is copied, never re-derived", () => {
  it("does not re-normalize permissions during acceptance", () => {
    // The grant was produced and ceiling-checked by the server when the
    // invitation was created. Acceptance only copies it, so it must not reach
    // for the override validator -- see the characterization test below for why
    // that would actually fail.
    assert.ok(
      !/normalizePermissions/.test(readRepoFile("src/lib/team/team-invitation-service.ts")),
      "acceptance must copy the invite-time grant rather than rebuild it",
    );
    assert.ok(/invitation\.permissions/.test(readRepoFile("src/lib/team/team-invitation-service.ts")));
  });

  it("characterizes why: a role baseline is not a valid override input", () => {
    // Regression guard for a pre-existing inconsistency in authz-core: every
    // module map is built from one shared all-false action superset, so an
    // `invoices` map carries `export: false` even though PERMISSION_KEYMAP
    // does not list `invoices.export`. Feeding a baseline back through the
    // override validator therefore throws. If this ever stops throwing, the
    // copy-through above can be revisited.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { mergePermissions, roleDefaultPermissions } = require("../lib/authz/authz-core") as typeof import("../lib/authz/authz-core");

    const baseline = roleDefaultPermissions("ADMIN") as unknown as Record<string, Record<string, boolean>>;
    assert.equal(baseline.invoices?.export, false, "the baseline carries a superset of action keys");
    assert.throws(
      () => mergePermissions(baseline as never, baseline as never),
      /Unknown permission 'invoices\./,
    );
    // A genuine per-module override is still accepted.
    assert.doesNotThrow(() => mergePermissions(baseline as never, { invoices: { view: true } } as never));
  });
});
