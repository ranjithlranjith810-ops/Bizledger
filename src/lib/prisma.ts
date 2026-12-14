// Prisma client singleton for the server layer.
//
// Prisma 7 uses a driver-adapter based client: a PostgreSQL driver adapter
// (`@prisma/adapter-pg`) is required at runtime. `DATABASE_URL` holds the
// runtime Pooler (Supabase's pooled pgbouncer) connection string.
//
// This file is SERVER-ONLY. Never import it into client components.
//
// The globalThis caching prevents Next.js hot-reload from creating a new
// PrismaClient on every module re-evaluation in development, while production
// creates exactly one instance.

import { PrismaClient } from "@/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { assertDevDatabaseAllowed } from "@/lib/dev-database-guard";

const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
};

function createClient(): PrismaClient {
  // Fail closed BEFORE the adapter (and therefore any socket) exists. In
  // development this refuses a remote DATABASE_URL unless the developer opted
  // in, so `next dev` can no longer fall back to .env.local and write to the
  // hosted database. Inert in production. See ./dev-database-guard.ts.
  assertDevDatabaseAllowed();
  return new PrismaClient({
    adapter: new PrismaPg({
      connectionString: process.env.DATABASE_URL as string,
      // Hosted Postgres (Supabase pooler) round-trips are slow. Interactive
      // transactions hold a connection for their full duration, so size the
      // pool well above the concurrent-invoice-creation load to avoid
      // interactive-transaction expiry (P2028) when several creates land at
      // once.
      max: 25,
    }),
  });
}

export const prisma: PrismaClient =
  globalForPrisma.prisma ?? createClient();

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}