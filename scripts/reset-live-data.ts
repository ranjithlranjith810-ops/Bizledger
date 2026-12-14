// One-off live-data reset for the BizLedger database.
//
// GOAL
//   * Keep exactly ONE customer account (RESET_EMAIL), with its password reset
//     to RESET_PASSWORD, verified, platform SUPER_ADMIN.
//   * Delete every other user, their businesses, and all tenant data.
//   * Keep exactly TWO plans: `base` (Free) and `business` (₹500/month, all
//     limits Unlimited) — matching src/lib/plans.ts.
//   * Give the retained account an ACTIVE `business` subscription with
//     renewsAt NULL = perpetual access.
//
// USAGE (from bizledger-master):
//   $env:RESET_EMAIL="owner@example.com"; $env:RESET_PASSWORD="<secret>"
//   npx tsx scripts/reset-live-data.ts            # dry run (rolls back)
//   npx tsx scripts/reset-live-data.ts --apply    # writes changes
//
// The script is idempotent: re-running it converges on the same state.
// It uses DIRECT_URL (not the pooled DATABASE_URL) and bypasses the app's
// dev-database guard, which only applies to the Next.js runtime.

import fs from "node:fs";
import crypto from "node:crypto";
import pg from "pg";
import { hashPassword } from "better-auth/crypto";
import { PLAN_CATALOG, FREE_PLAN_ID } from "../src/lib/plans";

const APPLY = process.argv.includes("--apply");
const TARGET_EMAIL = process.env.RESET_EMAIL ?? "";
const TARGET_PASSWORD = process.env.RESET_PASSWORD ?? "";
if (!TARGET_EMAIL || !TARGET_PASSWORD) {
  throw new Error("RESET_EMAIL and RESET_PASSWORD environment variables are required");
}

function readEnv() {
  const text = fs.readFileSync(new URL("../.env.local", import.meta.url), "utf8");
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim().replace(/^"|"$/g, "");
    out[key] = value;
  }
  return out;
}

const env = readEnv();
const connectionString = env.DIRECT_URL || env.DATABASE_URL;
if (!connectionString) {
  throw new Error("DIRECT_URL / DATABASE_URL missing from .env.local");
}

const client = new pg.Client({ connectionString });

const q = async <T extends pg.QueryResultRow = pg.QueryResultRow>(
  sql: string,
  params: unknown[] = []
): Promise<T[]> => (await client.query<T>(sql, params)).rows;

const scalar = async (sql: string, params: unknown[] = []): Promise<number> => {
  const rows = await q<{ n: string }>(sql, params);
  return Number(rows[0]?.n ?? 0);
};

// Delete-order for tenant data. Invoices go before customer branches (RESTRICT
// on Invoice.customerBranchId), and billing evidence goes before businesses.
const TENANT_DELETE_ORDER = [
  "billing_invoice",
  "payment_record",
  "team_audit_log",
  "team_invitation",
  "invoice",
  "quotation",
  "estimate",
  "purchase_order",
  "customer_branch",
  "business_branch",
  "branch",
  "customer",
  "product",
  "expense",
  "vehicle",
  "financial_year",
  "notification",
  "business_directory_profile",
  "business_member",
  "business_subscription",
] as const;

