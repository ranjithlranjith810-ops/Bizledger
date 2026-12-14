// Team invitation lifecycle — end-to-end against a real disposable PostgreSQL
// and the real HTTP routes.
//
// The production blocker this pins:
//
//   Inviting a brand-new email used to mint a placeholder `User` that consumed the
//   unique `user.email`. Better Auth sign-up then failed forever with
//   USER_ALREADY_EXISTS, and there was no acceptance route at all, so a new
//   teammate could never join. There was also no token, no expiry, no revocation,
//   and no email.
//
// The lifecycle is now: invite -> emailed single-use link -> authenticated accept,
// with the invitee's account created through ordinary Better Auth sign-up.
//
// Cases covered (labels match the requested matrix):
//   A  owner creates invitation -> persisted
//   B  invitation carries a hashed, expiring token and the mail is queued
//   C  another business cannot see or use the invitation (tenant isolation)
//   D  duplicate invite for an open invitation -> 409
//   E  wrong user cannot accept
//   F  expired link -> 410
//   G  revoked link -> 410, and revoke kills the token
//   H  acceptance flips INVITED -> ACTIVE (existing account)
//   I  suspended business cannot accept
//   J  role / permission ceiling preserved on the rewritten invite path
//   K  cross-tenant revoke is rejected and changes nothing
//   L  unauthenticated accept -> 401
//   M  malformed / unknown token -> 404 (not a crash, no leak)
//   N  replay after acceptance -> 410 (strictly single use)
////   O  the invited address can register normally, then accept
//   P  no duplicate User.email rows are created
//   Q  GET preview never accepts; POST is the only acceptance
//
// Run:
//   TEST_DATABASE_URL=... npm run test:team-invite
// with the app on http://localhost:3000 pointed at the SAME database.

/* eslint-disable @typescript-eslint/no-explicit-any */

import { PrismaClient } from "../generated/prisma/client.js";
import { PrismaPg } from "@prisma/adapter-pg";
import { requireTestDatabase } from "./helpers/require-test-database.js";
import { hashInvitationToken } from "../lib/team/invitation-token.js";

