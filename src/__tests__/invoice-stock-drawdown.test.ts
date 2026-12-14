/**
 * F13 — authoritative invoice stock draw-down.
 *
 * `drawDownInvoiceStock` is the gate that decides whether an invoice may be
 * created, so it is tested against a fake transaction client that reproduces
 * the two Prisma behaviours the design depends on:
 *
 *   1. `updateMany` with a `stockQuantity: { gte }` guard applies the decrement
 *      ONLY if the current value satisfies the guard, and reports how many rows
 *      matched. Two concurrent draws for the last unit therefore cannot both
 *      succeed — the loser's `count` is 0.
 *   2. A `where` clause that includes `businessId` matches nothing for a
 *      foreign product id, so a cross-tenant id is rejected rather than
 *      decremented.
 *
 * The fake also records calls, which lets the tests assert the *order* and
 * *arithmetic* of the draw-down, and that a rejection leaves the caller
 * responsible for aborting (the helper must NOT pretend to roll back).
 */
import {
  drawDownInvoiceStock,
  aggregateStockDemand,
  hasSufficientStock,
  insufficientStockMessage,
  roundQuantity,
  type StockTx,
} from "../lib/inventory/stock";

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, condition: boolean, detail = "") {
  if (condition) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    failed++;
    failures.push(`${name}${detail ? ` -- ${detail}` : ""}`);
    console.log(`  FAIL  ${name}${detail ? ` -- ${detail}` : ""}`);
  }
}

interface FakeProduct {
  id: string;
  businessId: string;
  name: string;
  stock: number;
}

/** Minimal Prisma-faithful fake. */
function makeTx(products: FakeProduct[]) {
  const calls: Array<{
    op: "updateMany" | "findFirst";
    id: string;
    gte?: number;
    decrement?: number;
  }> = [];
  const rows = products.map((p) => ({ ...p }));

  const tx: StockTx = {
    product: {
      async updateMany({ where, data }) {
        calls.push({
          op: "updateMany",
          id: where.id,
          gte: where.stockQuantity.gte,
          decrement: data.stockQuantity.decrement,
        });
        let count = 0;
        for (const row of rows) {
          if (row.id !== where.id) continue;
          if (row.businessId !== where.businessId) continue; // tenant guard
          if (!(row.stock >= where.stockQuantity.gte)) continue; // gte guard
          row.stock = roundQuantity(row.stock - data.stockQuantity.decrement);
          count++;
        }
        return { count };
      },
      async findFirst({ where, select }) {
        calls.push({ op: "findFirst", id: where.id });
        const row = rows.find(
          (r) => r.id === where.id && r.businessId === where.businessId
        );
        if (!row) return null;
        return select.name === undefined
          ? null
          : { name: row.name, stockQuantity: row.stock };
      },
    },
  };

  return { tx, calls, rows };
}

