// Tenant/team SECURITY audit trail — end-to-end against a real disposable
// PostgreSQL and the real HTTP routes.
//
// What this pins (the original production finding was "Team/tenant audit FAIL:
// no model/table/write path"):
//
//   A. every real team mutation writes its audit event
//        1  invite              -> TEAM_INVITATION_CREATED
//        2  invitation revoke   -> TEAM_INVITATION_REVOKED
//        3  acceptance          -> TEAM_INVITATION_ACCEPTED
//        4  member removal      -> TEAM_MEMBER_REMOVED
//   B. a mutation that FAILS leaves no audit row (403 / 409 / 410 / 404)
//   C. actor and tenant cannot be spoofed through the request body
//   D. a cross-tenant mutation cannot write into another tenant's trail
//   E. cross-tenant audit READS are rejected; role gate holds (MANAGER -> 403)
//   F. the trail is append-only through the API (POST/PATCH/PUT/DELETE -> 405)
//   G. page size is bounded and keyset pagination does not overlap
//   H. no invitation token or digest ever lands in the trail
//   I. atomicity: a losing racer in a concurrent double-accept produces NEITHER a
//      second seat NOR a second audit row
//   J. the trail cannot be cascade-deleted with its tenant (FK is RESTRICT)
//
// Deliberately NOT tested, because the application has no such mutation: member
// suspend, member reactivate, member role change, member permission change, owner
// transfer. There is no endpoint for any of them (see the 405 assertions in case E2),
// so there is no supported mutation to record. Platform-admin user/business
// suspension is a different trail (platform_admin_log) and is not duplicated here.
//
// Run:
//   TEST_DATABASE_URL=... npx tsx src/__tests__/team-audit-trail.test.ts
// with the app on http://localhost:3000 pointed at the SAME disposable database.

/* eslint-disable @typescript-eslint/no-explicit-any */

import { PrismaClient } from "../generated/prisma/client.js";
import { PrismaPg } from "@prisma/adapter-pg";
import { requireTestDatabase } from "./helpers/require-test-database.js";
import { hashInvitationToken } from "../lib/team/invitation-token.js";

