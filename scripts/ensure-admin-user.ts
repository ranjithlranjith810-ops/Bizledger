// Ensure a customer-app account can sign in to the Admin Console.
//
// GOAL
//   * Create (or update) a customer-app account with a known password, verified
//     email, and ACTIVE status.
//   * Grant it platform SUPER_ADMIN so the admin console (/api/admin/me) accepts
//     the same Better Auth session used by the customer login page.
//
// USAGE (from bizledger-master):
//   $env:ADMIN_EMAIL="admin@example.com"; $env:ADMIN_PASSWORD="<secret>"
//   npx tsx scripts/ensure-admin-user.ts            # dry run (rolls back)
//   npx tsx scripts/ensure-admin-user.ts --apply    # writes changes
//
// Credentials are read from the environment and are NEVER committed.
// Idempotent: re-running updates the password/role and never duplicates rows.

import fs from "node:fs";
import crypto from "node:crypto";
import pg from "pg";
import { hashPassword } from "better-auth/crypto";

const APPLY = process.argv.includes("--apply");
const EMAIL = process.env.ADMIN_EMAIL ?? "";
const PASSWORD = process.env.ADMIN_PASSWORD ?? "";
const NAME = process.env.ADMIN_NAME ?? "Platform Admin";
if (!EMAIL || !PASSWORD) {
  throw new Error("ADMIN_EMAIL and ADMIN_PASSWORD environment variables are required");
}

function readEnv() {
  const text = fs.readFileSync(new URL("../.env.local", import.meta.url), "utf8");
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed
      .slice(eq + 1)
      .trim()
      .replace(/^"|"$/g, "");
  }
  return out;
}

const env = readEnv();
const connectionString = env.DIRECT_URL || env.DATABASE_URL;
if (!connectionString) throw new Error("DIRECT_URL / DATABASE_URL missing");

const client = new pg.Client({ connectionString });

const q = async <T extends pg.QueryResultRow = pg.QueryResultRow>(
  sql: string,
  params: unknown[] = []
): Promise<T[]> => (await client.query<T>(sql, params)).rows;

async function main() {
  await client.connect();
  await client.query("BEGIN");

  const existing = await q<{ id: string }>(
    `select id from "user" where lower(email) = lower($1)`,
    [EMAIL]
  );

  let userId: string;
  if (existing[0]) {
    userId = existing[0].id;
    await client.query(
      `update "user"
          set name = $2, "emailVerified" = true, status = 'ACTIVE', "updatedAt" = now()
        where id = $1`,
      [userId, NAME]
    );
    console.log("Updated existing user:", userId);
  } else {
    userId = `u_${crypto.randomUUID().replace(/-/g, "")}`;
    await client.query(
      `insert into "user"
         (id, name, email, "emailVerified", status, "createdAt", "updatedAt")
       values ($1, $2, $3, true, 'ACTIVE', now(), now())`,
      [userId, NAME, EMAIL]
    );
    console.log("Created user:", userId);
  }

  const passwordHash = await hashPassword(PASSWORD);
  const accounts = await client.query(
    `update account
        set password = $1, issuer = 'local:credential', "updatedAt" = now()
      where "userId" = $2 and "providerId" = 'credential'`,
    [passwordHash, userId]
  );
  if ((accounts.rowCount ?? 0) === 0) {
    await client.query(
      `insert into account
         (id, "accountId", "providerId", "userId", password, issuer, "createdAt", "updatedAt")
       values ($1, $2, 'credential', $2, $3, 'local:credential', now(), now())`,
      [`cred_${crypto.randomUUID()}`, userId, passwordHash]
    );
    console.log("Created credential account row");
  } else {
    console.log("Updated credential password");
  }

  await client.query(
    `insert into platform_admin (id, "userId", role, "createdAt")
     values ($1, $2, 'SUPER_ADMIN', now())
     on conflict ("userId") do update set role = 'SUPER_ADMIN'`,
    [`pa_${crypto.randomUUID()}`, userId]
  );

  console.log(
    "Final:",
    await q(
      `select u.email, u."emailVerified", u.status, pa.role
         from "user" u left join platform_admin pa on pa."userId" = u.id
        where u.id = $1`,
      [userId]
    )
  );

  if (APPLY) {
    await client.query("COMMIT");
    console.log("APPLIED — changes committed.");
  } else {
    await client.query("ROLLBACK");
    console.log("DRY RUN — rolled back. Re-run with --apply to commit.");
  }
  await client.end();
}

void main().catch(async (error) => {
  await client.query("ROLLBACK").catch(() => undefined);
  console.error("FAILED — rolled back:", error);
  process.exitCode = 1;
  await client.end();
});
