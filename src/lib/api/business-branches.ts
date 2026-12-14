"use client";

import { http } from "@/lib/api-client";
import type { BusinessBranch, BusinessBranchInput } from "@/types";

// Client for the seller ("company") branch API. `businessId` is always the
// active tenant; the server re-verifies membership and settings permission, so
// a branch id from another business is surfaced as 404 rather than leaking data.
export const businessBranchesApi = {
  list: (businessId: string) =>
    http.get<{ branches: BusinessBranch[] }>("/api/business/branches", {
      businessId,
    }),
  create: (businessId: string, input: BusinessBranchInput) =>
    http.post<{ branch: BusinessBranch }>("/api/business/branches", input, {
      businessId,
    }),
  update: (businessId: string, branchId: string, input: Partial<BusinessBranchInput>) =>
    http.patch<{ branch: BusinessBranch }>(
      `/api/business/branches/${branchId}`,
      input,
      { businessId }
    ),
  deactivate: (businessId: string, branchId: string) =>
    http.del<{ branch: BusinessBranch }>(
      `/api/business/branches/${branchId}`,
      { businessId }
    ),
};
