import { NextRequest, NextResponse } from 'next/server';
import { listBusinessBranches } from '@/lib/branch/branch-service';
import { handleApiError } from '@/lib/business/api-error';

export async function GET(request: NextRequest) {
  try {
    const businessId = request.nextUrl.searchParams.get('businessId') ?? '';
    const branches = await listBusinessBranches(businessId);
    return NextResponse.json({ branches }, { status: 200 });
  } catch (error) {
    return handleApiError(error);
  }
}
