// Server-startup hook. Next.js runs `register()` exactly once when the server
// boots (next dev and next start), before any route handler executes.
//
// The database safety guard is enforced here so that an unapproved remote
// DATABASE_URL aborts startup entirely -- the process refuses to come up,
// rather than serving requests that would mutate the hosted database. The same
// check is repeated inside src/lib/prisma.ts so it still holds if this hook is
// ever unavailable.
//
// Production is unaffected: assertDevDatabaseAllowed() returns immediately
// unless NODE_ENV === "development".

import { assertDevDatabaseAllowed } from "@/lib/dev-database-guard";

export async function register(): Promise<void> {
  assertDevDatabaseAllowed();
}