import { NextRequest, NextResponse } from "next/server";
import {
  deactivateCustomerBranch,
  updateCustomerBranch,
} from "@/lib/branch/customer-branch-service";
import { handleApiError } from "@/lib/business/api-error";

// PATCH /api/customers/[id]/branches/[branchId]?businessId=...
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; branchId: string }> },
) {
  try {
    const { id, branchId } = await params;
    const businessId = request.nextUrl.searchParams.get("businessId") ?? "";
    const body = await request.json().catch(() => ({}));
    const branch = await updateCustomerBranch(businessId, id, branchId, body);
    return NextResponse.json({ branch });
  } catch (error) {
    return handleApiError(error);
  }
}

// DELETE /api/customers/[id]/branches/[branchId]?businessId=...
// Deactivation only: invoices keep a RESTRICT reference and their snapshots.
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; branchId: string }> },
) {
  try {
    const { id, branchId } = await params;
    const businessId = request.nextUrl.searchParams.get("businessId") ?? "";
    const branch = await deactivateCustomerBranch(businessId, id, branchId);
    return NextResponse.json({ branch });
  } catch (error) {
    return handleApiError(error);
  }
}
