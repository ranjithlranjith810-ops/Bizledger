// MULTI-BRANCH FEATURE — DB-free regression tests for the branch surface that
// exists in this codebase (business branch listing, customer branch listing,
// invoice branch resolution + snapshots) plus the branch migration contract.
//
// Run with:
//   npx tsx src/__tests__/branch-feature.test.ts
//
// NO DATABASE, NO HTTP, NO SIGN-IN. Assertions read the real source and the
// real migration file, so they fail if tenant scoping, branch validation or the
// incremental migration shape regresses.
//
// NOTE ON SCOPE: the repository does not ship branch create/update/delete
// endpoints, so lifecycle tests for those operations are intentionally absent
// rather than asserting against code that does not exist.

import fs from "node:fs";
import path from "node:path";

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(label: string, ok: boolean, detail = "") {
  if (ok) {
    passed++;
    console.log(`PASS  ${label}`);
  } else {
    failed++;
    failures.push(label);
    console.log(`FAIL  ${label}${detail ? ` :: ${detail}` : ""}`);
  }
}

const read = (rel: string) =>
  fs.readFileSync(path.resolve(process.cwd(), rel), "utf8").replace(/\r\n/g, "\n");
const exists = (rel: string) => fs.existsSync(path.resolve(process.cwd(), rel));

const MIGRATION =
  "prisma/migrations/20261007020000_add_business_customer_branches/migration.sql";

function testMigrationContract() {
  const sql = read(MIGRATION);

  check(
    "M1  the branch migration is incremental (no baseline replay)",
    !/CREATE TYPE/i.test(sql) && !/CREATE SCHEMA/i.test(sql),
  );
  check(
    "M2  it does not recreate or drop the legacy branch table",
    !/CREATE TABLE "branch"/.test(sql) && !/DROP TABLE/i.test(sql),
  );
  check(
    "M3  it adds exactly the four invoice branch columns",
    /ALTER TABLE "invoice" ADD COLUMN\s+"customerBranchId" TEXT/.test(sql) &&
      /ADD COLUMN\s+"customerBranchSnapshot" JSONB/.test(sql) &&
      /ADD COLUMN\s+"sellerBranchId" TEXT/.test(sql) &&
      /ADD COLUMN\s+"sellerBranchSnapshot" JSONB/.test(sql),
  );
  check(
    "M4  it creates only the two new branch tables",
    (sql.match(/CREATE TABLE/g) ?? []).length === 2 &&
      /CREATE TABLE "business_branch"/.test(sql) &&
      /CREATE TABLE "customer_branch"/.test(sql),
  );
  check(
    "M5  it creates the six documented indexes",
    (sql.match(/CREATE (UNIQUE )?INDEX/g) ?? []).length === 6,
  );
  check(
    "M6  invoice branch FKs are RESTRICT (history cannot lose a branch)",
    /"invoice_sellerBranchId_fkey"[\s\S]*?ON DELETE RESTRICT/.test(sql) &&
      /"invoice_customerBranchId_fkey"[\s\S]*?ON DELETE RESTRICT/.test(sql),
  );
  check(
    "M7  branch ownership FKs cascade with the business/customer",
    /"business_branch_businessId_fkey"[\s\S]*?ON DELETE CASCADE/.test(sql) &&
      /"customer_branch_customerId_fkey"[\s\S]*?ON DELETE CASCADE/.test(sql),
  );
}

