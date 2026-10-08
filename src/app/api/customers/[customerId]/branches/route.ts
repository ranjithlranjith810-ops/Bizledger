
import { NextRequest, NextResponse } from 'next/server';
import { listCustomerBranches } from '@/lib/branch/customer-branch-service';
import { handleApiError } from '@/lib/business/api-error';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ customerId: string }> }
) {
  try {
    const { customerId } = await params;
    const businessId = request.nextUrl.searchParams.get('businessId') ?? '';
    const branches = await listCustomerBranches(businessId, customerId);
    return NextResponse.json({ branches }, { status: 200 });
  } catch (error) {
    return handleApiError(error);
  }
}
