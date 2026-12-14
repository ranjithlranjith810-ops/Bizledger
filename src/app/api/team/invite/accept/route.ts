import { NextRequest, NextResponse } from "next/server";
import {
  acceptTeamInvitation,
  getInvitationPreview,
} from "@/lib/team/team-invitation-service";
import { handleApiError, ValidationError } from "@/lib/business/api-error";
import { enforceRateLimit } from "@/lib/rate-limit";

// GET  /api/team/invite/accept?token=... — read-only preview of an invitation.
// POST /api/team/invite/accept             — the canonical acceptance transition.
//
// GET deliberately cannot accept: it is what the emailed link hits first (often
// more than once, and often from a mail scanner that prefetches links), so it
// only renders what the invitee is being offered. Only the authenticated POST
// consumes the token and grants the seat.

export async function GET(request: NextRequest) {
  try {
    const token = request.nextUrl.searchParams.get("token") ?? "";
    const invitation = await getInvitationPreview(token);
    return NextResponse.json({ invitation });
  } catch (error) {
    return handleApiError(error);
  }
}

export async function POST(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "team-invite-accept");
    if (limited) return limited;
    const body = await request.json().catch(() => ({}));
    const token = typeof body?.token === "string" ? body.token : "";
    if (!token) throw new ValidationError("token is required");
    const member = await acceptTeamInvitation(token);
    return NextResponse.json({ member });
  } catch (error) {
    return handleApiError(error);
  }
}
