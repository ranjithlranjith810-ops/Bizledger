// Resend webhook — header compatibility + processResendWebhook flow.
//
// The production defect this pins:
//
//   Resend signs deliveries with the Svix-branded header names (svix-id /
//   svix-timestamp / svix-signature), but the route read only the Standard
//   Webhooks names (webhook-*). Every Resend delivery therefore arrived with
//   three empty strings, and `processResendWebhook` rejected it as a missing
//   signature:
//
//     ValidationError("Invalid webhook payload") -> HTTP 400
//
//   Nothing was persisted, which is why production `webhook_event` held zero
//   real Resend rows. `email.delivery_delayed` was never the problem — it is a
//   supported KNOWN_EMAIL_EVENTS member.
//
// What is proven here:
//   * both header families work end to end, through the real route handler
//   * svix-* takes precedence when both families are present
//   * verification is NOT weakened: the HMAC still covers the raw body, the
//     5-minute tolerance is unchanged, and a wrong secret / stale timestamp /
//     missing signature / tampered body all still fail
//   * duplicate webhook ids stay idempotent (one row, DUPLICATE on replay)
//   * email.delivery_delayed is accepted; unsupported types keep returning 200
//
// Run (disposable database only — never DATABASE_URL from .env.local):
//
//   . C:\Users\BALAJI\AppData\Local\Temp\opencode\testdb-test.ps1
//   npx tsx --conditions=react-server src/__tests__/resend-webhook-headers.test.ts
//
// This suite writes rows, so it uses the shared fail-closed guard in
// ./helpers/require-test-database.ts: TEST_DATABASE_URL must be present and
// must not resolve to the development target. The suite then points
// DATABASE_URL at that same disposable target BEFORE anything imports
// @/lib/prisma, so the service under test and the assertions share one store.

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { Webhook } from "standardwebhooks";
import { requireTestDatabase } from "./helpers/require-test-database";

type Service = typeof import("../lib/email/resend-webhook-service");
type Route = typeof import("../app/api/webhooks/resend/route");
type Prisma = typeof import("../lib/prisma")["prisma"];

// Throwaway secrets. The real RESEND_WEBHOOK_SECRET is never read, printed,
// or asserted on — these prove behaviour without touching a live credential.
const SECRET = "whsec_" + Buffer.from("resend-webhook-headers-suite-secret").toString("base64");
const WRONG_SECRET = "whsec_" + Buffer.from("resend-webhook-headers-WRONG-!!!!").toString("base64");

