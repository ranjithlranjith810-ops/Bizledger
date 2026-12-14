// Focused tests for the development database safety guard.
//
//   src/lib/dev-database-guard.ts
//
// Pure policy tests: no database, no server, no network. Every case is driven
// by an explicit env object so nothing here depends on the machine's real
// .env.local, and the fixture connection strings are syntactically valid but
// carry no real credentials.
//
// Run: npx tsx src/__tests__/dev-database-guard.test.ts

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DevDatabaseGuardError,
  DATABASE_URL_ENV,
  REMOTE_DEV_DATABASE_OPT_IN_ENV,
  TEST_DATABASE_URL_ENV,
  assertDevDatabaseAllowed,
  buildRemoteDevRefusal,
  evaluateDevDatabase,
  isLoopbackHost,
  isRemoteDevOptInEnabled,
  isTestConfigurationActive,
  normalizeHost,
  parseDatabaseTarget,
} from "../lib/dev-database-guard";

const PW = "not-a-real-password";
const REMOTE_USER = "pgpooluser";

// Fake but well-formed hosts. Nothing here resolves or connects anywhere.
const LOOPBACK = `postgresql://devuser:${PW}@localhost:5432/bizledger_dev`;
const LOOPBACK_IP = `postgresql://devuser:${PW}@127.0.0.1:5432/bizledger_dev`;
const LOOPBACK_IP_ALT = `postgresql://devuser:${PW}@127.0.0.1:55432/bizledger_dev`;
const LOOPBACK_V6 = `postgresql://devuser:${PW}@[::1]:5432/bizledger_dev`;
const DISPOSABLE = `postgresql://tester:${PW}@127.0.0.1:44432/bizledger_test`;
const DOCKER_ALIAS = `postgresql://devuser:${PW}@host.docker.internal:5432/bizledger_dev`;
const REMOTE = `postgresql://${REMOTE_USER}:${PW}@db.example-pooler.com:6543/postgres`;
const KEYWORD_LOCAL = "host=localhost port=5432 dbname=bizledger_dev";
const KEYWORD_REMOTE = "host=db.example-pooler.com port=5432 dbname=postgres";

/** env with only what a case needs: NODE_ENV defaults to development. */
function devEnv(overrides: Record<string, string | undefined> = {}) {
  return { NODE_ENV: "development", ...overrides } as NodeJS.ProcessEnv;
}

describe("parseDatabaseTarget", () => {
  it("parses the URI form into protocol/host/port/database", () => {
    assert.deepEqual(parseDatabaseTarget(LOOPBACK), {
      protocol: "postgresql",
      host: "localhost",
      port: "5432",
      database: "bizledger_dev",
    });
  });

  it("parses the libpq key=value form", () => {
    assert.deepEqual(parseDatabaseTarget(KEYWORD_LOCAL), {
      protocol: "postgres",
      host: "localhost",
      port: "5432",
      database: "bizledger_dev",
    });
  });

  it("defaults the port when the URI omits it", () => {
    const target = parseDatabaseTarget(`postgresql://localhost/bizledger_dev`);
    assert.equal(target.port, "5432");
  });

  it("strips IPv6 brackets and lower-cases the host", () => {
    assert.equal(parseDatabaseTarget(LOOPBACK_V6).host, "::1");
    assert.equal(parseDatabaseTarget(`postgres://LOCALHOST:5432/db`).host, "localhost");
  });

  it("rejects a missing value, a non-postgres scheme, and garbage", () => {
    for (const bad of [
      undefined,
      "",
      "   ",
      "mysql://root@db.example.com:3306/app",
      "just-some-text",
      "postgres://",
    ]) {
      assert.throws(
        () => parseDatabaseTarget(bad),
        DevDatabaseGuardError,
        `expected a refusal for ${JSON.stringify(bad)}`,
      );
    }
  });

  it("returns only the four non-secret fields", () => {
    const target = parseDatabaseTarget(REMOTE);
    assert.deepEqual(Object.keys(target).sort(), ["database", "host", "port", "protocol"]);
    const serialized = JSON.stringify(target);
    assert.ok(!serialized.includes(PW), "password must not survive parsing");
    assert.ok(!serialized.includes(REMOTE_USER), "username must not survive parsing");
  });
});

