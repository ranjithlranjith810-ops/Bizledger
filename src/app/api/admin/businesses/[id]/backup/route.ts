import { NextRequest, NextResponse } from "next/server";
import {
  businessBackupFilename,
  exportAdminBusinessBackup,
} from "@/lib/admin/admin-backup-service";
import { handleApiError } from "@/lib/business/api-error";

// GET /api/admin/businesses/[id]/backup — complete tenant data export.
//   * SUPER_ADMIN only (requirePlatformAdminRole inside the service); anonymous
//     -> 401, non-admin / SUPPORT_ADMIN -> 403.
//   * Returns a downloadable JSON document containing every business-owned
//     record (profile, members, branches, customers, products, financial years,
//     invoices + items, other sales documents, vehicles, expenses, billing) and
//     a per-collection count summary.
//   * Credentials, sessions, webhook ids and raw provider payloads are never
//     included. Unknown business id -> 404. Strictly read-only.
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const backup = await exportAdminBusinessBackup(id);
    return new NextResponse(JSON.stringify(backup, null, 2), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="${businessBackupFilename(
          backup.businessName,
        )}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return handleApiError(error);
  }
}