async function main() {
  await client.connect();
  await client.query("BEGIN");

  // ---------------------------------------------------------------- target
  const targetRows = await q<{ id: string; email: string; name: string }>(
    `select id, email, name from "user" where lower(email) = lower($1)`,
    [TARGET_EMAIL]
  );
  const target = targetRows[0];
  if (!target) throw new Error(`Target user not found: ${TARGET_EMAIL}`);

  const retainedBusinesses = (
    await q<{ id: string; name: string }>(
      `select distinct b.id, b.name
         from business b
         join business_member m on m."businessId" = b.id
        where m."userId" = $1
        order by b.name`,
      [target.id]
    )
  ).map((r) => r.id);

  if (retainedBusinesses.length === 0) {
    throw new Error(
      `Target user ${TARGET_EMAIL} has no business membership; refusing to guess one.`
    );
  }

  const deletedBusinesses = (
    await q<{ id: string }>(
      `select id from business where not (id = any($1::text[])) order by id`,
      [retainedBusinesses]
    )
  ).map((r) => r.id);

  console.log("Target user:", {
    id: target.id,
    email: target.email,
    name: target.name,
  });
  console.log("Retained businesses:", retainedBusinesses.length);
  for (const b of await q<{ id: string; name: string }>(
    `select id, name from business where id = any($1::text[])`,
    [retainedBusinesses]
  )) {
    console.log("  keep", b.id, b.name);
  }
  console.log("Businesses to delete:", deletedBusinesses.length);

  // -------------------------------------------------- pre-flight inventory
  console.log("\nRows to delete (tenant data):");
  for (const table of TENANT_DELETE_ORDER) {
    if (deletedBusinesses.length === 0) {
      console.log(`  ${table}: 0`);
      continue;
    }
    const n = await scalar(
      `select count(*)::text as n from "${table}" where "businessId" = any($1::text[])`,
      [deletedBusinesses]
    );
    console.log(`  ${table}: ${n}`);
  }

  // ------------------------------------------------------- delete tenant data
  for (const table of TENANT_DELETE_ORDER) {
    if (deletedBusinesses.length === 0) continue;
    await client.query(
      `delete from "${table}" where "businessId" = any($1::text[])`,
      [deletedBusinesses]
    );
  }

  // Invitations sent by accounts that are about to be deleted would block the
  // TeamInvitation.invitedByUserId RESTRICT constraint. Keep the target's own.
  await client.query(
    `delete from team_invitation
      where "businessId" = any($1::text[])
        and "invitedByUserId" <> $2`,
    [retainedBusinesses, target.id]
  );

  if (deletedBusinesses.length > 0) {
    await client.query(`delete from business where id = any($1::text[])`, [
      deletedBusinesses,
    ]);
  }

  // --------------------------------------------------- platform admin + user
  // Audit rows reference PlatformAdmin with RESTRICT; clear the trails of the
  // admins we are about to remove, then remove the users themselves.
  await client.query(
    `delete from platform_admin_log
      where "actorAdminId" in (
        select id from platform_admin where "userId" <> $1
      )`,
    [target.id]
  );
  await client.query(`delete from platform_admin where "userId" <> $1`, [
    target.id,
  ]);
  const deletedUsers = await scalar(
    `select count(*)::text as n from "user" where id <> $1`,
    [target.id]
  );
  console.log("\nUsers to delete:", deletedUsers);
  await client.query(`delete from "user" where id <> $1`, [target.id]);

  // ---------------------------------------------------------- target account
  const passwordHash = await hashPassword(TARGET_PASSWORD);
  await client.query(
    `update "user"
        set "emailVerified" = true,
            status = 'ACTIVE',
            "updatedAt" = now()
      where id = $1`,
    [target.id]
  );
  const updatedAccounts = await client.query(
    `update account
        set password = $1, "updatedAt" = now()
      where "userId" = $2 and "providerId" = 'credential'`,
    [passwordHash, target.id]
  );
  if ((updatedAccounts.rowCount ?? 0) === 0) {
    await client.query(
      `insert into account
         (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
       values ($1, $2, 'credential', $2, $3, now(), now())`,
      [`cred_${crypto.randomUUID()}`, target.id, passwordHash]
    );
  }
  await client.query(
    `insert into platform_admin (id, "userId", role, "createdAt")
     values ($1, $2, 'SUPER_ADMIN', now())
     on conflict ("userId") do update set role = 'SUPER_ADMIN'`,
    [`pa_${crypto.randomUUID()}`, target.id]
  );

  // ------------------------------------------------------- target billing
  // Drop old billing evidence for the retained businesses so the retired
  // `enterprise` plan can be removed without violating RESTRICT references.
  const droppedInvoices = await scalar(
    `select count(*)::text as n from billing_invoice where "businessId" = any($1::text[])`,
    [retainedBusinesses]
  );
  const droppedPayments = await scalar(
    `select count(*)::text as n from payment_record where "businessId" = any($1::text[])`,
    [retainedBusinesses]
  );
  console.log("Retained-business billing rows removed:", {
    billing_invoice: droppedInvoices,
    payment_record: droppedPayments,
  });
  await client.query(
    `delete from billing_invoice where "businessId" = any($1::text[])`,
    [retainedBusinesses]
  );
  await client.query(
    `delete from payment_record where "businessId" = any($1::text[])`,
    [retainedBusinesses]
  );
  await client.query(
    `delete from business_subscription
      where "businessId" = any($1::text[])
        and "planId" <> all($2::text[])`,
    [retainedBusinesses, [FREE_PLAN_ID, "business"]]
  );

  // ------------------------------------------------------------ plan catalog
  const keptPlanIds = [FREE_PLAN_ID, "business"];
  for (const plan of PLAN_CATALOG) {
    if (!keptPlanIds.includes(plan.id)) continue;
    await client.query(
      `insert into plan_catalog
         (id, name, description, price, period, "businessNetworkIncluded", limits, active, "updatedAt")
       values ($1, $2, $3, $4, $5, $6, $7::jsonb, true, now())
       on conflict (id) do update set
         name = excluded.name,
         description = excluded.description,
         price = excluded.price,
         period = excluded.period,
         "businessNetworkIncluded" = excluded."businessNetworkIncluded",
         limits = excluded.limits,
         active = true,
         "updatedAt" = now()`,
      [
        plan.id,
        plan.name,
        plan.description,
        plan.price,
        plan.period,
        plan.businessNetworkIncluded,
        JSON.stringify(plan.limits),
      ]
    );
  }
  await client.query(
    `delete from plan_catalog where id <> all($1::text[])`,
    [keptPlanIds]
  );

  // Perpetual Full Access subscription for every retained business.
  for (const businessId of retainedBusinesses) {
    const existing = await q<{ id: string }>(
      `select id from business_subscription
        where "businessId" = $1 and status in ('PENDING', 'ACTIVE')
        order by "createdAt" desc
        limit 1`,
      [businessId]
    );
    if (existing[0]) {
      await client.query(
        `update business_subscription
            set "planId" = 'business',
                status = 'ACTIVE',
                period = 'month',
                "startedAt" = coalesce("startedAt", now()),
                "renewsAt" = null,
                "endedAt" = null,
                "planSnapshot" = null,
                "updatedAt" = now()
          where id = $1`,
        [existing[0].id]
      );
    } else {
      await client.query(
        `insert into business_subscription
           (id, "businessId", "planId", status, period, "startedAt", "updatedAt")
         values ($1, $2, 'business', 'ACTIVE', 'month', now(), now())`,
        [`sub_${crypto.randomUUID()}`, businessId]
      );
    }
  }

  // ------------------------------------------------------------- verification
  for (const table of [
    "user",
    "business",
    "plan_catalog",
    "business_subscription",
    "account",
  ] as const) {
    const n = await scalar(`select count(*)::text as n from "${table}"`);
    console.log(`Final ${table}: ${n}`);
  }
  const plans = await q<{ id: string; name: string; price: string; limits: unknown }>(
    `select id, name, price::text, limits from plan_catalog order by price`
  );
  console.log("Final plans:", plans);

  const finalSubs = await q(
    `select "businessId", "planId", status, period,
            "renewsAt", "startedAt"
       from business_subscription
      order by "createdAt"`
  );
  console.log("Final subscriptions:", finalSubs);

  const finalAdmin = await q(
    `select "userId", role from platform_admin`
  );
  console.log("Final platform admins:", finalAdmin);

  if (APPLY) {
    await client.query("COMMIT");
    console.log("\nAPPLIED — changes committed.");
  } else {
    await client.query("ROLLBACK");
    console.log("\nDRY RUN — rolled back. Re-run with --apply to commit.");
  }
  await client.end();
}

void main().catch(async (error) => {
  await client.query("ROLLBACK").catch(() => undefined);
  console.error("\nFAILED — rolled back:", error);
  process.exitCode = 1;
  await client.end();
});
