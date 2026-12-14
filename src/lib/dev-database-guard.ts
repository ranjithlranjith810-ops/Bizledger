// Development database safety guard.
//
// Why this exists
// ---------------
// `next dev` loads `.env.local`, so a shell that forgot to export DATABASE_URL
// silently falls back to whatever that file holds. In this repository
// `.env.local` points at the hosted Supabase pooler, so a dev server started
// without the variable connected to -- and WROTE TO -- the remote database.
// The mutating test suites are already protected by
// `src/__tests__/helpers/require-test-database.ts`; the *server* process was
// not.
//
// Safety model
// ------------
//   * Applies ONLY when NODE_ENV === "development". Production (including
//     `next start` on Vercel) is never inspected, so it cannot affect it.
//   * loopback / `*.localhost` / Docker-internal hosts -> allowed automatically.
//   * an active test configuration (TEST_DATABASE_URL present) -> allowed, so
//     the integration suites keep working unchanged.
//   * anything else -> BLOCKED, unless the developer explicitly opts in.
//   * Opt in with ALLOW_REMOTE_DEV_DATABASE=true. An intentionally remote
//     development database is a legitimate setup, so remote is not forbidden --
//     it is made *explicit* instead of accidental.
//
// This module is deliberately pure (no Next.js, no Prisma, no I/O) so the whole
// policy is unit-testable, and it never returns or logs credentials.

export const REMOTE_DEV_DATABASE_OPT_IN_ENV = "ALLOW_REMOTE_DEV_DATABASE";
export const DATABASE_URL_ENV = "DATABASE_URL";
export const TEST_DATABASE_URL_ENV = "TEST_DATABASE_URL";

const DEFAULT_PORT = "5432";
const URI_PREFIX = /^postgres(?:ql)?:\/\//i;
const OPT_IN_TRUE = new Set(["true", "1", "yes", "on"]);

export class DevDatabaseGuardError extends Error {
  readonly code = "DEV_DATABASE_BLOCKED" as const;

  constructor(message: string) {
    super(message);
    this.name = "DevDatabaseGuardError";
  }
}

export type DatabaseTarget = {
  protocol: string;
  /** Lower-cased, IPv6 brackets removed. Never contains credentials. */
  host: string;
  port: string;
  database: string;
};

export type DevDatabaseDecision =
  | {
      allowed: true;
      reason: "not-development" | "loopback" | "test-configuration" | "opted-in";
      target: DatabaseTarget | null;
    }
  | { allowed: false; reason: "remote-without-opt-in"; host: string };

/**
 * Normalize a hostname for comparison: lower-case, IPv6 brackets stripped,
 * trailing root dot removed.
 */
export function normalizeHost(host: string | null | undefined): string {
  if (!host) return "";
  let value = host.trim().toLowerCase();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  if (value.endsWith(".") && value.length > 1) value = value.slice(0, -1);
  return value;
}

/**
 * True for hosts that unambiguously mean "this machine".
 *
 * Loopback only (RFC 1122 `localhost`, 127.0.0.0/8, ::1 and IPv4-mapped
 * loopback) plus the Docker/Desktop aliases that resolve to the host. A LAN
 * address is deliberately NOT treated as local: reaching a database on another
 * machine is exactly the case that must be an explicit decision.
 */
export function isLoopbackHost(host: string | null | undefined): boolean {
  const value = normalizeHost(host);
  if (!value) return false;
  if (value === "localhost" || value.endsWith(".localhost")) return true;
  if (value === "::1" || value === "0:0:0:0:0:0:0:1") return true;
  if (/^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value)) return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value)) return true;
  if (
    value === "host.docker.internal" ||
    value.endsWith(".host.docker.internal") ||
    value === "docker.for.mac.host.internal" ||
    value === "gateway.docker.internal"
  ) {
    return true;
  }
  return false;
}

function assertPostgresProtocol(protocol: string): string {
  const value = protocol.toLowerCase();
  if (value !== "postgres" && value !== "postgresql") {
    throw new DevDatabaseGuardError(
      `${DATABASE_URL_ENV} must be a PostgreSQL connection string ` +
        `(expected postgres:// or postgresql://, got "${value}").`,
    );
  }
  return value;
}

/** Parse the libpq key=value form, e.g. "host=db port=5432 dbname=app". */
function parseKeywordConnectionString(value: string): DatabaseTarget | null {
  const fields = new Map<string, string>();
  for (const pair of value.split(/\s+/)) {
    if (!pair) continue;
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    fields.set(pair.slice(0, eq).trim().toLowerCase(), pair.slice(eq + 1).trim());
  }
  const host = normalizeHost(fields.get("host"));
  if (!host) return null;
  const protocol = fields.get("protocol") ?? "postgres";
  return {
    protocol: assertPostgresProtocol(protocol),
    host,
    port: fields.get("port") || DEFAULT_PORT,
    database: fields.get("dbname") ?? fields.get("database") ?? "",
  };
}