const ORIGIN = "https://bizledger.dev/api/webhooks/resend";
const RUN = `wh-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const NOW = () => Math.floor(Date.now() / 1000);

let svc: Service;
let route: Route;
let prisma: Prisma;
let secretWasSet = false;
const originalSecret = process.env.RESEND_WEBHOOK_SECRET;

const eventBody = (type: string, emailId: string) =>
  JSON.stringify({
    type,
    created_at: "2026-10-07T00:00:00.000Z",
    data: {
      created_at: "2026-10-07T00:00:00.000Z",
      email_id: emailId,
      subject: "Automated notice",
    },
  });

// Deliberately valid JSON with no top-level `type` -> MALFORMED_PAYLOAD.
const noTypeBody = JSON.stringify({ data: { email_id: `${RUN}-notype` } });

const sign = (secret: string, id: string, ts: number, body: string) =>
  new Webhook(secret).sign(id, new Date(ts * 1000), body);

/** Drives the REAL route handler with an explicit header set. */
async function post(headers: Record<string, string>, body: string) {
  const request = new NextRequest(ORIGIN, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
  const res = await route.POST(request);
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

const svix = (id: string, ts: number, signature: string) => ({
  "svix-id": id,
  "svix-timestamp": String(ts),
  "svix-signature": signature,
});

const classic = (id: string, ts: number, signature: string) => ({
  "webhook-id": id,
  "webhook-timestamp": String(ts),
  "webhook-signature": signature,
});

async function rowsFor(...ids: string[]) {
  return prisma.webhookEvent.findMany({
    where: { eventId: { in: ids } },
    select: { eventId: true, eventType: true, processed: true, error: true },
    orderBy: { createdAt: "asc" },
  });
}

before(async () => {
  requireTestDatabase();
  // Redirect the app's Prisma client to the disposable target BEFORE the first
  // import that constructs a client. set after the guard, so the guard still
  // compares the suite target against the real development target.
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL as string;

  if (originalSecret === undefined) secretWasSet = true;
  process.env.RESEND_WEBHOOK_SECRET = SECRET;

  svc = await import("../lib/email/resend-webhook-service");
  route = await import("../app/api/webhooks/resend/route");
  ({ prisma } = await import("../lib/prisma"));
});

after(async () => {
  // Leave no residue behind: every row this suite created carries the RUN prefix.
  if (prisma) {
    await prisma.webhookEvent.deleteMany({ where: { eventId: { startsWith: RUN } } });
    await prisma.$disconnect();
  }
  if (secretWasSet) delete process.env.RESEND_WEBHOOK_SECRET;
  else process.env.RESEND_WEBHOOK_SECRET = originalSecret;
});

describe("header compatibility", () => {
  it("A. svix-* headers + valid signature -> 200 and the event is persisted", async () => {
    const id = `${RUN}-a`;
    const body = eventBody("email.sent", `${RUN}-email-a`);
    const out = await post(svix(id, NOW(), sign(SECRET, id, NOW(), body)), body);

    assert.equal(out.status, 200);
    assert.deepEqual(out.json, { received: true });

    const rows = await rowsFor(id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.eventType, "email.sent");
    assert.equal(rows[0]!.processed, true);
    assert.equal(rows[0]!.error, "SUCCESS");
  });

  it("B. webhook-* headers + valid signature -> 200 and the event is persisted", async () => {
    const id = `${RUN}-b`;
    const body = eventBody("email.delivered", `${RUN}-email-b`);
    const out = await post(classic(id, NOW(), sign(SECRET, id, NOW(), body)), body);

    assert.equal(out.status, 200);
    assert.deepEqual(out.json, { received: true });

    const rows = await rowsFor(id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.eventType, "email.delivered");
    assert.equal(rows[0]!.error, "SUCCESS");
  });

  it("C1. both families present -> svix-* wins (valid svix, garbage webhook)", async () => {
    const id = `${RUN}-c1`;
    const body = eventBody("email.sent", `${RUN}-email-c1`);
    const out = await post(
      {
        ...svix(id, NOW(), sign(SECRET, id, NOW(), body)),
        ...classic(`${id}-other`, NOW(), "v1,not-a-real-signature"),
      },
      body,
    );

    assert.equal(out.status, 200);
    assert.equal((await rowsFor(id)).length, 1);
    assert.equal((await rowsFor(`${id}-other`)).length, 0);
  });

  it("C2. both families present -> svix-* wins (garbage svix, valid webhook)", async () => {
    const id = `${RUN}-c2`;
    const body = eventBody("email.sent", `${RUN}-email-c2`);
    const out = await post(
      {
        ...svix(id, NOW(), "v1,not-a-real-signature"),
        ...classic(id, NOW(), sign(SECRET, id, NOW(), body)),
      },
      body,
    );

    // The svix-* value is preferred, so verification fails rather than falling
    // through to the (correct) webhook-* pair.
    assert.equal(out.status, 400);
    assert.deepEqual(out.json, { error: "Invalid webhook payload" });
    assert.equal((await rowsFor(id)).length, 0);
  });

  it("D. missing signature headers -> existing validation failure (400)", async () => {
    const out = await post({}, eventBody("email.sent", `${RUN}-email-d`));
    assert.equal(out.status, 400);
    assert.deepEqual(out.json, { error: "Invalid webhook payload" });
  });

  it("D2. empty svix-* values are not treated as present", async () => {
    const out = await post(
      { "svix-id": "", "svix-timestamp": "", "svix-signature": "" },
      eventBody("email.sent", `${RUN}-email-d2`),
    );
    assert.equal(out.status, 400);
    assert.deepEqual(out.json, { error: "Invalid webhook payload" });
  });
});

describe("signature verification is unchanged", () => {
  it("E. invalid signature (signed with a different secret) -> INVALID_SIGNATURE", async () => {
    const id = `${RUN}-e`;
    const ts = NOW();
    const body = eventBody("email.sent", `${RUN}-email-e`);
    const result = await svc.processResendWebhook({
      rawBody: body,
      headers: { id, timestamp: String(ts), signature: sign(WRONG_SECRET, id, ts, body) },
    });
    assert.deepEqual(result, { status: 400, reason: "INVALID_SIGNATURE" });
    assert.equal((await rowsFor(id)).length, 0);
  });

  it("E2. supplying webhook-* headers cannot bypass verification", async () => {
    const id = `${RUN}-e2`;
    const ts = NOW();
    const body = eventBody("email.sent", `${RUN}-email-e2`);
    // Attacker-controlled names, attacker-controlled values, wrong key.
    const out = await post(classic(id, ts, sign(WRONG_SECRET, id, ts, body)), body);
    assert.equal(out.status, 400);
    assert.deepEqual(out.json, { error: "Invalid webhook payload" });
    assert.equal((await rowsFor(id)).length, 0);
  });

  it("F. stale timestamp (10 min old) -> INVALID_SIGNATURE", async () => {
    const id = `${RUN}-f`;
    const ts = NOW() - 600;
    const body = eventBody("email.sent", `${RUN}-email-f`);
    const result = await svc.processResendWebhook({
      rawBody: body,
      headers: { id, timestamp: String(ts), signature: sign(SECRET, id, ts, body) },
    });
    assert.deepEqual(result, { status: 400, reason: "INVALID_SIGNATURE" });
    assert.equal((await rowsFor(id)).length, 0);
  });

  it("F2. a timestamp inside the 5-minute tolerance is still accepted", async () => {
    const id = `${RUN}-f2`;
    const ts = NOW() - 120;
    const body = eventBody("email.sent", `${RUN}-email-f2`);
    const result = await svc.processResendWebhook({
      rawBody: body,
      headers: { id, timestamp: String(ts), signature: sign(SECRET, id, ts, body) },
    });
    assert.deepEqual(result, { status: 200, reason: "SUCCESS" });
  });

  it("F3. missing signature value -> ValidationError (existing behaviour)", async () => {
    const id = `${RUN}-f3`;
    const ts = NOW();
    await assert.rejects(
      () =>
        svc.processResendWebhook({
          rawBody: eventBody("email.sent", `${RUN}-email-f3`),
          headers: { id, timestamp: String(ts), signature: "" },
        }),
      (err: unknown) =>
        err instanceof Error &&
        err.name === "ValidationError" &&
        err.message === "Invalid webhook payload",
    );
  });

  it("G1. the HMAC covers the RAW body, not a re-serialisation", async () => {
    const id = `${RUN}-g1`;
    const ts = NOW();
    const body = eventBody("email.sent", `${RUN}-email-g1`);
    const tampered = JSON.stringify(JSON.parse(body), null, 2); // same data, different bytes
    assert.notEqual(tampered, body);

    const result = await svc.processResendWebhook({
      rawBody: tampered,
      headers: { id, timestamp: String(ts), signature: sign(SECRET, id, ts, body) },
    });
    assert.deepEqual(result, { status: 400, reason: "INVALID_SIGNATURE" });
    assert.equal((await rowsFor(id)).length, 0);
  });

  it("G2. valid signature + malformed payload -> MALFORMED_PAYLOAD, row persisted", async () => {
    const id = `${RUN}-g2`;
    const ts = NOW();
    const result = await svc.processResendWebhook({
      rawBody: noTypeBody,
      headers: { id, timestamp: String(ts), signature: sign(SECRET, id, ts, noTypeBody) },
    });
    assert.deepEqual(result, { status: 400, reason: "MALFORMED_PAYLOAD" });

    const rows = await rowsFor(id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.processed, false);
    assert.equal(rows[0]!.error, "MALFORMED_PAYLOAD");
  });
});

describe("event handling", () => {
  it("H. email.delivery_delayed is accepted and persisted", async () => {
    const id = `${RUN}-h`;
    const body = eventBody("email.delivery_delayed", `${RUN}-email-h`);
    const out = await post(svix(id, NOW(), sign(SECRET, id, NOW(), body)), body);

    assert.equal(out.status, 200);
    assert.deepEqual(out.json, { received: true });

    const rows = await rowsFor(id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.eventType, "email.delivery_delayed");
    assert.equal(rows[0]!.error, "SUCCESS");
    assert.equal(rows[0]!.processed, true);
  });

  it("I. duplicate event id -> idempotent success, exactly one row", async () => {
    const id = `${RUN}-i`;
    const ts = NOW();
    const body = eventBody("email.delivered", `${RUN}-email-i`);
    const headers = { id, timestamp: String(ts), signature: sign(SECRET, id, ts, body) };

    const first = await svc.processResendWebhook({ rawBody: body, headers });
    const second = await svc.processResendWebhook({ rawBody: body, headers });

    assert.deepEqual(first, { status: 200, reason: "SUCCESS" });
    assert.deepEqual(second, { status: 200, reason: "DUPLICATE" });

    assert.equal(await prisma.webhookEvent.count({ where: { eventId: id } }), 1);

    // The same replay through the route is also a 200, so Resend stops retrying.
    const replay = await post(svix(id, NOW(), sign(SECRET, id, NOW(), body)), body);
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.json, { received: true });
    assert.equal(await prisma.webhookEvent.count({ where: { eventId: id } }), 1);
  });

  it("J. unsupported event type -> 200 with UNHANDLED_EVENT_TYPE (unchanged)", async () => {
    const id = `${RUN}-j`;
    const body = eventBody("contact.created", `${RUN}-email-j`);
    const out = await post(svix(id, NOW(), sign(SECRET, id, NOW(), body)), body);

    assert.equal(out.status, 200);
    assert.deepEqual(out.json, { received: true });

    const rows = await rowsFor(id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.processed, true);
    assert.equal(rows[0]!.error, "UNHANDLED_EVENT_TYPE");
  });
});
