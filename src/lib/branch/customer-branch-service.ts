import { prisma } from '@/lib/prisma';
import { requireBusinessPermission } from '@/lib/business/business-service';
import { ValidationError, ResourceNotFoundError } from '@/lib/business/api-error';

const MAX_STR = 255;

function str(v: unknown): string | undefined {
  if (v == null) return undefined;
  const s = String(v).trim();
  return s === '' ? undefined : s;
}

function short(v: unknown): string | undefined {
  const s = str(v);
  if (s && s.length > MAX_STR) throw new ValidationError('Value is too long');
  return s;
}

export async function listCustomerBranches(businessId: string, customerId: string) {
  const membership = await requireBusinessPermission(businessId, 'settings', 'view');
  const customer = await prisma.customer.findFirst({
    where: { id: customerId, businessId: membership.business.id },
  });
  if (!customer) throw new ResourceNotFoundError('Customer not found');
  const branches = await prisma.customerBranch.findMany({
    where: { businessId: membership.business.id, customerId: customer.id },
    orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
  });
  return branches;
}