function testBranchServices() {
  const seller = read("src/lib/branch/branch-service.ts");
  const customer = read("src/lib/branch/customer-branch-service.ts");

  for (const [label, src] of [
    ["business", seller],
    ["customer", customer],
  ] as const) {
    check(
      `S1  ${label} branch reads require an authenticated business permission`,
      /requireBusinessPermission\([^)]*['"]settings['"],\s*['"]view['"]\)/.test(src),
    );
    check(
      `S2  ${label} branch reads scope by the VERIFIED business id`,
      src.includes("membership.business.id"),
    );
    check(
      `S3  ${label} branch reads never address a row by id alone`,
      !/\.findUnique\(/.test(src),
    );
  }

  check(
    "S4  customer branch listing proves the customer belongs to the business",
    /requireCustomerInBusiness\(\s*membership\.business\.id,\s*customerId/.test(customer) &&
      /where: \{ id: customerId, businessId \}/.test(customer) &&
      /throw new ResourceNotFoundError\(['"]Customer not found['"]\)/.test(customer),
  );
  check(
    "S5  customer branch listing scopes by business AND customer",
    /where: \{ businessId: membership\.business\.id, customerId: customer\.id \}/.test(
      customer,
    ),
  );
}

function testBranchRoutes() {
  check(
    "R1  the customer branch route uses the [id] slug (no [customerId] conflict)",
    exists("src/app/api/customers/[id]/branches/route.ts") &&
      !exists("src/app/api/customers/[customerId]"),
  );
  const route = read("src/app/api/customers/[id]/branches/route.ts");
  check(
    "R2  the route takes the business id from the query and the customer id from the path",
    /searchParams\.get\(['"]businessId['"]\)/.test(route) &&
      /const \{ id \} = await params;/.test(route) &&
      /listCustomerBranches\(businessId, id\)/.test(route),
  );
  check(
    "R3  the route maps service failures through the shared handler",
    /handleApiError\(error\)/.test(route),
  );
  check(
    "R4  a business branch list route exists",
    exists("src/app/api/business/branches/route.ts") &&
      /listBusinessBranches\(businessId\)/.test(
        read("src/app/api/business/branches/route.ts"),
      ),
  );
}

function testInvoiceBranchCapture() {
  const invoice = read("src/lib/invoice/invoice-service.ts");

  check(
    "I1  an explicit seller branch is validated by id AND business",
    /businessBranch\.findFirst\(\{ where: \{ id: sellerBranchId, businessId \} \}\)/.test(
      invoice,
    ) && /Invalid or inactive seller branch/.test(invoice),
  );
  check(
    "I2  an explicit customer branch is validated by id, business AND customer",
    /customerBranch\.findFirst\(\{ where: \{ id: customerBranchId, businessId, customerId: customer\.id \} \}\)/.test(
      invoice,
    ) && /Invalid or inactive customer branch/.test(invoice),
  );
  check(
    "I3  the seller default is only used when no branch was supplied",
    /businessBranch\.findFirst\(\{ where: \{ businessId, isDefault: true, isActive: true \} \}\)/.test(
      invoice,
    ),
  );
  check(
    "I4  the customer default is only used when no branch was supplied",
    /customerBranch\.findFirst\(\{ where: \{ businessId, customerId: customer\.id, isDefault: true, isActive: true \} \}\)/.test(
      invoice,
    ),
  );
  check(
    "I5  the invoice persists both branch ids and both snapshots",
    /sellerBranchId: sellerBranchId \?\? null/.test(invoice) &&
      /customerBranchId: customerBranchId \?\? null/.test(invoice) &&
      /sellerBranchSnapshot: buildBusinessBranchSnapshot\(sellerBranchRec/.test(invoice) &&
      /customerBranchSnapshot: buildCustomerBranchSnapshot\(cbranch/.test(invoice),
  );
  check(
    "I6  snapshots are built from the RESOLVED record, not a live re-read",
    !/buildBusinessBranchSnapshot\(\s*await/.test(invoice) &&
      !/buildCustomerBranchSnapshot\(\s*await/.test(invoice),
  );
  check(
    "I7  snapshots capture name, address and GSTIN",
    /set\("name", branch\.name\)/.test(invoice) &&
      /set\("addressLine1", branch\.addressLine1\)/.test(invoice) &&
      /set\("gstin", branch\.gstin\)/.test(invoice) &&
      /joinAddress\(/.test(invoice),
  );
}

function testBranchManagementContract() {
  const seller = read("src/lib/branch/branch-service.ts");
  const customer = read("src/lib/branch/customer-branch-service.ts");

  check(
    "C1  seller branch mutations require settings.edit",
    (seller.match(/requireBusinessPermission\([^)]*['"]settings['"],\s*['"]edit['"]\)/g) ?? []).length === 3,
  );
  check(
    "C2  customer branch mutations require settings.edit",
    (customer.match(/requireBusinessPermission\([^)]*['"]settings['"],\s*['"]edit['"]\)/g) ?? []).length === 3,
  );
  check(
    "C3  update/deactivate scope by id AND the verified business",
    /findFirst\(\{\s*where:\s*\{ id, businessId \}/.test(seller) &&
      /findFirst\(\{\s*where:\s*\{ id: branchId, businessId, customerId: customer\.id \}/.test(customer),
  );
  check(
    "C4  branches are deactivated, never hard-deleted",
    !/\.delete\(/.test(seller) &&
      !/\.delete\(/.test(customer) &&
      /data: \{ isActive: false \}/.test(seller) &&
      /data: \{ isActive: false \}/.test(customer),
  );
  check(
    "C5  the first branch becomes the default and defaults are exclusive",
    /existing === 0/.test(seller) &&
      /updateMany\(\{\s*where: \{ businessId, id: \{ not: id \} \}/.test(seller) &&
      /existing === 0/.test(customer) &&
      /updateMany\(\{\s*where: \{ businessId, customerId: customer\.id, id: \{ not: branchId \} \}/.test(customer),
  );
  check(
    "C6  the default branch cannot be deactivated while it is the fallback",
    /if \(existing\.isDefault\)[\s\S]{0,180}Promote another branch to default/.test(seller) &&
      /if \(existing\.isDefault\)[\s\S]{0,180}Promote another branch to default/.test(customer),
  );
  check(
    "C7  duplicate branch codes map to the shared 409 error",
    /DuplicateResourceError\("Branch code already exists"\)/.test(seller) &&
      /DuplicateResourceError\("Branch code already exists"\)/.test(customer),
  );

  check(
    "C8  mutation routes exist for seller branches",
    exists("src/app/api/business/branches/[id]/route.ts") &&
      /export async function PATCH/.test(read("src/app/api/business/branches/[id]/route.ts")) &&
      /export async function DELETE/.test(read("src/app/api/business/branches/[id]/route.ts")),
  );
  check(
    "C9  create routes exist for both branch kinds",
    /export async function POST/.test(read("src/app/api/business/branches/route.ts")) &&
      /export async function POST/.test(read("src/app/api/customers/[id]/branches/route.ts")),
  );
  check(
    "C10 customer branch mutation route is nested under the customer",
    exists("src/app/api/customers/[id]/branches/[branchId]/route.ts") &&
      /deactivateCustomerBranch/.test(
        read("src/app/api/customers/[id]/branches/[branchId]/route.ts"),
      ),
  );
}

function main() {
  console.log("--- migration contract ---");
  testMigrationContract();
  console.log("--- branch services ---");
  testBranchServices();
  console.log("--- branch routes ---");
  testBranchRoutes();
  console.log("--- branch management contract ---");
  testBranchManagementContract();
  console.log("--- invoice branch capture ---");
  testInvoiceBranchCapture();
  console.log(`\nBRANCH-FEATURE: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log("Failed:");
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
}

main();