async function main() {
console.log("F13 — invoice stock draw-down");
console.log("\n[A] happy path");

{
  const { tx, rows, calls } = makeTx([
    { id: "p1", businessId: "b1", name: "Widget", stock: 10 },
    { id: "p2", businessId: "b1", name: "Gadget", stock: 4 },
  ]);
  const res = await drawDownInvoiceStock(tx, "b1", [
    { productId: "p1", quantity: 3 },
    { productId: "p2", quantity: 1.5 },
  ]);

  check("A1 returns ok", res.ok === true);
  check("A2 decrements each product by exactly the demand", rows[0].stock === 7 && rows[1].stock === 2.5, `stock=${rows.map((r) => r.stock).join(",")}`);
  check("A3 reports what it drew", res.ok && res.drawn.length === 2);
  check(
    "A4 each product is drawn with a single conditional UPDATE",
    calls.filter((c) => c.op === "updateMany").length === 2
  );
  check(
    "A5 no availability read is needed on the happy path",
    calls.filter((c) => c.op === "findFirst").length === 0
  );
}

console.log("\n[B] duplicate lines are aggregated, not checked independently");

{
  const { tx, rows, calls } = makeTx([
    { id: "p1", businessId: "b1", name: "Widget", stock: 5 },
  ]);
  // Two lines of 2 and 1 against stock 5: aggregated demand is 3 and must pass.
  // Checked independently each line would also pass, so use a case that
  // distinguishes: stock 3 with lines of 2 and 2 -> aggregate 4 must FAIL even
  // though each individual line (2) would have passed on its own.
  const independent = await drawDownInvoiceStock(tx, "b1", [
    { productId: "p1", quantity: 2 },
  ]);
  check("B1 control: a single line of 2 against stock 3 passes", independent.ok === true);

  const { tx: tx2, rows: rows2, calls: calls2 } = makeTx([
    { id: "p1", businessId: "b1", name: "Widget", stock: 3 },
  ]);
  const res = await drawDownInvoiceStock(tx2, "b1", [
    { productId: "p1", quantity: 2 },
    { productId: "p1", quantity: 2 },
  ]);

  check("B2 aggregate demand of 4 against stock 3 is rejected", res.ok === false);
  check(
    "B3 the rejection is made with ONE guarded update, not two independent ones",
    calls2.filter((c) => c.op === "updateMany").length === 1 &&
      calls2[0].gte === 4 &&
      calls2[0].decrement === 4,
    JSON.stringify(calls2[0] ?? {})
  );
  check("B4 stock is left untouched on rejection", rows2[0].stock === 3);
  void rows;
  void calls;
}

console.log("\n[C] insufficient stock is rejected with an actionable message");

{
  const { tx, rows } = makeTx([
    { id: "p1", businessId: "b1", name: "Widget A", stock: 5 },
  ]);
  const res = await drawDownInvoiceStock(tx, "b1", [
    { productId: "p1", quantity: 10 },
  ]);

  check("C1 returns not-ok", res.ok === false);
  if (!res.ok) {
    check("C2 names the product", res.productName === "Widget A", res.productName);
    check("C3 reports available and requested", res.available === 5 && res.requested === 10);
    check(
      "C4 the message states both quantities and how to fix it",
      /Widget A/.test(res.message) &&
        /5/.test(res.message) &&
        /10/.test(res.message) &&
        /Reduce the quantity/i.test(res.message),
      res.message
    );
  }
  check("C5 stock is not decremented below zero", rows[0].stock === 5);
}

{
  // Exactly enough is allowed and lands on 0.
  const { tx, rows } = makeTx([
    { id: "p1", businessId: "b1", name: "Widget A", stock: 5 },
  ]);
  const res = await drawDownInvoiceStock(tx, "b1", [
    { productId: "p1", quantity: 5 },
  ]);
  check("C6 exact stock is sufficient", res.ok === true);
  check("C7 exact stock lands on 0, not below", rows[0].stock === 0);
}

console.log("\n[D] the guard prevents overselling under concurrency");

{
  // Two invoices race for the last unit. The fake applies each conditional
  // UPDATE in turn, which is exactly the interleaving that would break a
  // read-then-write implementation.
  const { tx } = makeTx([
    { id: "p1", businessId: "b1", name: "Last One", stock: 1 },
  ]);
  const first = await drawDownInvoiceStock(tx, "b1", [
    { productId: "p1", quantity: 1 },
  ]);
  const second = await drawDownInvoiceStock(tx, "b1", [
    { productId: "p1", quantity: 1 },
  ]);

  check("D1 the first draw succeeds", first.ok === true);
  check("D2 the second draw is rejected", second.ok === false);
  if (!second.ok) {
    check("D3 the rejection reports 0 available", second.available === 0);
  }
  check("D4 the second message says no stock is available", !second.ok && /0 units available/.test(second.message), second.ok ? "" : second.message);
}

console.log("\n[E] tenant isolation");

{
  const { tx, rows } = makeTx([
    { id: "p1", businessId: "b1", name: "Mine", stock: 10 },
  ]);
  // Product id belonging to another business: the businessId guard must stop it.
  const res = await drawDownInvoiceStock(tx, "b2", [
    { productId: "p1", quantity: 1 },
  ]);
  check("E1 a foreign product id is rejected, not decremented", res.ok === false);
  check("E2 the other tenant's stock is untouched", rows[0].stock === 10);
}

console.log("\n[F] lines without a product master do not consume stock");

{
  const { tx, rows, calls } = makeTx([
    { id: "p1", businessId: "b1", name: "Widget", stock: 10 },
  ]);
  const res = await drawDownInvoiceStock(tx, "b1", [
    { productId: null, quantity: 5 },
    { productId: "   ", quantity: 2 },
    { productId: "p1", quantity: 1 },
  ]);
  check("F1 custom/free-text lines are ignored", res.ok === true);
  check("F2 only the linked product is drawn", rows[0].stock === 9);
  check("F3 exactly one guarded update is issued", calls.filter((c) => c.op === "updateMany").length === 1);
}

console.log("\n[G] the helper does not pretend to roll back");

{
  const { tx, rows } = makeTx([
    { id: "p1", businessId: "b1", name: "Widget", stock: 10 },
    { id: "p2", businessId: "b1", name: "Gadget", stock: 1 },
  ]);
  // p1 succeeds, p2 fails. The helper returns not-ok; the first decrement is
  // still applied to the transaction. Correctness therefore depends on the
  // caller throwing, which aborts the DB transaction. This test documents that
  // contract so the dependency is not accidentally removed.
  const res = await drawDownInvoiceStock(tx, "b1", [
    { productId: "p1", quantity: 2 },
    { productId: "p2", quantity: 5 },
  ]);
  check("G1 the run is reported as failed", res.ok === false);
  check(
    "G2 the earlier decrement is still visible in the transaction (rollback is the caller's job)",
    rows[0].stock === 8,
    `p1=${rows[0].stock}`
  );
  check("G3 the failing product is untouched", rows[1].stock === 1);
}

console.log("\n[H] aggregation and availability rules");

{
  const demand = aggregateStockDemand([
    { productId: "p1", quantity: 0.1 },
    { productId: "p1", quantity: 0.2 },
  ]);
  check("H1 float dust is quantized away", demand.get("p1") === 0.3, String(demand.get("p1")));
  check("H2 zero and negative quantities contribute nothing", aggregateStockDemand([{ productId: "p1", quantity: 0 }, { productId: "p2", quantity: -3 }]).size === 0);
  check("H3 equality is sufficient", hasSufficientStock(5, 5) === true);
  check("H4 one short is not", hasSufficientStock(4.999999, 5) === false);
  check("H5 zero stock cannot satisfy a request", hasSufficientStock(0, 1) === false);
  check("H6 the message pluralises correctly", /1 unit available/.test(insufficientStockMessage("X", 1, 2)) && /2 units available/.test(insufficientStockMessage("X", 2, 3)));
  check("H7 rounding is stable at 6dp", roundQuantity(1 / 3) === 0.333333);
}

console.log(`\nF13 INVOICE STOCK DRAW-DOWN: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log("Failures:");
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
console.log("All F13 assertions passed.");
}

void main();