/**
 * Parse a PostgreSQL connection string into the parts needed to decide whether
 * it is local. Accepts both the URI form and the libpq key=value form.
 *
 * Throws DevDatabaseGuardError (never returning a half-parsed value) so a
 * malformed value fails closed instead of being mistaken for a safe one.
 */
export function parseDatabaseTarget(raw: string | null | undefined): DatabaseTarget {
  const value = (raw ?? "").trim();
  if (!value) {
    throw new DevDatabaseGuardError(
      `${DATABASE_URL_ENV} is empty or missing. A PostgreSQL connection string is required.`,
    );
  }

  if (URI_PREFIX.test(value)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new DevDatabaseGuardError(
        `${DATABASE_URL_ENV} is not a parseable connection string.`,
      );
    }
    const protocol = assertPostgresProtocol(url.protocol.replace(/:$/, ""));
    const host = normalizeHost(url.hostname);
    if (!host) {
      throw new DevDatabaseGuardError(`${DATABASE_URL_ENV} does not name a database host.`);
    }
    let database = "";
    try {
      database = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
    } catch {
      database = url.pathname.replace(/^\/+/, "");
    }
    return { protocol, host, port: url.port || DEFAULT_PORT, database };
  }

  const keyword = parseKeywordConnectionString(value);
  if (keyword) return keyword;

  throw new DevDatabaseGuardError(
    `${DATABASE_URL_ENV} is not a recognized PostgreSQL connection string ` +
      "(expected a postgres:// URL or a libpq key=value string).",
  );
}

/** Explicit developer opt-in. Only the documented truthy spellings count. */
export function isRemoteDevOptInEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env[REMOTE_DEV_DATABASE_OPT_IN_ENV];
  if (!raw) return false;
  return OPT_IN_TRUE.has(raw.trim().toLowerCase());
}

/**
 * An active test configuration is the existing suites' signal that a
 * disposable database is in use. Presence of the variable is the signal; it is
 * validated (and enforced to differ from the dev target) by
 * requireTestDatabase() on the test side.
 */
export function isTestConfigurationActive(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env[TEST_DATABASE_URL_ENV]?.trim());
}

/** Evaluate the policy without throwing. Pure: takes env as an argument. */
export function evaluateDevDatabase(
  env: NodeJS.ProcessEnv = process.env,
): DevDatabaseDecision {
  if (env.NODE_ENV !== "development") {
    return { allowed: true, reason: "not-development", target: null };
  }

  const target = parseDatabaseTarget(env[DATABASE_URL_ENV]);

  if (isLoopbackHost(target.host)) {
    return { allowed: true, reason: "loopback", target };
  }
  if (isTestConfigurationActive(env)) {
    return { allowed: true, reason: "test-configuration", target };
  }
  if (isRemoteDevOptInEnabled(env)) {
    return { allowed: true, reason: "opted-in", target };
  }
  return { allowed: false, reason: "remote-without-opt-in", host: target.host };
}

/**
 * Build the refusal. Contains the hostname ONLY -- never the username,
 * password, port, database name, or the connection string itself.
 */
export function buildRemoteDevRefusal(host: string): string {
  return [
    "",
    "  Development server blocked: DATABASE_URL points to a remote database",
    `  (host: ${host}).`,
    "",
    "  This guard runs only when NODE_ENV=development. It exists because a dev",
    "  server started without DATABASE_URL silently falls back to .env.local,",
    "  which can hold the hosted database -- and then writes to it.",
    "",
    "  Do one of these:",
    "",
    "    1. Point DATABASE_URL at a local/disposable PostgreSQL",
    "       (a loopback address such as 127.0.0.1 is allowed automatically),",
    "       or run the integration suites against TEST_DATABASE_URL; or",
    "",
    `    2. Set ${REMOTE_DEV_DATABASE_OPT_IN_ENV}=true if remote development`,
    "       access is intentional.",
    "",
    "  No connection was opened and no query was executed.",
  ].join("\n");
}

/**
 * Fail-closed entry point. Call before constructing any Prisma client or
 * opening any connection. Returns the decision when allowed.
 *
 * @throws DevDatabaseGuardError on malformed config or an unapproved remote target.
 */
export function assertDevDatabaseAllowed(
  env: NodeJS.ProcessEnv = process.env,
): DevDatabaseDecision {
  const decision = evaluateDevDatabase(env);
  if (!decision.allowed) {
    throw new DevDatabaseGuardError(buildRemoteDevRefusal(decision.host));
  }
  return decision;
}