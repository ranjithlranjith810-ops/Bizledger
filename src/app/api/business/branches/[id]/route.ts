import { NextRequest, NextResponse } from "next/server";
import {
  deactivateBusinessBranch,
  updateBusinessBranch,
} from "@/lib/branch/branch-service";
import { handleApiError } from "@/lib/business/api-error";

// PATCH /api/business/branches/[id]?businessId=...
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const businessId = request.nextUrl.searchParams.get("businessId") ?? "";
    const body = await request.json().catch(() => ({}));
    const branch = await updateBusinessBranch(businessId, id, body);
    return NextResponse.json({ branch });
  } catch (error) {
    return handleApiError(error);
  }
}

// DELETE /api/business/branches/[id]?businessId=...
// Branches are DEACTIVATED, never hard-deleted: invoices keep a RESTRICT
// reference and historical snapshots depend on the row surviving.
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const businessId = request.nextUrl.searchParams.get("businessId") ?? "";
    const branch = await deactivateBusinessBranch(businessId, id);
    return NextResponse.json({ branch });
  } catch (error) {
    return handleApiError(error);
  }
}
