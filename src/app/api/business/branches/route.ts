import { NextRequest, NextResponse } from "next/server";
import {
  createBusinessBranch,
  listBusinessBranches,
} from "@/lib/branch/branch-service";
import { handleApiError } from "@/lib/business/api-error";

// GET /api/business/branches?businessId=...
export async function GET(request: NextRequest) {
  try {
    const businessId = request.nextUrl.searchParams.get("businessId") ?? "";
    const branches = await listBusinessBranches(businessId);
    return NextResponse.json({ branches }, { status: 200 });
  } catch (error) {
    return handleApiError(error);
  }
}

// POST /api/business/branches?businessId=...
export async function POST(request: NextRequest) {
  try {
    const businessId = request.nextUrl.searchParams.get("businessId") ?? "";
    const body = await request.json().catch(() => ({}));
    const branch = await createBusinessBranch(businessId, body);
    return NextResponse.json({ branch }, { status: 201 });
  } catch (error) {
    return handleApiError(error);
  }
}
