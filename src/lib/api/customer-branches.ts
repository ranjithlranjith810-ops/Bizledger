"use client";

import { http } from "@/lib/api-client";
import type { CustomerBranch, CustomerBranchInput } from "@/types";

// Client for the customer "ship-to" branch API. `businessId` is always the
// active tenant; the server re-verifies membership and customer ownership, so a
// branch id from another business is surfaced as 404 rather than leaking data.
export const customerBranchesApi = {
  list: (businessId: string, customerId: string) =>
    http.get<{ branches: CustomerBranch[] }>(
      `/api/customers/${customerId}/branches`,
      { businessId }
    ),
  create: (businessId: string, customerId: string, input: CustomerBranchInput) =>
    http.post<{ branch: CustomerBranch }>(
      `/api/customers/${customerId}/branches`,
      input,
      { businessId }
    ),
  update: (
    businessId: string,
    customerId: string,
    branchId: string,
    input: Partial<CustomerBranchInput>
  ) =>
    http.patch<{ branch: CustomerBranch }>(
      `/api/customers/${customerId}/branches/${branchId}`,
      input,
      { businessId }
    ),
  deactivate: (businessId: string, customerId: string, branchId: string) =>
    http.del<{ branch: CustomerBranch }>(
      `/api/customers/${customerId}/branches/${branchId}`,
      { businessId }
    ),
};
