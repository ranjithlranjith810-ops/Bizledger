import { prisma } from '@/lib/prisma';
import { requireBusinessPermission } from '@/lib/business/business-service';
import { ValidationError } from '@/lib/business/api-error';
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
export async function listBusinessBranches(businessId: string) {
  const membership = await requireBusinessPermission(businessId, 'settings', 'view');
  const branches = await prisma.businessBranch.findMany({
    where: { businessId: membership.business.id },
    orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
  });
  return branches;
}
