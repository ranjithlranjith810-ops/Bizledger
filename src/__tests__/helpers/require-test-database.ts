// Fail-closed database guard for the MUTATING integration suites
// (invoice-persistence-regression, sales-doc-api-regression,
//  sales-document-edit-persistence, company-profile-address).
//
// Why this exists
// ---------------
// These suites are dual-store: they drive writes over HTTP against the app on
// :3000 AND open a direct Prisma client for assertions. Both stores previously
// resolved the *development* database:
//   1. the app process used DATABASE_URL from .env.local, and
//   2. the suites read .env.local off disk with
//      /^DATABASE_URL=(.+)$/m -- bypassing process.env entirely.
// Because (2) ignored the environment, setting a variable could never redirect
// these suites; they silently mutated development data.
//
// This module makes the target explicit and refuses to guess.
//
// Contract
// --------
//   * TEST_DATABASE_URL must be present in the real process environment.
//   * There is NO fallback: DATABASE_URL is never used as a connection string,
//     and .env.local is never read for one.
//   * The target must differ from the development target (host, port, database)
//     or the guard aborts.
//   * The development URL is read ONLY to compare targets. It is never
//     connected to and never printed.
//   * Only non-secret metadata is logged: variable name, host, database.
//
// The guard runs before sign-in, before any HTTP call and before any Prisma
// client is constructed, so a misconfigured run performs zero writes.

import fs from "node:fs";
import path from "node:path";

export type DatabaseTarget = {
  host: string;
  port: string;
  database: string;
};

function parseTarget(connectionString: string): DatabaseTarget {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error("TEST_DATABASE_URL is not a parseable connection string.");
  }
  if (!/^postgres(ql)?:$/.test(url.protocol)) {
    throw new Error(
      `TEST_DATABASE_URL must be a PostgreSQL connection string (got protocol "${url.protocol.replace(":", "")}").`,
    );
  }
  return {
    host: url.hostname,
    port: url.port || "5432",
    database: decodeURIComponent(url.pathname.replace(/^\//, "")),
  };
}

function sameTarget(a: DatabaseTarget, b: DatabaseTarget): boolean {
  return a.host === b.host && a.port === b.port && a.database === b.database;
}

/**
 * Reads the development target for comparison only. Returns null when it
 * cannot be determined -- an unknown development target is NOT treated as a
 * match, but it also means the difference check below cannot be made, so the
 * caller is told to verify manually.
 */
function readDevelopmentTarget(): DatabaseTarget | null {
  const candidates: string[] = [];
  if (process.env.DATABASE_URL) candidates.push(process.env.DATABASE_URL);
  for (const file of [".env.local", ".env"]) {
    const full = path.resolve(process.cwd(), file);
    if (!fs.existsSync(full)) continue;
    try {
      const match = /^DATABASE_URL\s*=\s*(.+)$/m.exec(fs.readFileSync(full, "utf8"));
      if (match) candidates.push(match[1].trim().replace(/^["']|["']$/g, ""));
    } catch {
      // unreadable dev env file: comparison simply stays unavailable
    }
  }
  for (const candidate of candidates) {
    try {
      return parseTarget(candidate);
    } catch {
      // try the next candidate
    }
  }
  return null;
}

const REFUSAL = [
  "",
  "  REFUSING TO RUN: this suite mutates database records.",
  "",
  "  TEST_DATABASE_URL is not set, and these suites deliberately have NO",
  "  fallback to DATABASE_URL. They previously fell through to the",
  "  development database and wrote real rows into it.",
  "",
  "  To run this suite, export an explicit disposable PostgreSQL target:",
  "",
  "    $env:TEST_DATABASE_URL = 'postgresql://<user>:<pw>@<host>:5432/<test_db>'",
  "",
  "  The database must already exist and be migrated. It must NOT be the",
  "  development or production database; the guard aborts if the targets",
  "  match. Point the app under test (:3000) at the same TEST_DATABASE_URL,",
  "  because the suite's writes travel over HTTP.",
].join("\n");

/**
 * Resolves the disposable test database or throws. Call this as the FIRST
 * statement of the suite's main() -- before sign-in and before any Prisma
 * client is built.
 */
export function requireTestDatabase(): { url: string; target: DatabaseTarget } {
  const url = process.env.TEST_DATABASE_URL?.trim();

  if (!url) throw new Error(REFUSAL);

  const target = parseTarget(url);
  if (!target.database) {
    throw new Error("TEST_DATABASE_URL must name a database (missing path segment).");
  }

  const development = readDevelopmentTarget();
  if (development && sameTarget(development, target)) {
    throw new Error(
      [
        "",
        "  REFUSING TO RUN: TEST_DATABASE_URL resolves to the SAME database as the",
        "  development target (host/port/database all match).",
        "",
        `    test : ${target.host}:${target.port}/${target.database}`,
        `    dev  : ${development.host}:${development.port}/${development.database}`,
        "",
        "  These suites write rows. Point TEST_DATABASE_URL at a separate,",
        "  disposable database.",
      ].join("\n"),
    );
  }

  // Safe metadata only -- never the password, never the full URL.
  console.log(
    `  [test-db] target from TEST_DATABASE_URL -> ${target.host}:${target.port}/${target.database}` +
      (development
        ? ` (development target is ${development.host}:${development.port}/${development.database} - distinct)`
        : " (development target could not be read; confirm this is not the development database)"),
  );

  return { url, target };
}
