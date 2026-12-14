// Unit tests for the stock helpers (self-asserting TS script).
//
// These are stand-alone — they mirror the constraints the invoice transaction
// enforces (aggregate duplicates, never negative, equality allowed) without
// hitting the database. They may be run via tsx directly.
//
import {
  StockLine,
  aggregateStockDemand,
  hasSufficientStock,
  insufficientStockMessage,
  roundQuantity,
} from "./stock";

const failures: string[] = [];
let pass = 0;

function check(label: string, ok: boolean, detail?: string) {
  if (ok) {
    pass++;
    return;
  }
  const msg = detail ? `${label} — ${detail}` : label;
  failures.push(msg);
}

function run() {
  // roundQuantity
  check("roundQuantity: 0.1+0.2 -> 0.3", Math.abs(roundQuantity(0.1 + 0.2) - 0.3) < 1e-9);
  check("roundQuantity: large decimals preserved to scale", Math.abs(roundQuantity(1.2345678) - 1.234568) < 1e-9 || Math.abs(roundQuantity(1.2345678) - 1.234568) === 0);
  check("roundQuantity: integers unchanged", roundQuantity(5) === 5);

  // aggregateStockDemand — basic
  {
    const m = aggregateStockDemand([
      { productId: "p1", quantity: 2 },
      { productId: "p2", quantity: 1 },
    ]);
    check("aggregate: two distinct products", m.size === 2);
    check("aggregate: p1 sum 2", m.get("p1") === 2);
    check("aggregate: p2 sum 1", m.get("p2") === 1);
  }

  // duplicates aggregate
  {
    const m = aggregateStockDemand([
      { productId: "p1", quantity: 2 },
      { productId: "p1", quantity: 1 },
      { productId: "p1", quantity: 2 },
    ]);
    check("aggregate duplicates: p1 = 5", m.get("p1") === 5);
    check("aggregate duplicates: size 1", m.size === 1);
  }

  // skip null productId
  {
    const m = aggregateStockDemand([
      { productId: null, quantity: 10 },
      { productId: "   ", quantity: 10 },
      { productId: "p1", quantity: 3 },
    ]);
    check("aggregate skips null/blank", m.size === 1 && m.get("p1") === 3);
  }

  // ignore non-positive
  {
    const m = aggregateStockDemand([
      { productId: "p1", quantity: 0 },
      { productId: "p2", quantity: -1 },
      { productId: "p3", quantity: 1.5 },
    ]);
    check("aggregate ignores non-positive", m.size === 1 && m.get("p3") === 1.5);
  }

  // fractional aggregation
  {
    const m = aggregateStockDemand([
      { productId: "p1", quantity: 0.1 },
      { productId: "p1", quantity: 0.2 },
    ]);
    check("aggregate fractional (0.1+0.2)=0.3", Math.abs((m.get("p1") ?? 0) - 0.3) < 1e-9);
  }

  // hasSufficientStock
  check("sufficient: 5>=2 true", hasSufficientStock(5, 2));
  check("sufficient: 5>=5 true (equality)", hasSufficientStock(5, 5));
  check("sufficient: 0>=1 false", !hasSufficientStock(0, 1));
  check("sufficient: 2>=3 false", !hasSufficientStock(2, 3));
  check("sufficient: 5>=5.0 true", hasSufficientStock(5, 5.0));
  check("sufficient: fractional equal", hasSufficientStock(0.3, 0.1 + 0.2));

  // message
  {
    const msg = insufficientStockMessage("A4 Paper", 2, 3);
    check("message contains product", msg.includes("A4 Paper"));
    check("message contains requested", msg.includes("3"));
    check("message contains available (2)", msg.includes("2"));
  }
  {
    const msg = insufficientStockMessage("Pen", 1, 2);
    check("message pluralization (1 unit)", msg.includes("1 unit"));
  }

  // Summary
  const total = pass + failures.length;
  console.log(
    `STOCK_HELPERS: ${pass} passed, ${failures.length} failed (${total} total)`,
  );
  if (failures.length > 0) {
    console.error("FAILURES:");
    for (const f of failures) console.error("  -", f);
    process.exitCode = 1;
  } else {
    process.exitCode = 0;
  }
}

run();