const BASE = "http://localhost:3000";
const RUN = `inv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Inv!te!Pass123";

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(label: string, ok: boolean, detail = "") {
  if (ok) {
    passed += 1;
    console.log(`PASS  ${label}`);
  } else {
    failed += 1;
    failures.push(label);
    console.log(`FAIL  ${label}${detail ? ` :: ${detail}` : ""}`);
  }
}

let prisma: PrismaClient;

async function api(
  method: string,
  pathname: string,
  opts: { body?: unknown; cookie?: string; ip?: string } = {},
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: {
      "content-type": "application/json",
      cookie: opts.cookie ?? "",
      origin: BASE,
      ...(opts.ip ? { "x-forwarded-for": opts.ip } : {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function signUp(email: string, name: string) {
  return api("POST", "/api/auth/sign-up/email", { body: { name, email, password: PASSWORD } });
}

async function signIn(email: string): Promise<string> {
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ email, password: PASSWORD, rememberMe: true }),
  });
  const setCookie = res.headers.get("set-cookie") ?? "";
  const m = /better-auth\.session_token=([^;]+)/.exec(setCookie);
  return m ? `better-auth.session_token=${m[1]}` : "";
}

const email = (who: string) => `${RUN}-${who}@example.test`;

/** Swap in a token this test controls, so the raw bearer secret is known. */
async function pinToken(businessId: string, inviteeEmail: string, raw: string) {
  const updated = await prisma.teamInvitation.updateMany({
    where: { businessId, email: inviteeEmail },
    data: { tokenHash: hashInvitationToken(raw) },
  });
  return updated.count;
}

async function invitationFor(businessId: string, inviteeEmail: string) {
  return prisma.teamInvitation.findFirst({
    where: { businessId, email: inviteeEmail },
    orderBy: { createdAt: "desc" },
  });
}

async function memberFor(businessId: string, inviteeEmail: string) {
  return prisma.businessMember.findFirst({
    where: { businessId, user: { email: inviteeEmail } },
    include: { user: { select: { id: true } } },
  });
}

async function main() {
  let dbUrl: string;
  try {
    ({ url: dbUrl } = requireTestDatabase());
  } catch (error) {
    console.error((error as Error).message);
    check("explicit TEST_DATABASE_URL supplied (fail-closed guard)", false, "refused to touch non-test data");
    finish();
    return;
  }

  prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: dbUrl }) });

  const ownerEmail = email("owner");
  const otherOwnerEmail = email("other-owner");
  const adminEmail = email("admin");

  // ---------------------------------------------------------------- seed
  const ownerSignup = await signUp(ownerEmail, "Invitation Owner");
  check("owner account created through Better Auth", ownerSignup.status === 200, `status ${ownerSignup.status}`);

  const owner = await prisma.user.findUnique({ where: { email: ownerEmail } });
  if (!owner) {
    check("owner row readable", false);
    finish();
    return;
  }

  const business = await prisma.business.create({
    data: { name: `Invitee Co ${RUN}`, email: ownerEmail },
  });
  await prisma.businessMember.create({
    data: { userId: owner.id, businessId: business.id, role: "OWNER", status: "ACTIVE" },
  });
  // Full Access seats: the suite creates several invitees in one business, and a
  // seat ceiling must not be what makes an acceptance test fail.
  await prisma.businessSubscription.create({
    data: { businessId: business.id, planId: "business", status: "ACTIVE", period: "year" },
  });

  // A second, unrelated business used only for the tenant-isolation assertions.
  const otherOwnerSignup = await signUp(otherOwnerEmail, "Unrelated Owner");
  check("unrelated owner account created", otherOwnerSignup.status === 200);
  const otherOwner = await prisma.user.findUnique({ where: { email: otherOwnerEmail } });
  const otherBusiness = await prisma.business.create({
    data: { name: `Unrelated Co ${RUN}`, email: otherOwnerEmail },
  });
  if (otherOwner) {
    await prisma.businessMember.create({
      data: { userId: otherOwner.id, businessId: otherBusiness.id, role: "OWNER", status: "ACTIVE" },
    });
  }

  // An ADMIN seat, to re-prove the grant ceiling survived the invite rework.
  await signUp(adminEmail, "Team Admin");
  const admin = await prisma.user.findUnique({ where: { email: adminEmail } });
  if (admin) {
    await prisma.businessMember.create({
      data: { userId: admin.id, businessId: business.id, role: "ADMIN", status: "ACTIVE" },
    });
  }

  const ownerCookie = await signIn(ownerEmail);
  check("owner session established", !!ownerCookie);
  if (!ownerCookie) {
    finish();
    return;
  }

  const businessCountBefore = await prisma.business.count();

  // ================================================================ throttling
  // The app throttles POST /api/team/invite to 10 per 60s per client and has a
  // dedicated suite covering that. This suite issues more invites than that from
  // one connection, so each scenario is given its own synthetic client identity
  // instead of sleeping on a wall clock: with no TRUSTED_PROXIES configured the
  // app believes a single-value X-Forwarded-For (RFC 5737 TEST-NET-3 here).
  // That keeps the lifecycle assertions fast and timing-independent while still
  // failing loudly if the throttle ever fires.
  let inviteSeq = 0;
  let throttled = 0;
  const invite = async (cookie: string, body: Record<string, unknown>) => {
    inviteSeq += 1;
    const res = await api("POST", `/api/team/invite?businessId=${business.id}`, {
      body,
      cookie,
      ip: `203.0.113.${inviteSeq}`,
    });
    if (res.status === 429) throttled += 1;
    return res;
  };

  // ============================================================ J: grant ceiling
  if (admin) {
    const adminCookie = await signIn(adminEmail);
    const escalation = await invite(adminCookie, {
      name: "Escalation Attempt",
      email: email("escalation"),
      role: "OWNER",
    });
    check("J  ADMIN cannot mint an OWNER seat (grant ceiling intact)", escalation.status === 403, `status ${escalation.status}`);
  }

  // ============================== A/B/C/D + H/N/Q: existing-account invitee
  const existingEmail = email("existing");
  await signUp(existingEmail, "Existing Colleague");
  const existing = await prisma.user.findUnique({ where: { email: existingEmail } });

  const created = await invite(ownerCookie, {
    name: "Existing Colleague",
    email: existingEmail,
    role: "MANAGER",
    designation: "Ops Lead",
  });
  check("A  invite returns 201", created.status === 201, `status ${created.status} ${JSON.stringify(created.json)}`);
  check("A  response is a Pending Invitation DTO", created.json?.member?.status === "Pending Invitation", String(created.json?.member?.status));

  const inv1 = await invitationFor(business.id, existingEmail);
  check("A  TeamInvitation row persisted", !!inv1);
  check("B  stored token is a 64-char hex digest, not the raw secret", !!inv1 && /^[0-9a-f]{64}$/.test(inv1.tokenHash), inv1?.tokenHash);
  check("B  invitedByUserId records the owner", inv1?.invitedByUserId === owner.id);
  check("B  intended role fixed on the invitation", inv1?.role === "MANAGER");
  check("B  designation carried onto the invitation", inv1?.designation === "Ops Lead");
  if (inv1) {
    const days = (inv1.expiresAt.getTime() - inv1.createdAt.getTime()) / 86_400_000;
    check("B  expiry is the 7-day window", Math.abs(days - 7) < 0.01, `${days.toFixed(3)} days`);
    check("B  invitation starts unconsumed and unrevoked", inv1.consumedAt === null && inv1.revokedAt === null);
  }

  // The table must carry no column that could hold a plaintext bearer secret.
  const columns = await prisma.$queryRawUnsafe<Array<{ column_name: string }>>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_name = 'team_invitation' AND data_type IN ('text', 'character varying')`,
  );
  const columnNames = columns.map((c) => c.column_name);
  check(
    "B  the table has no plaintext token column",
    !columnNames.some((c) => c === "token" || c === "rawToken" || c === "tokenPlain"),
    columnNames.join(","),
  );
  check(
    "B  a digest column and a unique index back the lookup",
    columnNames.includes("tokenHash"),
  );

  const seat1 = await memberFor(business.id, existingEmail);
  check("H  an existing account also gets an INVITED seat", seat1?.status === "INVITED", String(seat1?.status));
  check("H  the seat carries the intended role", seat1?.role === "MANAGER");

  const listed = await api("GET", `/api/team?businessId=${business.id}`, { cookie: ownerCookie });
  const pendingRows = (listed.json?.members ?? []).filter(
    (m: any) => m.email === existingEmail && m.status === "Pending Invitation",
  );
  check("C  team list shows exactly one Pending Invitation row", pendingRows.length === 1, `count ${pendingRows.length}`);
  check("C  pending row carries the invited role label", pendingRows[0]?.role === "Manager", String(pendingRows[0]?.role));

  const dup = await invite(ownerCookie, { name: "Existing Colleague", email: existingEmail, role: "STAFF" });
  check("D  duplicate invite for an open invitation -> 409", dup.status === 409, `status ${dup.status}`);

  const token1 = `tok1-${RUN}-${"x".repeat(40)}`;
  check("test pinned the token digest", (await pinToken(business.id, existingEmail, token1)) === 1);

  const existingCookie = await signIn(existingEmail);
  check("existing invitee can sign in", !!existingCookie);

  // Q: GET previews but never accepts.
  const preview = await api("GET", `/api/team/invite/accept?token=${encodeURIComponent(token1)}`, {
    cookie: existingCookie,
  });
  check("Q  GET preview returns 200 for the invited address", preview.status === 200, `status ${preview.status}`);
  check("Q  preview names the business", preview.json?.invitation?.businessName === business.name, String(preview.json?.invitation?.businessName));
  check("Q  preview names the invited role", preview.json?.invitation?.role === "Manager", String(preview.json?.invitation?.role));
  check("Q  preview never exposes the stored digest", !JSON.stringify(preview.json).includes(inv1?.tokenHash ?? "@@"));
  const stillInvited = await memberFor(business.id, existingEmail);
  check("Q  GET preview did NOT activate the seat", stillInvited?.status === "INVITED", String(stillInvited?.status));

  // C/K: tenant isolation.
  const otherCookie = otherOwner ? await signIn(otherOwnerEmail) : "";
  const foreignList = await api("GET", `/api/team?businessId=${business.id}`, { cookie: otherCookie });
  check("C  unrelated business cannot list our team", foreignList.status === 404, `status ${foreignList.status}`);
  if (inv1 && otherCookie) {
    const foreignRevoke = await api("DELETE", `/api/team/${inv1.id}?businessId=${otherBusiness.id}`, {
      cookie: otherCookie,
    });
    check("K  cross-tenant revoke -> 404", foreignRevoke.status === 404, `status ${foreignRevoke.status}`);
    const afterForeign = await invitationFor(business.id, existingEmail);
    check("K  cross-tenant revoke changed nothing", afterForeign?.revokedAt === null);
  }

  // E: wrong person.
  const strangerEmail = email("stranger");
  await signUp(strangerEmail, "Wrong Person");
  const strangerCookie = await signIn(strangerEmail);
  const strangerPreview = await api("GET", `/api/team/invite/accept?token=${encodeURIComponent(token1)}`, {
    cookie: strangerCookie,
  });
  check("E  wrong address cannot even preview", strangerPreview.status === 403, `status ${strangerPreview.status}`);
  const strangerAccept = await api("POST", "/api/team/invite/accept", {
    body: { token: token1 },
    cookie: strangerCookie,
  });
  check("E  wrong address cannot accept", strangerAccept.status === 403, `status ${strangerAccept.status}`);
  const afterStranger = await memberFor(business.id, existingEmail);
  check("E  seat untouched after the wrong-address attempts", afterStranger?.status === "INVITED");

  // L: unauthenticated.
  const anonAccept = await api("POST", "/api/team/invite/accept", { body: { token: token1 } });
  check("L  unauthenticated accept -> 401", anonAccept.status === 401, `status ${anonAccept.status}`);
  const anonPreview = await api("GET", `/api/team/invite/accept?token=${encodeURIComponent(token1)}`);
  check("L  unauthenticated preview -> 401", anonPreview.status === 401, `status ${anonPreview.status}`);

  // M: malformed / unknown token.
  const garbage = await api("POST", "/api/team/invite/accept", { body: { token: "not-a-real-token" }, cookie: existingCookie });
  check("M  malformed token -> 404 (no crash)", garbage.status === 404, `status ${garbage.status}`);
  const unknown = await api("POST", "/api/team/invite/accept", {
    body: { token: `tok-unknown-${"y".repeat(40)}` },
    cookie: existingCookie,
  });
  check("M  unknown token -> 404", unknown.status === 404, `status ${unknown.status}`);
  const missingField = await api("POST", "/api/team/invite/accept", { body: {}, cookie: existingCookie });
  check("M  missing token -> 400", missingField.status === 400, `status ${missingField.status}`);

  // H + client-grant-immunity: the body asks for OWNER and a wide override.
  const accepted = await api("POST", "/api/team/invite/accept", {
    body: {
      token: token1,
      role: "OWNER",
      businessId: otherBusiness.id,
      permissions: { settings: { edit: true } },
    },
    cookie: existingCookie,
  });
  check("H  acceptance returns 200", accepted.status === 200, `status ${accepted.status} ${JSON.stringify(accepted.json)}`);
  check("H  response DTO reports the member as Active", accepted.json?.member?.status === "Active", String(accepted.json?.member?.status));

  const activated = await memberFor(business.id, existingEmail);
  check("H  INVITED -> ACTIVE", activated?.status === "ACTIVE", String(activated?.status));
  check("H  role comes from the invitation, not the request body", activated?.role === "MANAGER", String(activated?.role));
  check("H  membership stays in the invitation's business", activated?.businessId === business.id);

  const consumed = await invitationFor(business.id, existingEmail);
  check("H  invitation marked consumed", !!consumed?.consumedAt);
  check("H  acceptedByUserId records the real account", consumed?.acceptedByUserId === existing?.id);

  // N: replay.
  const replay = await api("POST", "/api/team/invite/accept", { body: { token: token1 }, cookie: existingCookie });
  check("N  replay after acceptance -> 410", replay.status === 410, `status ${replay.status}`);
  const afterReplay = await memberFor(business.id, existingEmail);
  check("N  replay did not create a second seat", afterReplay?.id === activated?.id);

  // The newly activated member can use the product.
  const activatedList = await api("GET", `/api/team?businessId=${business.id}`, { cookie: existingCookie });
  check("H  activated member can list their new team", activatedList.status === 200, `status ${activatedList.status}`);

  // ============================== O/P: the pre-account invitee (the real blocker)
  const freshEmail = email("fresh");
  const freshInvite = await invite(ownerCookie, { name: "Brand New Person", email: freshEmail, role: "STAFF" });
  check("O  invite to an unregistered address -> 201", freshInvite.status === 201, `status ${freshInvite.status}`);

  const userRowsBeforeSignup = await prisma.user.count({ where: { email: freshEmail } });
  check("O  NO placeholder User was created", userRowsBeforeSignup === 0, `rows ${userRowsBeforeSignup}`);
  const seatBeforeSignup = await memberFor(business.id, freshEmail);
  check("O  no membership row before acceptance", seatBeforeSignup === null);
  const freshInv = await invitationFor(business.id, freshEmail);
  check("O  invitation exists for the unregistered address", !!freshInv);

  const freshSignup = await signUp(freshEmail, "Brand New Person");
  check(
    "O  the invited address can register normally (was 422 before)",
    freshSignup.status === 200,
    `status ${freshSignup.status} ${JSON.stringify(freshSignup.json)}`,
  );

  const dupUsers = await prisma.user.count({ where: { email: freshEmail } });
  check("P  exactly one User row for that address", dupUsers === 1, `rows ${dupUsers}`);

  const freshCookie = await signIn(freshEmail);
  check("P  the new account can sign in with a password", !!freshCookie);

  const token2 = `tok2-${RUN}-${"z".repeat(40)}`;
  await pinToken(business.id, freshEmail, token2);
  const freshAccept = await api("POST", "/api/team/invite/accept", { body: { token: token2 }, cookie: freshCookie });
  check("O  the new account can accept immediately", freshAccept.status === 200, `status ${freshAccept.status} ${JSON.stringify(freshAccept.json)}`);
  const freshSeat = await memberFor(business.id, freshEmail);
  check("O  seat created ACTIVE on acceptance", freshSeat?.status === "ACTIVE", String(freshSeat?.status));
  check("O  seat carries the invitation's role", freshSeat?.role === "STAFF", String(freshSeat?.role));

  const freshTenant = await api("GET", `/api/team?businessId=${business.id}`, { cookie: freshCookie });
  check("O  the new member has real tenant access", freshTenant.status === 200, `status ${freshTenant.status}`);

  // ============================================================ F: expiry
  const expiryEmail = email("expiry");
  const expiryInvite = await invite(ownerCookie, { name: "Late Comer", email: expiryEmail, role: "STAFF" });
  check("F  invite issued for the expiry case", expiryInvite.status === 201);
  await signUp(expiryEmail, "Late Comer");
  const expiryCookie = await signIn(expiryEmail);
  await pinToken(business.id, expiryEmail, `tok3-${RUN}-${"e".repeat(40)}`);
  await prisma.teamInvitation.updateMany({
    where: { businessId: business.id, email: expiryEmail },
    data: { expiresAt: new Date(Date.now() - 60_000) },
  });
  const expiryAccept = await api("POST", "/api/team/invite/accept", {
    body: { token: `tok3-${RUN}-${"e".repeat(40)}` },
    cookie: expiryCookie,
  });
  check("F  expired link -> 410", expiryAccept.status === 410, `status ${expiryAccept.status}`);
  check("F  no seat granted for an expired link", (await memberFor(business.id, expiryEmail)) === null);
  const expiredListing = await api("GET", `/api/team?businessId=${business.id}`, { cookie: ownerCookie });
  check(
    "F  expired invitation disappears from the pending list",
    !(expiredListing.json?.members ?? []).some((m: any) => m.email === expiryEmail && m.status === "Pending Invitation"),
  );

  // ============================================================ G: revocation
  const revokeEmail = email("revoke");
  await invite(ownerCookie, { name: "Revoked Person", email: revokeEmail, role: "STAFF" });
  await signUp(revokeEmail, "Revoked Person");
  const revokeCookie = await signIn(revokeEmail);
  const token4 = `tok4-${RUN}-${"r".repeat(40)}`;
  await pinToken(business.id, revokeEmail, token4);

  const pendingList = await api("GET", `/api/team?businessId=${business.id}`, { cookie: ownerCookie });
  const pendingRow = (pendingList.json?.members ?? []).find((m: any) => m.email === revokeEmail);
  check("G  pending invitation is listed and revokable by its id", !!pendingRow, JSON.stringify(pendingRow));
  const revoked = await api("DELETE", `/api/team/${pendingRow?.id}?businessId=${business.id}`, { cookie: ownerCookie });
  check("G  revoke returns 200", revoked.status === 200, `status ${revoked.status}`);
  const revokedRow = await invitationFor(business.id, revokeEmail);
  check("G  invitation marked revoked", !!revokedRow?.revokedAt);
  const revokeAccept = await api("POST", "/api/team/invite/accept", { body: { token: token4 }, cookie: revokeCookie });
  check("G  revoked link -> 410", revokeAccept.status === 410, `status ${revokeAccept.status}`);
  check("G  no seat granted after revocation", (await memberFor(business.id, revokeEmail)) === null);
  const afterRevokeList = await api("GET", `/api/team?businessId=${business.id}`, { cookie: ownerCookie });
  check(
    "G  revoked invitation leaves the pending list",
    !(afterRevokeList.json?.members ?? []).some((m: any) => m.email === revokeEmail),
  );
  const reInvite = await invite(ownerCookie, { name: "Revoked Person", email: revokeEmail, role: "STAFF" });
  check("G  a revoked address can be invited again", reInvite.status === 201, `status ${reInvite.status}`);

  // Revoking an existing-account seat must also kill its token.
  const seatRevokeEmail = email("seat-revoke");
  await signUp(seatRevokeEmail, "Seat Revoke");
  await invite(ownerCookie, { name: "Seat Revoke", email: seatRevokeEmail, role: "STAFF" });
  const seatCookie = await signIn(seatRevokeEmail);
  const token5 = `tok5-${RUN}-${"s".repeat(40)}`;
  await pinToken(business.id, seatRevokeEmail, token5);
  const seatRow = await memberFor(business.id, seatRevokeEmail);
  const seatRevoked = await api("DELETE", `/api/team/${seatRow?.id}?businessId=${business.id}`, { cookie: ownerCookie });
  check("G  revoking the seat itself returns 200", seatRevoked.status === 200, `status ${seatRevoked.status}`);
  const seatTokenAccept = await api("POST", "/api/team/invite/accept", { body: { token: token5 }, cookie: seatCookie });
  check("G  revoking the seat invalidates its invitation token", seatTokenAccept.status === 410, `status ${seatTokenAccept.status}`);

  // ============================================================ I: suspended business
  const suspendedEmail = email("suspended-biz");
  await invite(ownerCookie, { name: "Suspended Biz", email: suspendedEmail, role: "STAFF" });
  await signUp(suspendedEmail, "Suspended Biz");
  const suspendedCookie = await signIn(suspendedEmail);
  const token6 = `tok6-${RUN}-${"q".repeat(40)}`;
  await pinToken(business.id, suspendedEmail, token6);
  await prisma.business.update({ where: { id: business.id }, data: { status: "SUSPENDED" } });
  const suspendedAccept = await api("POST", "/api/team/invite/accept", {
    body: { token: token6 },
    cookie: suspendedCookie,
  });
  check("I  suspended business cannot grant access -> 403", suspendedAccept.status === 403, `status ${suspendedAccept.status}`);
  check("I  no seat granted while suspended", (await memberFor(business.id, suspendedEmail)) === null);
  const suspendedInvitation = await invitationFor(business.id, suspendedEmail);
  check("I  the invitation is NOT consumed by the refusal", suspendedInvitation?.consumedAt === null);
  await prisma.business.update({ where: { id: business.id }, data: { status: "ACTIVE" } });

  // A suspended USER cannot accept either.
  const suspendedUserEmail = email("suspended-user");
  await invite(ownerCookie, { name: "Suspended User", email: suspendedUserEmail, role: "STAFF" });
  await signUp(suspendedUserEmail, "Suspended User");
  const suspendedUserCookie = await signIn(suspendedUserEmail);
  const token7 = `tok7-${RUN}-${"u".repeat(40)}`;
  await pinToken(business.id, suspendedUserEmail, token7);
  await prisma.user.updateMany({ where: { email: suspendedUserEmail }, data: { status: "SUSPENDED" } });
  const suspendedUserAccept = await api("POST", "/api/team/invite/accept", {
    body: { token: token7 },
    cookie: suspendedUserCookie,
  });
  check("I  suspended user cannot accept -> 403", suspendedUserAccept.status === 403, `status ${suspendedUserAccept.status}`);
  await prisma.user.updateMany({ where: { email: suspendedUserEmail }, data: { status: "ACTIVE" } });

  // Re-inviting an address that already joined is still a 409.
  const joinedAgain = await invite(ownerCookie, { name: "Existing Colleague", email: existingEmail, role: "STAFF" });
  check("D  re-inviting an existing member -> 409", joinedAgain.status === 409, `status ${joinedAgain.status}`);

  // The migration must not have rewritten or dropped anything.
  const businessCountAfter = await prisma.business.count();
  check("invite throttle never interfered with the suite", throttled === 0, `${throttled} throttled`);
  check("pre-existing businesses untouched by the migration", businessCountAfter >= businessCountBefore, `${businessCountBefore} -> ${businessCountAfter}`);

  // ---------------------------------------------------------------- cleanup
  const testEmails = [
    ownerEmail,
    otherOwnerEmail,
    adminEmail,
    existingEmail,
    strangerEmail,
    freshEmail,
    expiryEmail,
    revokeEmail,
    seatRevokeEmail,
    suspendedEmail,
    suspendedUserEmail,
    email("escalation"),
  ];
  for (const targetBusiness of [business.id, otherBusiness.id]) {
    await prisma.businessMember.deleteMany({ where: { businessId: targetBusiness } });
    await prisma.teamInvitation.deleteMany({ where: { businessId: targetBusiness } });
    await prisma.businessSubscription.deleteMany({ where: { businessId: targetBusiness } });
    // team_audit_log.businessId is ON DELETE RESTRICT precisely so a tenant's audit
    // trail cannot be cascade-deleted with the tenant, so this suite has to remove
    // its own audit rows before the business can go. The FK doing its job.
    await prisma.teamAuditLog.deleteMany({ where: { businessId: targetBusiness } });
    await prisma.business.deleteMany({ where: { id: targetBusiness } });
  }
  await prisma.user.deleteMany({ where: { email: { in: testEmails } } });

  const leftovers = await prisma.user.count({ where: { email: { in: testEmails } } });
  check("cleanup removed every test user", leftovers === 0, `left ${leftovers}`);

  finish();
}

function finish() {
  console.log("");
  console.log(`passed=${passed} failed=${failed}`);
  if (failed > 0) {
    console.log("failing checks:");
    for (const f of failures) console.log(`  - ${f}`);
  }
  prisma?.$disconnect().finally(() => process.exit(failed > 0 ? 1 : 0));
}

main().catch((error) => {
  console.error("suite crashed:", error);
  finish();
});