describe("normalizeHost / isLoopbackHost", () => {
  it("normalizes case, IPv6 brackets and the root dot", () => {
    assert.equal(normalizeHost("[::1]"), "::1");
    assert.equal(normalizeHost("LocalHost."), "localhost");
    assert.equal(normalizeHost(null), "");
  });

  it("recognizes loopback and Docker-internal hosts", () => {
    for (const host of [
      "localhost",
      "app.localhost",
      "127.0.0.1",
      "127.0.0.53",
      "::1",
      "0:0:0:0:0:0:0:1",
      "::ffff:127.0.0.1",
      "host.docker.internal",
      "docker.for.mac.host.internal",
    ]) {
      assert.equal(isLoopbackHost(host), true, `${host} should be local`);
    }
  });

  it("does not treat remote, LAN or unroutable hosts as local", () => {
    for (const host of [
      "db.example-pooler.com",
      "aws-0-ap-northeast-1.pooler.supabase.com",
      "192.168.1.10",
      "10.0.0.4",
      "0.0.0.0",
      "",
    ]) {
      assert.equal(isLoopbackHost(host), false, `${host} should not be local`);
    }
  });
});

describe("opt-in and test-configuration signals", () => {
  it("accepts only the documented truthy spellings", () => {
    for (const value of ["true", "TRUE", "1", "yes", "on", " true "]) {
      assert.equal(isRemoteDevOptInEnabled(devEnv({ [REMOTE_DEV_DATABASE_OPT_IN_ENV]: value })), true, value);
    }
    for (const value of ["false", "0", "no", "off", "", "maybe", "2"]) {
      assert.equal(isRemoteDevOptInEnabled(devEnv({ [REMOTE_DEV_DATABASE_OPT_IN_ENV]: value })), false, value);
    }
    assert.equal(isRemoteDevOptInEnabled(devEnv()), false);
  });

  it("detects an active test configuration", () => {
    assert.equal(isTestConfigurationActive(devEnv({ [TEST_DATABASE_URL_ENV]: DISPOSABLE })), true);
    assert.equal(isTestConfigurationActive(devEnv({ [TEST_DATABASE_URL_ENV]: "  " })), false);
    assert.equal(isTestConfigurationActive(devEnv()), false);
  });
});

describe("safety model: required behaviours 1-6", () => {
  it("1. localhost database -> allowed", () => {
    const decision = assertDevDatabaseAllowed(devEnv({ [DATABASE_URL_ENV]: LOOPBACK }));
    assert.equal(decision.allowed, true);
    assert.equal(decision.reason, "loopback");
  });

  it("2. 127.0.0.1 database -> allowed", () => {
    for (const url of [LOOPBACK_IP, LOOPBACK_IP_ALT, LOOPBACK_V6, DOCKER_ALIAS, KEYWORD_LOCAL]) {
      const decision = assertDevDatabaseAllowed(devEnv({ [DATABASE_URL_ENV]: url }));
      assert.equal(decision.allowed, true, url);
      assert.equal(decision.reason, "loopback");
    }
  });

  it("3. disposable test database -> allowed", () => {
    const decision = assertDevDatabaseAllowed(devEnv({ [DATABASE_URL_ENV]: DISPOSABLE }));
    assert.equal(decision.allowed, true);
    assert.equal(decision.reason, "loopback");
  });

  it("3b. a remote target is allowed while a test configuration is active", () => {
    const decision = assertDevDatabaseAllowed(
      devEnv({ [DATABASE_URL_ENV]: REMOTE, [TEST_DATABASE_URL_ENV]: DISPOSABLE }),
    );
    assert.equal(decision.allowed, true);
    assert.equal(decision.reason, "test-configuration");
  });

  it("4. remote database with no opt-in -> rejected", () => {
    for (const url of [REMOTE, KEYWORD_REMOTE]) {
      const decision = evaluateDevDatabase(devEnv({ [DATABASE_URL_ENV]: url }));
      assert.equal(decision.allowed, false, url);
      assert.equal(decision.reason, "remote-without-opt-in");
      assert.throws(
        () => assertDevDatabaseAllowed(devEnv({ [DATABASE_URL_ENV]: url })),
        DevDatabaseGuardError,
      );
    }
  });

  it("5. remote database with explicit opt-in -> allowed", () => {
    for (const flag of ["true", "1", "yes"]) {
      const decision = assertDevDatabaseAllowed(
        devEnv({ [DATABASE_URL_ENV]: REMOTE, [REMOTE_DEV_DATABASE_OPT_IN_ENV]: flag }),
      );
      assert.equal(decision.allowed, true, flag);
      assert.equal(decision.reason, "opted-in");
    }
  });

  it("6. production is never inspected or blocked", () => {
    for (const nodeEnv of ["production", "test", undefined]) {
      // NODE_ENV is required-and-readonly on ProcessEnv, so build a plain
      // record and cast once: the point of the test is a *missing* NODE_ENV
      // (what plain `tsx` looks like) behaving like production.
      const env: Record<string, string | undefined> = { [DATABASE_URL_ENV]: REMOTE };
      if (nodeEnv) env.NODE_ENV = nodeEnv;
      // No DATABASE_URL opt-in, no test config -- and it still must not throw.
      const decision = assertDevDatabaseAllowed(env as unknown as NodeJS.ProcessEnv);
      assert.equal(decision.allowed, true, String(nodeEnv));
      assert.equal(decision.reason, "not-development");
    }
  });

  it("7. malformed DATABASE_URL fails closed in development", () => {
    for (const bad of ["", "   ", undefined, "mysql://root@db.example.com/app", "garbage"]) {
      assert.throws(
        () => assertDevDatabaseAllowed(devEnv({ [DATABASE_URL_ENV]: bad })),
        DevDatabaseGuardError,
        `development: ${JSON.stringify(bad)}`,
      );
    }
  });

  it("7b. production is left entirely alone, even for a malformed value", () => {
    // Deliberate: the guard does NOT parse or validate outside development.
    // Validating there would mean a second, stricter DSN parser rejecting a
    // production connection string the driver itself accepts -- a new way to
    // break a working deploy. Outside development the driver remains the only
    // authority, exactly as before this guard existed.
    for (const bad of [REMOTE, "", "garbage", undefined]) {
      const decision = assertDevDatabaseAllowed({
        NODE_ENV: "production",
        [DATABASE_URL_ENV]: bad,
      } as NodeJS.ProcessEnv);
      assert.equal(decision.allowed, true);
      assert.equal(decision.reason, "not-development");
    }
  });
});