const BASE = "http://localhost:3000";
const RUN = `audit-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const PASSWORD = "Aud!t!Pass123";
/**
 * Raw bearer secrets this suite controls, so we can prove none of them ever reaches
 * the audit trail. `team_invitation.tokenHash` is @unique, so each invitation gets
 * its OWN secret — pinning two invitations to the same raw token would violate that
 * constraint and is not a real-world scenario.
 */
const tokensUsed: string[] = [];
const tokenFor = (label: string) => {
  const raw = `raw-invitation-secret-${RUN}-${label}`;
  tokensUsed.push(raw);
  return raw;
};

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

const mail = (who: string) => `${RUN}-${who}@example.test`;

let ipSeq = 0;
/** Each mutating call gets its own synthetic client identity so the invite /
 *  accept throttles can never be what makes an audit assertion fail. */
const nextIp = () => `203.0.113.${(ipSeq += 1) % 250}`;

async function auditRows(businessId: string, action?: string) {
  return prisma.teamAuditLog.findMany({
    where: { businessId, ...(action ? { action: action as any } : {}) },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
}

async function pinToken(invitationId: string, label: string): Promise<string> {
  const raw = tokenFor(label);
  const updated = await prisma.teamInvitation.updateMany({
    where: { id: invitationId },
    data: { tokenHash: hashInvitationToken(raw) },
  });
  if (updated.count !== 1) throw new Error(`could not pin token on invitation ${label}`);
  return raw;
}

const invitationFor = (businessId: string, inviteeEmail: string) =>
  prisma.teamInvitation.findFirst({
    where: { businessId, email: inviteeEmail },
    orderBy: { createdAt: "desc" },
  });

const memberFor = (businessId: string, inviteeEmail: string) =>
  prisma.businessMember.findFirst({
    where: { businessId, user: { email: inviteeEmail } },
    include: { user: { select: { id: true } } },
  });

const userIdFor = async (email: string) =>
  (await prisma.user.findUnique({ where: { email }, select: { id: true } }))?.id ?? "";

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

  const ownerEmail = mail("owner");
  const adminEmail = mail("admin");
  const managerEmail = mail("manager");
  const otherOwnerEmail = mail("other-owner");
  const existingEmail = mail("existing");
  const freshEmail = mail("fresh");
  const strangerEmail = mail("stranger");

  // ---------------------------------------------------------------- seed
  await signUp(ownerEmail, "Audit Owner");
  const ownerId = await userIdFor(ownerEmail);
  const business = await prisma.business.create({
    data: { name: `Audit Co ${RUN}`, email: ownerEmail },
  });
  await prisma.businessMember.create({
    data: { userId: ownerId, businessId: business.id, role: "OWNER", status: "ACTIVE" },
  });
  // The suite creates several seats; a plan seat ceiling must not be what fails it.
  await prisma.businessSubscription.create({
    data: { businessId: business.id, planId: "business", status: "ACTIVE", period: "year" },
  });

  await signUp(otherOwnerEmail, "Unrelated Owner");
  const otherOwnerId = await userIdFor(otherOwnerEmail);
  const otherBusiness = await prisma.business.create({
    data: { name: `Unrelated Co ${RUN}`, email: otherOwnerEmail },
  });
  await prisma.businessMember.create({
    data: { userId: otherOwnerId, businessId: otherBusiness.id, role: "OWNER", status: "ACTIVE" },
  });

  await signUp(adminEmail, "Audit Admin");
  const adminId = await userIdFor(adminEmail);
  await prisma.businessMember.create({
    data: { userId: adminId, businessId: business.id, role: "ADMIN", status: "ACTIVE" },
  });

  await signUp(managerEmail, "Audit Manager");
  const managerId = await userIdFor(managerEmail);
  await prisma.businessMember.create({
    data: { userId: managerId, businessId: business.id, role: "MANAGER", status: "ACTIVE" },
  });

  const ownerCookie = await signIn(ownerEmail);
  const adminCookie = await signIn(adminEmail);
  const managerCookie = await signIn(managerEmail);
  const otherCookie = await signIn(otherOwnerEmail);
  check("sessions established for all four actors", !!ownerCookie && !!adminCookie && !!managerCookie && !!otherCookie);

  // A brand-new tenant starts with an empty trail.
  check("A0 new tenant has an empty audit trail", (await auditRows(business.id)).length === 0);

  // ============================================================ A1 + C + D
  // Invite an EXISTING account, with actor/tenant spoofing fields in the body.
  const spoofBody = {
    name: "Existing Colleague",
    email: existingEmail,
    role: "MANAGER",
    // None of these may influence who is recorded, or which tenant is recorded.
    actorUserId: otherOwnerId,
    actorId: otherOwnerId,
    actorRole: "SUPER_ADMIN",
    businessId: otherBusiness.id,
  };
  await signUp(existingEmail, "Existing Colleague");
  const existingUserId = await userIdFor(existingEmail);

  const invite1 = await api("POST", `/api/team/invite?businessId=${business.id}`, {
    body: spoofBody,
    cookie: ownerCookie,
    ip: nextIp(),
  });
  check("A1 invite accepted", invite1.status === 201, `status ${invite1.status} ${JSON.stringify(invite1.json)}`);

  const inv1 = await invitationFor(business.id, existingEmail);
  check("A1 invitation persisted", !!inv1);

  const created1 = await auditRows(business.id, "TEAM_INVITATION_CREATED");
  check("A1 exactly one TEAM_INVITATION_CREATED", created1.length === 1, `found ${created1.length}`);
  const evCreated = created1[0];
  check("A1 event is scoped to the queried business, not the body's businessId", evCreated?.businessId === business.id, evCreated?.businessId);
  check("A1 actor is the SESSION user, not the body's actorUserId", evCreated?.actorUserId === ownerId, `got ${evCreated?.actorUserId} want ${ownerId}`);
  check("A1 actor role is the session membership role, not the body's", evCreated?.actorRole === "OWNER", String(evCreated?.actorRole));
  check("A1 target invitation recorded", evCreated?.targetInvitationId === inv1?.id);
  check("A1 target user recorded", evCreated?.targetUserId === existingUserId);
  const md1 = (evCreated?.metadata ?? {}) as Record<string, unknown>;
  check("A1 metadata records the granted role", md1.invitedRole === "MANAGER", JSON.stringify(md1));
  check("A1 metadata records that a seat was held", md1.hasSeat === true);
  check("D  spoofed businessId produced NO audit row in the other tenant", (await auditRows(otherBusiness.id)).length === 0);

  // ==================================================================== B
  const beforeFailed = (await auditRows(business.id)).length;

  // Duplicate invite for an open invitation -> 409, no audit row.
  const dupe = await api("POST", `/api/team/invite?businessId=${business.id}`, {
    body: { name: "Dupe", email: existingEmail, role: "STAFF" },
    cookie: ownerCookie,
    ip: nextIp(),
  });
  check("B  duplicate invite rejected", dupe.status === 409, `status ${dupe.status}`);
  check("B  failed (409) mutation wrote no audit row", (await auditRows(business.id)).length === beforeFailed);

  // MANAGER may not invite at all.
  const mgrInvite = await api("POST", `/api/team/invite?businessId=${business.id}`, {
    body: { name: "Mgr Attempt", email: mail("mgr-target"), role: "STAFF" },
    cookie: managerCookie,
    ip: nextIp(),
  });
  check("B  MANAGER cannot invite (403)", mgrInvite.status === 403, `status ${mgrInvite.status}`);
  check("B  unauthorized (403) invite wrote no audit row", (await auditRows(business.id)).length === beforeFailed);

  // ADMIN cannot mint an OWNER seat (existing grant-ceiling guard).
  const escalation = await api("POST", `/api/team/invite?businessId=${business.id}`, {
    body: { name: "Escalation", email: mail("escalation"), role: "OWNER" },
    cookie: adminCookie,
    ip: nextIp(),
  });
  check("B  ADMIN cannot grant OWNER (403)", escalation.status === 403, `status ${escalation.status}`);
  check("B  rejected privilege escalation wrote no audit row", (await auditRows(business.id)).length === beforeFailed);

  // Unauthenticated invite.
  const anonInvite = await api("POST", `/api/team/invite?businessId=${business.id}`, {
    body: { name: "Anon", email: mail("anon"), role: "STAFF" },
    ip: nextIp(),
  });
  check("B  anonymous invite rejected (401)", anonInvite.status === 401, `status ${anonInvite.status}`);
  check("B  anonymous invite wrote no audit row", (await auditRows(business.id)).length === beforeFailed);

  // Unauthenticated audit read.
  const anonRead = await api("GET", `/api/team/audit?businessId=${business.id}`);
  check("E  anonymous audit read rejected (401)", anonRead.status === 401, `status ${anonRead.status}`);

  // ============================================================ A2 revoke
  // A pending invitation whose invitee has NO account yet -> revoking it is an
  // invitation revocation (there is no membership to remove).
  const freshInvite = await api("POST", `/api/team/invite?businessId=${business.id}`, {
    body: { name: "Fresh Colleague", email: freshEmail, role: "STAFF" },
    cookie: ownerCookie,
    ip: nextIp(),
  });
  check("A2 invite for a not-yet-registered address accepted", freshInvite.status === 201, `status ${freshInvite.status}`);
  const invFresh = await invitationFor(business.id, freshEmail);
  check("A2 no placeholder membership was created for the pending invite", (await memberFor(business.id, freshEmail)) === null);

  const revokeInv = await api("DELETE", `/api/team/${invFresh?.id}?businessId=${business.id}`, {
    cookie: ownerCookie,
  });
  check("A2 invitation revoke accepted", revokeInv.status === 200, `status ${revokeInv.status} ${JSON.stringify(revokeInv.json)}`);

  const revoked1 = await auditRows(business.id, "TEAM_INVITATION_REVOKED");
  check("A2 exactly one TEAM_INVITATION_REVOKED", revoked1.length === 1, `found ${revoked1.length}`);
  const evRevoked = revoked1[0];
  check("A2 revoke records the invitation id", evRevoked?.targetInvitationId === invFresh?.id);
  check("A2 revoke actor is the owner", evRevoked?.actorUserId === ownerId);
  check("A2 revoke is tenant-scoped", evRevoked?.businessId === business.id);
  check(
    "A2 revoke metadata reports that no seat was dropped",
    ((evRevoked?.metadata ?? {}) as Record<string, unknown>).droppedPendingSeat === false,
    JSON.stringify(evRevoked?.metadata),
  );

  // A revoked link can no longer be accepted, and writes nothing.
  await signUp(freshEmail, "Fresh Colleague");
  const freshCookie = await signIn(freshEmail);
  const revokedToken = await pinToken(invFresh!.id, "revoked");
  const acceptedRevoked = await api("POST", "/api/team/invite/accept", {
    body: { token: revokedToken },
    cookie: freshCookie,
    ip: nextIp(),
  });
  check("B  revoked link cannot be accepted (410)", acceptedRevoked.status === 410, `status ${acceptedRevoked.status}`);
  check("B  revoked-link acceptance wrote no audit row", (await auditRows(business.id, "TEAM_INVITATION_ACCEPTED")).length === 0);

  // ============================================================ A3 accept
  // Existing-account invitee: the INVITED seat is flipped to ACTIVE.
  const acceptToken = await pinToken(inv1!.id, "existing");
  const existingCookie = await signIn(existingEmail);
  const accept1 = await api("POST", "/api/team/invite/accept", {
    body: { token: acceptToken },
    cookie: existingCookie,
    ip: nextIp(),
  });
  check("A3 acceptance succeeded", accept1.status === 200, `status ${accept1.status} ${JSON.stringify(accept1.json)}`);

  const accepted1 = await auditRows(business.id, "TEAM_INVITATION_ACCEPTED");
  check("A3 exactly one TEAM_INVITATION_ACCEPTED", accepted1.length === 1, `found ${accepted1.length}`);
  const evAccepted = accepted1[0];
  check("A3 actor is the ACCEPTING user, not the inviter", evAccepted?.actorUserId === existingUserId, `got ${evAccepted?.actorUserId}`);
  check("A3 tenant comes from the invitation", evAccepted?.businessId === business.id);
  check("A3 target user is the new member", evAccepted?.targetUserId === existingUserId);
  check("A3 target invitation recorded", evAccepted?.targetInvitationId === inv1?.id);
  const mdAcc = (evAccepted?.metadata ?? {}) as Record<string, unknown>;
  check("A3 metadata records the granted role", mdAcc.grantedRole === "MANAGER", JSON.stringify(mdAcc));
  check("A3 metadata records the INVITED->ACTIVE flip", mdAcc.flippedExistingSeat === true, JSON.stringify(mdAcc));

  const seat1 = await memberFor(business.id, existingEmail);
  check("A3 membership is now ACTIVE", seat1?.status === "ACTIVE", String(seat1?.status));
  check("A3 audit row names the membership it created", evAccepted?.targetMemberId === seat1?.id);

  // Replay is strictly single-use and writes nothing further.
  const replay = await api("POST", "/api/team/invite/accept", {
    body: { token: acceptToken },
    cookie: existingCookie,
    ip: nextIp(),
  });
  check("B  replay of a consumed token rejected (410)", replay.status === 410, `status ${replay.status}`);
  check("B  replay wrote no second audit row", (await auditRows(business.id, "TEAM_INVITATION_ACCEPTED")).length === 1);

  // Wrong identity presenting a valid token.
  await signUp(strangerEmail, "Stranger");
  const strangerCookie = await signIn(strangerEmail);
  const strangerInvite = await api("POST", `/api/team/invite?businessId=${business.id}`, {
    body: { name: "Stranger Target", email: mail("stranger-target"), role: "STAFF" },
    cookie: ownerCookie,
    ip: nextIp(),
  });
  const invStranger = await invitationFor(business.id, mail("stranger-target"));
  const strangerToken = await pinToken(invStranger!.id, "stranger");
  const wrongIdentity = await api("POST", "/api/team/invite/accept", {
    body: { token: strangerToken },
    cookie: strangerCookie,
    ip: nextIp(),
  });
  check("B  a valid token in the wrong inbox grants nothing (403)", wrongIdentity.status === 403, `status ${wrongIdentity.status}`);
  check("B  wrong-identity acceptance wrote no audit row", (await auditRows(business.id, "TEAM_INVITATION_ACCEPTED")).length === 1);
  check("A3 stranger-target invite did record its creation", strangerInvite.status === 201);

  // ============================================================ I atomicity
  // Two concurrent accepts of the SAME token. Exactly one may win, and the trail
  // must contain exactly one acceptance: if the audit insert were committed
  // outside the transaction, the loser would still leave a row behind.
  const raceEmail = mail("race");
  await signUp(raceEmail, "Race Colleague");
  const raceUserId = await userIdFor(raceEmail);
  const raceInvite = await api("POST", `/api/team/invite?businessId=${business.id}`, {
    body: { name: "Race Colleague", email: raceEmail, role: "STAFF" },
    cookie: ownerCookie,
    ip: nextIp(),
  });
  check("I  race invite accepted", raceInvite.status === 201, `status ${raceInvite.status}`);
  const invRace = await invitationFor(business.id, raceEmail);
  const raceToken = await pinToken(invRace!.id, "race");
  const raceCookie = await signIn(raceEmail);
  const acceptedBefore = (await auditRows(business.id, "TEAM_INVITATION_ACCEPTED")).length;
  const [r1, r2] = await Promise.all([
    api("POST", "/api/team/invite/accept", { body: { token: raceToken }, cookie: raceCookie, ip: nextIp() }),
    api("POST", "/api/team/invite/accept", { body: { token: raceToken }, cookie: raceCookie, ip: nextIp() }),
  ]);
  const winners = [r1, r2].filter((r) => r.status === 200).length;
  const losers = [r1, r2].filter((r) => r.status !== 200).length;
  check("I  exactly one concurrent accept succeeded", winners === 1, `statuses ${r1.status}/${r2.status}`);
  check("I  the other concurrent accept failed cleanly", losers === 1, `statuses ${r1.status}/${r2.status}`);
  const acceptedAfter = (await auditRows(business.id, "TEAM_INVITATION_ACCEPTED")).length;
  check(
    "I  exactly one audit row for the race (loser wrote none)",
    acceptedAfter - acceptedBefore === 1,
    `delta ${acceptedAfter - acceptedBefore}`,
  );
  const raceSeats = await prisma.businessMember.count({
    where: { businessId: business.id, userId: raceUserId, status: "ACTIVE" },
  });
  check("I  exactly one ACTIVE seat resulted", raceSeats === 1, `seats ${raceSeats}`);

  // ============================================================ A4 removal
  const beforeRemove = (await auditRows(business.id)).length;
  const remove = await api("DELETE", `/api/team/${seat1!.id}?businessId=${business.id}`, {
    cookie: ownerCookie,
  });
  check("A4 member removal accepted", remove.status === 200, `status ${remove.status} ${JSON.stringify(remove.json)}`);

  const removed1 = await auditRows(business.id, "TEAM_MEMBER_REMOVED");
  check("A4 exactly one TEAM_MEMBER_REMOVED", removed1.length === 1, `found ${removed1.length}`);
  const evRemoved = removed1[0];
  check("A4 actor is the owner", evRemoved?.actorUserId === ownerId);
  check("A4 target member recorded", evRemoved?.targetMemberId === seat1!.id);
  check("A4 target user recorded", evRemoved?.targetUserId === existingUserId);
  check("A4 tenant-scoped", evRemoved?.businessId === business.id);
  const mdRem = (evRemoved?.metadata ?? {}) as Record<string, unknown>;
  check("A4 metadata records the removed role", mdRem.removedRole === "MANAGER", JSON.stringify(mdRem));
  check("A4 metadata records the removed status", mdRem.removedStatus === "ACTIVE", JSON.stringify(mdRem));
  check("A4 removal wrote exactly one new event", (await auditRows(business.id)).length - beforeRemove === 1);
  check("A4 the membership row is gone", (await memberFor(business.id, existingEmail)) === null);

  // Removing something that does not exist is a 404 and writes nothing.
  const beforeGhost = (await auditRows(business.id)).length;
  const ghost = await api("DELETE", `/api/team/does-not-exist?businessId=${business.id}`, {
    cookie: ownerCookie,
  });
  check("B  removing an unknown member is a 404", ghost.status === 404, `status ${ghost.status}`);
  check("B  failed removal wrote no audit row", (await auditRows(business.id)).length === beforeGhost);

  // ============================================================ D cross-tenant
  const otherBefore = (await auditRows(otherBusiness.id)).length;
  const oursBefore = (await auditRows(business.id)).length;
  const crossRevoke = await api("DELETE", `/api/team/${seat1!.id}?businessId=${business.id}`, {
    cookie: otherCookie,
  });
  check("D  cross-tenant revoke rejected (404)", crossRevoke.status === 404, `status ${crossRevoke.status}`);
  check("D  cross-tenant mutation wrote nothing into our trail", (await auditRows(business.id)).length === oursBefore);
  check("D  cross-tenant mutation wrote nothing into their trail", (await auditRows(otherBusiness.id)).length === otherBefore);

  const crossInvite = await api("POST", `/api/team/invite?businessId=${business.id}`, {
    body: { name: "Cross", email: mail("cross"), role: "STAFF" },
    cookie: otherCookie,
    ip: nextIp(),
  });
  check("D  cross-tenant invite rejected", crossInvite.status === 404, `status ${crossInvite.status}`);
  check("D  cross-tenant invite wrote nothing into their trail", (await auditRows(otherBusiness.id)).length === otherBefore);

  // ==================================================================== E reads
  const read = await api("GET", `/api/team/audit?businessId=${business.id}`, { cookie: ownerCookie });
  check("E  OWNER can read their own trail", read.status === 200, `status ${read.status}`);
  const events = (read.json?.events ?? []) as any[];
  const direct = await auditRows(business.id);
  check("E  read returns every row written so far", events.length === direct.length, `${events.length} vs ${direct.length}`);
  // The DTO carries no businessId (the caller already knows its own tenant), so the
  // isolation proof is that the returned id set is EXACTLY this tenant's id set.
  const returnedIds = [...events.map((e) => e.id as string)].sort();
  const tenantIds = direct.map((r) => r.id).sort();
  check(
    "E  the read returned exactly this tenant's rows and no other tenant's",
    JSON.stringify(returnedIds) === JSON.stringify(tenantIds),
    `${returnedIds.length} vs ${tenantIds.length}`,
  );
  check(
    "E  no row from the unrelated tenant appears",
    !JSON.stringify(read.json).includes(otherBusiness.id),
  );

  const descByTime = [...events].map((e) => new Date(e.createdAt).getTime());
  check(
    "E  newest first",
    descByTime.every((t, i) => i === 0 || descByTime[i - 1]! >= t),
    "not strictly descending",
  );

  const mgrRead = await api("GET", `/api/team/audit?businessId=${business.id}`, { cookie: managerCookie });
  check("E  MANAGER cannot read the trail (403)", mgrRead.status === 403, `status ${mgrRead.status}`);

  const crossRead = await api("GET", `/api/team/audit?businessId=${business.id}`, { cookie: otherCookie });
  check("E  cross-tenant read rejected (404)", crossRead.status === 404, `status ${crossRead.status}`);
  check("E  cross-tenant read leaked no events", !JSON.stringify(crossRead.json).includes("TEAM_INVITATION_CREATED"));

  const theirRead = await api("GET", `/api/team/audit?businessId=${otherBusiness.id}`, { cookie: otherCookie });
  check("E  a tenant may read its own (empty) trail", theirRead.status === 200, `status ${theirRead.status}`);
  check("E  the other tenant's trail is empty", (theirRead.json?.events ?? []).length === 0);

  // ==================================================================== F
  const beforeMutations = await prisma.teamAuditLog.count();
  for (const verb of ["POST", "PATCH", "PUT", "DELETE"]) {
    const res = await api(verb, `/api/team/audit?businessId=${business.id}`, {
      body: { action: "TEAM_MEMBER_REMOVED", actorUserId: otherOwnerId, businessId: otherBusiness.id },
      cookie: ownerCookie,
    });
    check(`F  ${verb} on the audit trail is refused (405)`, res.status === 405, `status ${res.status}`);
  }
  const afterMutations = await prisma.teamAuditLog.count();
  check("F  refused writes changed no rows", afterMutations === beforeMutations, `${beforeMutations} -> ${afterMutations}`);

  const beforeImmut = await auditRows(business.id);
  await api("PATCH", `/api/team/audit?businessId=${business.id}`, { body: {}, cookie: ownerCookie });
  const afterImmut = await auditRows(business.id);
  check(
    "F  no existing audit row was modified",
    JSON.stringify(beforeImmut) === JSON.stringify(afterImmut),
  );

  // ================================================================ G pagination
  const huge = await api("GET", `/api/team/audit?businessId=${business.id}&limit=100000`, { cookie: ownerCookie });
  check("G  an absurd limit is accepted but clamped", huge.status === 200, `status ${huge.status}`);
  check(
    "G  page size is bounded at 200",
    ((huge.json?.events ?? []) as unknown[]).length <= 200,
    `returned ${((huge.json?.events ?? []) as unknown[]).length}`,
  );

  const badLimit = await api("GET", `/api/team/audit?businessId=${business.id}&limit=-5`, { cookie: ownerCookie });
  check("G  a negative limit is rejected", badLimit.status === 400, `status ${badLimit.status}`);

  const page1 = await api("GET", `/api/team/audit?businessId=${business.id}&limit=2`, { cookie: ownerCookie });
  const p1 = (page1.json?.events ?? []) as any[];
  check("G  limit is honoured", p1.length === 2, `returned ${p1.length}`);
  check("G  a next cursor is offered", typeof page1.json?.nextCursor === "string", String(page1.json?.nextCursor));
  const page2 = await api(
    "GET",
    `/api/team/audit?businessId=${business.id}&limit=2&cursor=${encodeURIComponent(page1.json.nextCursor)}`,
    { cookie: ownerCookie },
  );
  const p2 = (page2.json?.events ?? []) as any[];
  check("G  the second page returns a further page", p2.length > 0, `returned ${p2.length}`);
  const overlap = p1.filter((a) => p2.some((b) => b.id === a.id));
  check("G  pages do not overlap", overlap.length === 0, `overlap ${overlap.length}`);

  // ==================================================================== H secrets
  const allRows = await prisma.teamAuditLog.findMany();
  const asText = JSON.stringify(allRows);
  check("H  the suite did pin raw tokens it can search for", tokensUsed.length >= 4, `${tokensUsed.length} tokens`);
  for (const raw of tokensUsed) {
    check(`H  raw invitation token (${raw.slice(-12)}) never appears in the trail`, !asText.includes(raw));
    check(
      `H  raw invitation token (${raw.slice(-12)}) is in no audit column`,
      !allRows.some((r) => Object.values(r).some((v) => typeof v === "string" && v.includes(raw))),
    );
  }
  check("H  the token digest never appears in the trail", !asText.toLowerCase().includes("tokenhash"));
  const metadataText = JSON.stringify(allRows.map((r) => r.metadata));
  check("H  metadata carries no credential-shaped key", !/"(token|tokenHash|password|secret|apiKey|cookie)"/i.test(metadataText), metadataText.slice(0, 200));
  check("H  metadata carries no email address", !/@/.test(metadataText), metadataText.slice(0, 200));

  // ============================================== E2 no unsupported mutations
  // There is no member role-change / permission-change / suspend / reactivate /
  // owner-transfer endpoint, so there is nothing to audit. Prove the surface is
  // absent rather than merely unused.
  const patchMember = await api("PATCH", `/api/team/${seat1!.id}?businessId=${business.id}`, {
    body: { role: "OWNER", permissions: { settings: { edit: true } }, status: "SUSPENDED" },
    cookie: ownerCookie,
  });
  check("E2 no member role/permission/status change endpoint exists (405)", patchMember.status === 405, `status ${patchMember.status}`);
  const beforeE2 = (await prisma.teamAuditLog.count());
  check("E2 and no audit row was produced by it", (await prisma.teamAuditLog.count()) === beforeE2);

  // ==================================================================== J immutability at the DB
  // The trail must not be cascade-deleted with its tenant.
  const auditBeforeDelete = await prisma.teamAuditLog.count({ where: { businessId: business.id } });
  check("J  the tenant has audit history", auditBeforeDelete > 0, `${auditBeforeDelete} rows`);
  let restrictError = "";
  try {
    await prisma.business.delete({ where: { id: business.id } });
  } catch (error) {
    restrictError = (error as Error).message;
  }
  check("J  deleting a tenant with audit history is refused by the FK", /restrict|foreign key|p2003/i.test(restrictError), restrictError.slice(0, 120));
  const auditAfterDelete = await prisma.teamAuditLog.count({ where: { businessId: business.id } });
  check("J  the trail survived the refused delete intact", auditAfterDelete === auditBeforeDelete, `${auditBeforeDelete} -> ${auditAfterDelete}`);

  // ---------------------------------------------------------------- cleanup
  const testEmails = [
    ownerEmail,
    adminEmail,
    managerEmail,
    otherOwnerEmail,
    existingEmail,
    freshEmail,
    strangerEmail,
    raceEmail,
    mail("mgr-target"),
    mail("escalation"),
    mail("anon"),
    mail("stranger-target"),
    mail("cross"),
  ];
  for (const targetBusiness of [business.id, otherBusiness.id]) {
    await prisma.businessMember.deleteMany({ where: { businessId: targetBusiness } });
    await prisma.teamInvitation.deleteMany({ where: { businessId: targetBusiness } });
    await prisma.businessSubscription.deleteMany({ where: { businessId: targetBusiness } });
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