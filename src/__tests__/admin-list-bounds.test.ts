// Guards the server-side row bounds added to admin list/detail queries.
//
// These endpoints are authenticated + read-only, so the bound is availability
// hardening (stop one request materializing an unbounded table), NOT an
// authorization control. The assertions here therefore check two things:
//   1. the shared constant is a sane positive integer, and
//   2. every previously-unbounded admin findMany now carries an explicit take,
//      so a future edit cannot silently reintroduce an open-ended read.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { ADMIN_LIST_MAX_ROWS } from "@/lib/admin/admin-list-bounds";

const ADMIN_DIR = path.join(process.cwd(), "src", "lib", "admin");

const SOURCES: Array<{ file: string; model: string }> = [
  { file: "admin-businesses-service.ts", model: "business.findMany" },
  { file: "admin-businesses-service.ts", model: "businessSubscription.findMany" },
  { file: "admin-subscriptions-service.ts", model: "businessSubscription.findMany" },
  { file: "admin-subscriptions-service.ts", model: "paymentRecord.findMany" },
  { file: "admin-subscriptions-service.ts", model: "billingInvoice.findMany" },
  { file: "admin-subscriptions-service.ts", model: "subscriptionEvent.findMany" },
  { file: "admin-payments-service.ts", model: "paymentRecord.findMany" },
  { file: "admin-audit-service.ts", model: "platformAdminLog.findMany" },
];

describe("ADMIN_LIST_MAX_ROWS", () => {
  it("is a positive, bounded integer", () => {
    assert.equal(Number.isInteger(ADMIN_LIST_MAX_ROWS), true);
    assert.ok(ADMIN_LIST_MAX_ROWS > 0, "must be positive");
    assert.ok(
      ADMIN_LIST_MAX_ROWS <= 100_000,
      "must remain a ceiling, not an effectively-unbounded value",
    );
  });

  it("is imported by every service that relies on it", () => {
    const files = [...new Set(SOURCES.map((s) => s.file))];
    for (const file of files) {
      const src = readFileSync(path.join(ADMIN_DIR, file), "utf8");
      assert.ok(
        src.includes('import { ADMIN_LIST_MAX_ROWS } from "@/lib/admin/admin-list-bounds"'),
        `${file} must import ADMIN_LIST_MAX_ROWS`,
      );
    }
  });
});

describe("admin list queries are server-side bounded", () => {
  for (const { file, model } of SOURCES) {
    it(`${file} bounds every ${model} query`, () => {
      const src = readFileSync(path.join(ADMIN_DIR, file), "utf8");
      const re = new RegExp(
        `prisma\\.${model.replace(".", "\\.")}\\(\\{([\\s\\S]*?)\\n\\s*\\}\\)`,
        "g",
      );

      let match: RegExpExecArray | null;
      let seen = 0;
      while ((match = re.exec(src)) !== null) {
        seen += 1;
        const args = match[1] ?? "";
        assert.ok(
          /take:\s*\w/.test(args),
          `${file}: a ${model} query has no take() — it reads unbounded rows`,
        );
      }
      assert.ok(seen > 0, `${file}: expected at least one ${model} query to verify`);
    });
  }
});

describe("plan catalog stays uncapped by design", () => {
  it("planCatalog is intentionally left uncapped (small reference set)", () => {
    for (const { file } of SOURCES) {
      const src = readFileSync(path.join(ADMIN_DIR, file), "utf8");
      const planCalls = src.match(/planCatalog\.findMany\(\{[\s\S]*?\n\s*\}\)/g) ?? [];
      for (const call of planCalls) {
        assert.ok(
          !/take:/.test(call),
          "planCatalog should not be capped — it is an inherently small catalog",
        );
      }
    }
  });
});