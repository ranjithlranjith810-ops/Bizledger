import { NextRequest, NextResponse } from "next/server";
import { listTeamAuditEvents } from "@/lib/team/team-audit-service";
import { handleApiError } from "@/lib/business/api-error";

// GET /api/team/audit?businessId=... — this business's team-security audit trail,
// newest first.
//
//   * OWNER and ADMIN may read; anonymous -> 401; signed-in non-member of the
//     requested business -> 404 (BusinessNotFoundError); a MANAGER/STAFF member ->
//     403. Roles come from the server session and the membership row, never the
//     browser.
//   * `businessId` is a QUERY PARAMETER, but it is only ever used as the *input* to
//     the existing authorization layer. The query is then filtered by the id that
//     layer proved the caller belongs to, so supplying another tenant's id returns
//     nothing from that tenant — the request 404s before any row is read.
//   * Page size is clamped server-side (`limit`, max TEAM_AUDIT_MAX_LIMIT) and
//     `cursor` keyset-paginates.
//   * Strictly READ-ONLY. There is no update and no delete path for `team_audit_log`
//     anywhere in the application, and every mutating verb is refused below.
export async function GET(request: NextRequest) {
  try {
    const params = request.nextUrl.searchParams;
    const result = await listTeamAuditEvents(params.get("businessId") ?? "", {
      limit: params.get("limit"),
      cursor: params.get("cursor"),
    });
    return NextResponse.json(result);
  } catch (error) {
    return handleApiError(error);
  }
}

// The audit trail is append-only. These exist only to answer 405 explicitly rather
// than falling through to a 404, so a caller (or a future refactor) gets an
// unambiguous "this resource does not accept writes".
export async function POST() {
  return NextResponse.json({ error: "Method not allowed" }, { status: 405 });
}
export async function PATCH() {
  return NextResponse.json({ error: "Method not allowed" }, { status: 405 });
}
export async function PUT() {
  return NextResponse.json({ error: "Method not allowed" }, { status: 405 });
}
export async function DELETE() {
  return NextResponse.json({ error: "Method not allowed" }, { status: 405 });
}