describe("refusal output: required behaviour 8", () => {
  it("states the block, the hostname, and both ways out", () => {
    const message = buildRemoteDevRefusal("db.example-pooler.com");
    assert.match(message, /Development server blocked/);
    assert.match(message, /remote database/i);
    assert.match(message, /db\.example-pooler\.com/);
    assert.match(message, /ALLOW_REMOTE_DEV_DATABASE/);
    assert.match(message, /127\.0\.0\.1|localhost/);
  });

  it("the thrown error leaks no password, username or connection string", () => {
    let thrown: Error | null = null;
    try {
      assertDevDatabaseAllowed(devEnv({ [DATABASE_URL_ENV]: REMOTE }));
    } catch (error) {
      thrown = error as Error;
    }
    assert.ok(thrown instanceof DevDatabaseGuardError);
    const text = `${thrown?.name}\n${thrown?.message}\n${thrown?.stack ?? ""}`;

    assert.ok(!text.includes(PW), "password leaked into the error");
    assert.ok(!text.includes(REMOTE_USER), "username leaked into the error");
    assert.ok(!text.includes(REMOTE), "full connection string leaked into the error");
    assert.ok(!/postgres(ql)?:\/\//i.test(text), "a connection string leaked into the error");
    // Hostname is explicitly acceptable and is what makes the message useful.
    assert.ok(text.includes("db.example-pooler.com"));
  });

  it("carries a stable error code for programmatic handling", () => {
    try {
      assertDevDatabaseAllowed(devEnv({ [DATABASE_URL_ENV]: REMOTE }));
      assert.fail("expected a refusal");
    } catch (error) {
      assert.equal((error as DevDatabaseGuardError).code, "DEV_DATABASE_BLOCKED");
    }
  });
});

describe("wiring", () => {
  it("prisma.ts checks the guard before constructing the adapter", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const source = fs.readFileSync(
      path.resolve(process.cwd(), "src/lib/prisma.ts"),
      "utf8",
    );
    assert.match(source, /assertDevDatabaseAllowed\(\)/);
    // The guard must run before the client/adapter that opens a socket.
    const guardAt = source.indexOf("assertDevDatabaseAllowed()");
    const clientAt = source.indexOf("new PrismaClient(");
    assert.ok(guardAt > -1 && clientAt > -1);
    assert.ok(guardAt < clientAt, "the guard must precede client construction");
  });

  it("the startup hook calls the same guard", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const source = fs.readFileSync(
      path.resolve(process.cwd(), "src/instrumentation.ts"),
      "utf8",
    );
    assert.match(source, /export async function register\(\)/);
    assert.match(source, /assertDevDatabaseAllowed\(\)/);
  });
});