import { NextRequest, NextResponse } from "next/server";
import {
  processResendWebhook,
  ResendConfigError,
} from "@/lib/email/resend-webhook-service";
import { handleApiError } from "@/lib/business/api-error";

// POST /api/webhooks/resend — Resend delivery-event webhook (Standard Webhooks
// / Svix signature).
//
//   Auth:        NONE (no Better Auth). Authority = Standard Webhooks (Svix)
//                HMAC-SHA256 signed message over the raw body using
//                RESEND_WEBHOOK_SECRET.
//   Body:        read as RAW TEXT (request.text()) and signed as-is.
//   Headers:     Resend signs with the Svix-branded names, so svix-id,
//                svix-timestamp and svix-signature are read first; the
//                Standard Webhooks aliases webhook-id / webhook-timestamp /
//                webhook-signature are accepted as a fallback. Each value is
//                required (id = idempotency key, timestamp = 5-min tolerance
//                window, signature = HMAC).
//
//                Only the header NAMES are aliased. Every value still feeds the
//                same HMAC over `${id}.${timestamp}.${rawBody}`, so supplying
//                the alternative family cannot forge a delivery: without
//                RESEND_WEBHOOK_SECRET the computed signature cannot match.
//   Responses:   minimal `{ received: true }` (200) for every durable outcome;
//                generic 400 for invalid signature/malformed payload; 503 when
//                RESEND_WEBHOOK_SECRET is not configured; 500+ for retryable
//                DB failures. No records, ids, signatures, or secrets echoed.
//
// The App Router returns 405 automatically for non-POST methods.

/**
 * Reads one signature header under either supported name family.
 *
 * Resend's deliveries carry the Svix-branded names (`svix-*`); the Standard
 * Webhooks spec calls the same three values `webhook-*`. Reading only one
 * family left the other producer with empty strings, which the service rejects
 * as a missing signature. `svix-*` wins when both are present, because that is
 * the family Resend actually sends.
 *
 * Names only are aliased — see the header note above for why this cannot
 * weaken verification.
 */
function signatureHeader(request: NextRequest, name: string): string {
  return (
    request.headers.get(`svix-${name}`)?.trim() ||
    request.headers.get(`webhook-${name}`)?.trim() ||
    ""
  );
}

export async function POST(request: NextRequest) {
  try {
    const rawBody = await request.text();
    const id = signatureHeader(request, "id");
    const timestamp = signatureHeader(request, "timestamp");
    const signature = signatureHeader(request, "signature");

    const result = await processResendWebhook({
      rawBody,
      headers: { id, timestamp, signature },
    });

    if (result.status === 400) {
      return NextResponse.json({ error: "Invalid webhook payload" }, { status: 400 });
    }
    return NextResponse.json({ received: true }, { status: 200 });
  } catch (error) {
    if (error instanceof ResendConfigError) {
      return NextResponse.json(
        { error: "Email webhook is not configured" },
        { status: 503 },
      );
    }
    return handleApiError(error);
  }
}