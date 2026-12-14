import { NextRequest, NextResponse } from "next/server";
import {
  createCustomerBranch,
  listCustomerBranches,
} from "@/lib/branch/customer-branch-service";
import { handleApiError } from "@/lib/business/api-error";

// GET /api/customers/[id]/branches?businessId=...
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const businessId = request.nextUrl.searchParams.get("businessId") ?? "";
    const branches = await listCustomerBranches(businessId, id);
    return NextResponse.json({ branches }, { status: 200 });
  } catch (error) {
    return handleApiError(error);
  }
}

// POST /api/customers/[id]/branches?businessId=...
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const businessId = request.nextUrl.searchParams.get("businessId") ?? "";
    const body = await request.json().catch(() => ({}));
    const branch = await createCustomerBranch(businessId, id, body);
    return NextResponse.json({ branch }, { status: 201 });
  } catch (error) {
    return handleApiError(error);
  }
}
