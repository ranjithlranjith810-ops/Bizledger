// Import a BizLedger Pro JSON backup into ONE existing business.
//
// The backup shape (exported by the legacy app) is:
//   { meta, invoices[], quickInvoices[], parties[], products[] }
//
// Mapping:
//   parties        -> customer
//   products       -> product
//   invoices       -> invoice + invoice_item
//   quickInvoices  -> invoice + invoice_item (one extra "Old Balance" line)
//
// Invoices keep their ORIGINAL numbers (MI/26-27/xxx, QIN/xxxx). They are
// pinned to the financial year that CONTAINS the invoice date. Legacy "sent"
// maps to Pending and "draft" maps to Draft. GST is inclusive and computed with
// internet paise arithmetic, so line sums reconcile with the stored totals to
// the rupee (verified: 5,943,200 and 16,151,490).
//
// Idempotent: every run first removes the business's existing sales documents,
// customers and products, then re-inserts the backup. Default is a DRY RUN that
// rolls back; pass --apply to commit.
//
// USAGE (from bizledger-master):
//   npx tsx scripts/import-backup.ts
//   npx tsx scripts/import-backup.ts --apply
//   npx tsx scripts/import-backup.ts --apply --file="C:\path\backup.json"

import fs from "node:fs";
import crypto from "node:crypto";
import pg from "pg";

const APPLY = process.argv.includes("--apply");
const FILE_ARG = process.argv.find((a) => a.startsWith("--file="));
const BACKUP_PATH =
  FILE_ARG?.slice("--file=".length).replace(/^"|"$/g, "") ??
  "C:\\Users\\BALAJI\\Downloads\\BizLedger_Backup_AllYears_2026-12-13.json";
const BUSINESS_ID = "cmu3m7w2900006ce3my93sbiq";
const COMPANY_NAME = "MARIYAM INDUSTRIES";
const BUSINESS_STATE = "Tamil Nadu";
const BUSINESS_STATE_CODE = "33";
const DEFAULT_GST_RATE = 18;

type Party = {
  name: string;
  type?: string;
  phone?: string;
  email?: string;
  address?: string;
  city?: string;
  district?: string;
  state?: string;
  stateCode?: string;
  gstNumber?: string;
  paymentTerms?: string;
};

type Product = {
  name: string;
  hsnCode?: string;
  unit?: string;
  sellingPrice?: number;
  purchasePrice?: number;
  gstRate?: number;
  currentStock?: number;
  reorderLevel?: number;
};

type InvoiceLine = {
  desc: string;
  hsn?: string;
  price: number;
  qty: number;
  unit?: string;
};

type Invoice = {
  invoiceNumber: string;
  invoiceDate: string;
  type?: string;
  status?: string;
  partyName: string;
  partyAddress?: string;
  partyGst?: string;
  vehicleNo?: string;
  paymentTerms?: string;
  gstRate?: number;
  gstType?: string;
  subtotal: number;
  taxAmount: number;
  totalAmount: number;
  notes?: string;
  items: InvoiceLine[];
  _ts?: number;
};

type QuickInvoice = {
  invoiceNumber: string;
  invoiceDate: string;
  receiverName: string;
  state?: string;
  district?: string;
  stateCode?: string;
  vehicleNo?: string;
  paymentTerms?: string;
  totalAmount: number;
  productCount?: number;
  totalQty?: number;
  oldBalance?: { amount?: number; date?: string };
  items: Array<{ amount: number; hsn?: string; name: string; qty: number; rate: number }>;
  notes?: string;
  _ts?: number;
};

type Backup = {
  meta?: { company?: string; exportedAt?: string; financialYear?: string; app?: string };
  invoices: Invoice[];
  quickInvoices: QuickInvoice[];
  parties: Party[];
  products: Product[];
};

// ---------------------------------------------------------------------------
// env + db
// ---------------------------------------------------------------------------

function readEnv(): Record<string, string> {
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
if (!connectionString) throw new Error("DIRECT_URL / DATABASE_URL missing in .env.local");

const db = new pg.Client({ connectionString });

const q = async <T extends pg.QueryResultRow = pg.QueryResultRow>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> => (await db.query<T>(sql, params)).rows;

function newId(prefix: string): string {
  return `${prefix}${crypto.randomUUID().replace(/-/g, "")}`;
}

/**
 * Multi-row insert in chunks. The remote DB has ~250 ms round-trip latency, so
 * issuing one INSERT per row would take minutes; batching keeps it to seconds.
 */
async function insertRows(
  table: string,
  rows: Array<Record<string, unknown>>,
  jsonColumns: string[] = [],
  chunkSize = 50,
): Promise<void> {
  if (rows.length === 0) return;
  const columns = Object.keys(rows[0]);
  for (let start = 0; start < rows.length; start += chunkSize) {
    const chunk = rows.slice(start, start + chunkSize);
    const valuesSql = chunk
      .map(
        (_, r) =>
          `(${columns
            .map((c, i) => `$${r * columns.length + i + 1}${jsonColumns.includes(c) ? "::jsonb" : ""}`)
            .join(", ")})`,
      )
      .join(", ");
    await db.query(
      `insert into ${table} (${columns.map((c) => `"${c}"`).join(", ")}) values ${valuesSql}`,
      chunk.flatMap((row) => columns.map((c) => row[c])),
    );
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const round = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const money = (paise: number) => (paise / 100).toFixed(2);

/** Inclusive-price line -> paise breakdown. */
function splitInclusive(totalPaise: number, gstRate: number) {
  const tax = Math.round((totalPaise * gstRate) / (100 + gstRate));
  const taxable = totalPaise - tax;
  const cgst = Math.floor(tax / 2);
  const sgst = tax - cgst;
  return { taxable, tax, cgst, sgst };
}

const normalizeName = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();

function normalizeState(raw: string | undefined): string {
  const cleaned = (raw ?? "").replace(/-?\d{6}$/, "").replace(/,\s*$/, "").trim();
  if (!cleaned) return BUSINESS_STATE;
  if (/tamil\s*nadu/i.test(cleaned)) return BUSINESS_STATE;
  return cleaned;
}

function extractPincode(...values: Array<string | undefined>): string | null {
  for (const value of values) {
    const match = (value ?? "").match(/\b(\d{6})\b/);
    if (match) return match[1];
  }
  return null;
}

function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

function isoDate(date: string): string {
  return `${date}T00:00:00.000Z`;
}

function timestamp(ts: number | undefined, fallback: string): string {
  return ts && Number.isFinite(ts) ? new Date(ts).toISOString() : fallback;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const backup = JSON.parse(fs.readFileSync(BACKUP_PATH, "utf8")) as Backup;
  const now = new Date().toISOString();

  console.log(`Backup : ${BACKUP_PATH}`);
  console.log(`Company: ${backup.meta?.company ?? "(unknown)"}  exported ${backup.meta?.exportedAt ?? "?"}`);
  console.log(
    `Rows   : ${backup.invoices.length} invoices, ${backup.quickInvoices.length} quick invoices, ` +
      `${backup.parties.length} parties, ${backup.products.length} products`,
  );

  await db.connect();
  await db.query("BEGIN");
  await db.query("set local statement_timeout='120s'");
  await db.query("set local lock_timeout='30s'");

  try {
    // 1. Business + financial year -------------------------------------------
    const business = (
      await q(
        `select id, name, "legalName", "companyProfileJson", "stateCode", state, gstin
           from business where id = $1`,
        [BUSINESS_ID],
      )
    )[0] as
      | {
          id: string;
          name: string;
          legalName: string | null;
          companyProfileJson: Record<string, unknown> | null;
          stateCode: string | null;
          state: string | null;
          gstin: string | null;
        }
      | undefined;
    if (!business) throw new Error(`Business ${BUSINESS_ID} not found`);

    const fys = await q<{ id: string; name: string; startDate: Date; endDate: Date }>(
      `select id, name, "startDate", "endDate" from financial_year where "businessId" = $1 order by "startDate"`,
      [BUSINESS_ID],
    );
    if (fys.length === 0) throw new Error("No financial year found for business");

    function fyFor(date: string) {
      const ts = new Date(isoDate(date)).getTime();
      const found = fys.find((fy) => ts >= fy.startDate.getTime() && ts <= fy.endDate.getTime());
      if (!found) throw new Error(`No financial year contains ${date}`);
      return found;
    }

    // 2. Rename the business --------------------------------------------------
    await db.query(
      `update business set name = $2, "legalName" = $2, "updatedAt" = now() where id = $1`,
      [BUSINESS_ID, COMPANY_NAME],
    );
    console.log(`\nBusiness renamed: "${business.name}" -> "${COMPANY_NAME}"`);

    // 3. Remove existing sales data ------------------------------------------
    const invoiceIds = await q<{ id: string }>(`select id from invoice where "businessId" = $1`, [BUSINESS_ID]);
    const quotationIds = await q<{ id: string }>(`select id from quotation where "businessId" = $1`, [BUSINESS_ID]);
    const estimateIds = await q<{ id: string }>(`select id from estimate where "businessId" = $1`, [BUSINESS_ID]);
    const poIds = await q<{ id: string }>(`select id from purchase_order where "businessId" = $1`, [BUSINESS_ID]);

    await db.query(
      `delete from invoice_item where "invoiceId" = any($1::text[])`,
      [invoiceIds.map((r) => r.id)],
    );
    await db.query(`delete from invoice where "businessId" = $1`, [BUSINESS_ID]);
    await db.query(
      `delete from quotation_item where "quotationId" = any($1::text[])`,
      [quotationIds.map((r) => r.id)],
    );
    await db.query(`delete from quotation where "businessId" = $1`, [BUSINESS_ID]);
    await db.query(
      `delete from estimate_item where "estimateId" = any($1::text[])`,
      [estimateIds.map((r) => r.id)],
    );
    await db.query(`delete from estimate where "businessId" = $1`, [BUSINESS_ID]);
    await db.query(
      `delete from purchase_order_item where "purchaseOrderId" = any($1::text[])`,
      [poIds.map((r) => r.id)],
    );
    await db.query(`delete from purchase_order where "businessId" = $1`, [BUSINESS_ID]);
    await db.query(`delete from customer_branch where "businessId" = $1`, [BUSINESS_ID]);
    await db.query(`delete from customer where "businessId" = $1`, [BUSINESS_ID]);
    await db.query(`delete from product where "businessId" = $1`, [BUSINESS_ID]);

    console.log(
      `Removed: ${invoiceIds.length} invoices, ${quotationIds.length} quotations, ` +
        `${estimateIds.length} estimates, ${poIds.length} purchase orders, existing customers/products`,
    );

    // 4. Customers ------------------------------------------------------------
    const customerIdByName = new Map<string, string>();
    const customerRows: Array<Record<string, unknown>> = [];

    backup.parties.forEach((party, index) => {
      const id = newId("impc");
      const name = party.name.trim();
      const key = normalizeName(name);
      customerIdByName.set(key, id);

      const city = (party.city || party.district || "").replace(/-?\d{6}$/, "").trim() || null;
      const pincode = extractPincode(party.district, party.city, party.address);
      const state = normalizeState(party.state);
      const stateCode = party.stateCode?.trim() || BUSINESS_STATE_CODE;
      const address = party.address?.trim() || null;

      customerRows.push({
        id,
        businessId: BUSINESS_ID,
        code: `CUST-${String(index + 1).padStart(4, "0")}`,
        type: party.type === "individual" ? "individual" : "business",
        name,
        avatarInitials: initials(name),
        gstStatus: party.gstNumber?.trim() ? "registered" : "unregistered",
        gstin: party.gstNumber?.trim() || null,
        contactMobile: party.phone?.trim() || null,
        contactEmail: party.email?.trim() || null,
        billingAddressLine1: address,
        billingCity: city,
        billingState: state,
        billingPincode: pincode,
        billingCountry: "India",
        shippingAddressLine1: address,
        shippingCity: city,
        shippingState: state,
        shippingPincode: pincode,
        shippingCountry: "India",
        sameAsBilling: true,
        stateCode,
        paymentTerms: party.paymentTerms?.trim() || "Immediate",
        status: "Active",
        createdDate: now,
        createdAt: now,
        updatedAt: now,
      });
    });

    await insertRows("customer", customerRows);
    console.log(`Inserted ${customerRows.length} customers`);

    // 5. Products -------------------------------------------------------------
    const productIdByName = new Map<string, string>();
    const productRows: Array<Record<string, unknown>> = [];
    const usedSkus = new Set<string>();

    backup.products.forEach((product, index) => {
      const id = newId("impp");
      const name = product.name.trim();
      productIdByName.set(normalizeName(name), id);

      let sku = `SKU-${String(200001 + index)}`;
      while (usedSkus.has(sku)) sku = `SKU-${String(200001 + index)}-${crypto.randomInt(10, 99)}`;
      usedSkus.add(sku);

      const unitRaw = (product.unit ?? "Pcs").trim();
      const unit = /^(pcs|nos|no|numbers?)$/i.test(unitRaw) ? "Pcs" : unitRaw || "Pcs";

      productRows.push({
        id,
        businessId: BUSINESS_ID,
        name,
        sku,
        category: "General",
        unit,
        unitPrice: round(Number(product.sellingPrice ?? 0)),
        stockQuantity: round(Number(product.currentStock ?? 0)),
        hsnSac: product.hsnCode?.trim() || null,
        gstRate: Number(product.gstRate ?? DEFAULT_GST_RATE),
        createdAt: now,
        updatedAt: now,
      });
    });

    await insertRows("product", productRows);
    console.log(`Inserted ${productRows.length} products`);

    // 6. Documents ------------------------------------------------------------
    const companyProfile = business.companyProfileJson ?? {};
    const companySnapshot: Record<string, string> = { companyName: COMPANY_NAME, country: "India" };
    for (const key of ["streetAddress", "addressLine1", "addressLine2", "city", "state", "pincode", "gstin", "pan", "mobile", "email"]) {
      const value = typeof companyProfile[key] === "string" ? (companyProfile[key] as string).trim() : "";
      if (value) companySnapshot[key] = value;
    }
    if (!companySnapshot.gstin && business.gstin) companySnapshot.gstin = business.gstin;
    if (!companySnapshot.pan && typeof companyProfile.pan === "string") companySnapshot.pan = companyProfile.pan;

    let fullInvoices = 0;
    let fullTotalPaise = 0;
    const importedNumbers = new Set<string>();

    type PendingItem = {
      productId: string | null;
      productName: string;
      hsnSac: string | null;
      unit: string;
      quantity: number;
      rate: number;
      pricingMode: string;
      gstRate: number;
      taxableAmount: string;
      cgst: string;
      sgst: string;
      igst: string;
      taxAmount: string;
      totalAmount: string;
    };

    const invoiceRows: Array<Record<string, unknown>> = [];
    const itemRows: Array<Record<string, unknown>> = [];

    function queueInvoice(args: {
      invoiceNumber: string;
      invoiceDate: string;
      fyId: string;
      customerId: string | null;
      placeOfSupply: string;
      status: string;
      subtotalPaise: number;
      taxablePaise: number;
      taxPaise: number;
      cgstPaise: number;
      sgstPaise: number;
      igstPaise: number;
      grandTotalPaise: number;
      notes: string | null;
      vehicleNumber: string | null;
      customerSnapshot: Record<string, string>;
      createdAt: string;
      items: PendingItem[];
    }) {
      const invoiceId = newId("impi");
      invoiceRows.push({
        id: invoiceId,
        businessId: BUSINESS_ID,
        financialYearId: args.fyId,
        invoiceNumber: args.invoiceNumber,
        invoiceDate: isoDate(args.invoiceDate),
        customerId: args.customerId,
        placeOfSupply: args.placeOfSupply,
        placeOfSupplyCode: BUSINESS_STATE_CODE,
        taxType: "intrastate",
        status: args.status,
        pricingMode: "inclusive",
        subtotal: money(args.subtotalPaise),
        totalDiscount: "0.00",
        taxableAmount: money(args.taxablePaise),
        cgst: money(args.cgstPaise),
        sgst: money(args.sgstPaise),
        igst: money(args.igstPaise),
        totalTax: money(args.taxPaise),
        grandTotal: money(args.grandTotalPaise),
        notes: args.notes,
        customerSnapshot: JSON.stringify(args.customerSnapshot),
        companySnapshot: JSON.stringify(companySnapshot),
        vehicleSnapshot: JSON.stringify(
          args.vehicleNumber ? { vehicleNumber: args.vehicleNumber } : {},
        ),
        createdAt: args.createdAt,
        updatedAt: args.createdAt,
      });

      for (const item of args.items) {
        itemRows.push({
          id: newId("impi"),
          invoiceId,
          productId: item.productId,
          productName: item.productName,
          sku: null,
          hsnSac: item.hsnSac,
          unit: item.unit,
          quantity: item.quantity,
          rate: item.rate,
          pricingMode: "inclusive",
          gstRate: item.gstRate,
          taxableAmount: item.taxableAmount,
          cgst: item.cgst,
          sgst: item.sgst,
          igst: item.igst,
          taxAmount: item.taxAmount,
          totalAmount: item.totalAmount,
          createdAt: args.createdAt,
          updatedAt: args.createdAt,
        });
      }
    }

    for (const invoice of backup.invoices) {
      const fy = fyFor(invoice.invoiceDate);
      const gstRate = Number(invoice.gstRate ?? DEFAULT_GST_RATE);
      const createdAt = timestamp(invoice._ts, now);

      let totalPaise = 0;
      let taxPaise = 0;
      let cgstPaise = 0;
      let sgstPaise = 0;
      const items: PendingItem[] = invoice.items.map((line) => {
        const lineTotal = Math.round(Number(line.price) * Number(line.qty) * 100);
        const split = splitInclusive(lineTotal, gstRate);
        totalPaise += lineTotal;
        taxPaise += split.tax;
        cgstPaise += split.cgst;
        sgstPaise += split.sgst;
        return {
          productId: productIdByName.get(normalizeName(line.desc)) ?? null,
          productName: line.desc.trim(),
          hsnSac: line.hsn?.trim() || null,
          unit: line.unit?.trim() || "Pcs",
          quantity: Number(line.qty),
          rate: round(Number(line.price)),
          pricingMode: "inclusive",
          gstRate,
          taxableAmount: money(split.taxable),
          cgst: money(split.cgst),
          sgst: money(split.sgst),
          igst: "0.00",
          taxAmount: money(split.tax),
          totalAmount: money(lineTotal),
        };
      });

      const expected = Math.round(Number(invoice.totalAmount) * 100);
      if (totalPaise !== expected) {
        throw new Error(
          `${invoice.invoiceNumber}: line sum ${money(totalPaise)} != totalAmount ${money(expected)}`,
        );
      }
      if (importedNumbers.has(invoice.invoiceNumber)) {
        throw new Error(`Duplicate invoice number ${invoice.invoiceNumber}`);
      }
      importedNumbers.add(invoice.invoiceNumber);

      const customerId = customerIdByName.get(normalizeName(invoice.partyName)) ?? null;
      const customerSnapshot: Record<string, string> = {
        name: invoice.partyName.trim(),
        country: "India",
        state: BUSINESS_STATE,
        stateCode: BUSINESS_STATE_CODE,
      };
      if (invoice.partyAddress?.trim()) customerSnapshot.address = invoice.partyAddress.trim();
      if (invoice.partyGst?.trim()) customerSnapshot.gstin = invoice.partyGst.trim();
      const pincode = extractPincode(invoice.partyAddress);
      if (pincode) customerSnapshot.pincode = pincode;

      queueInvoice({
        invoiceNumber: invoice.invoiceNumber,
        invoiceDate: invoice.invoiceDate,
        fyId: fy.id,
        customerId,
        placeOfSupply: `${BUSINESS_STATE} (${BUSINESS_STATE_CODE})`,
        status: invoice.status === "draft" ? "Draft" : "Pending",
        subtotalPaise: totalPaise - taxPaise,
        taxablePaise: totalPaise - taxPaise,
        taxPaise,
        cgstPaise,
        sgstPaise,
        igstPaise: 0,
        grandTotalPaise: totalPaise,
        notes: invoice.notes?.trim() || null,
        vehicleNumber: invoice.vehicleNo?.trim() || null,
        customerSnapshot,
        createdAt,
        items,
      });

      fullInvoices++;
      fullTotalPaise += totalPaise;
    }

    // Quick invoices: the duplicate export of QIN/0044 (4 copies, same sale)
    // keeps only the newest copy.
    const quickByNumber = new Map<string, QuickInvoice>();
    let duplicatesDropped = 0;
    for (const quick of backup.quickInvoices) {
      const current = quickByNumber.get(quick.invoiceNumber);
      if (!current) {
        quickByNumber.set(quick.invoiceNumber, quick);
      } else {
        duplicatesDropped++;
        if ((quick._ts ?? 0) > (current._ts ?? 0)) quickByNumber.set(quick.invoiceNumber, quick);
      }
    }

    let quickInvoices = 0;
    let quickTotalPaise = 0;
    let oldBalancePaise = 0;
    let unmatchedQuickCustomers = 0;

    for (const quick of quickByNumber.values()) {
      const fy = fyFor(quick.invoiceDate);
      const createdAt = timestamp(quick._ts, now);
      const state = normalizeState(quick.state);
      const stateCode = quick.stateCode?.trim() || BUSINESS_STATE_CODE;
      const isIntrastate = stateCode === BUSINESS_STATE_CODE;

      let itemsTotalPaise = 0;
      let taxPaise = 0;
      let cgstPaise = 0;
      let sgstPaise = 0;
      let igstPaise = 0;
      const items: PendingItem[] = quick.items.map((line) => {
        const lineTotal = Math.round(Number(line.amount) * 100);
        const split = splitInclusive(lineTotal, DEFAULT_GST_RATE);
        itemsTotalPaise += lineTotal;
        taxPaise += split.tax;
        if (isIntrastate) {
          cgstPaise += split.cgst;
          sgstPaise += split.sgst;
        } else {
          igstPaise += split.tax;
        }
        return {
          productId: productIdByName.get(normalizeName(line.name)) ?? null,
          productName: line.name.trim(),
          hsnSac: line.hsn?.trim() || null,
          unit: "Pcs",
          quantity: Number(line.qty),
          rate: round(Number(line.rate)),
          pricingMode: "inclusive",
          gstRate: DEFAULT_GST_RATE,
          taxableAmount: money(split.taxable),
          cgst: money(isIntrastate ? split.cgst : 0),
          sgst: money(isIntrastate ? split.sgst : 0),
          igst: money(isIntrastate ? 0 : split.tax),
          taxAmount: money(split.tax),
          totalAmount: money(lineTotal),
        };
      });

      const old = Math.round(Number(quick.oldBalance?.amount ?? 0) * 100);
      if (old > 0) {
        oldBalancePaise += old;
        items.push({
          productId: null,
          productName: "Old Balance",
          hsnSac: null,
          unit: "Pcs",
          quantity: 1,
          rate: old / 100,
          pricingMode: "inclusive",
          gstRate: 0,
          taxableAmount: money(old),
          cgst: "0.00",
          sgst: "0.00",
          igst: "0.00",
          taxAmount: "0.00",
          totalAmount: money(old),
        });
      }

      const grandTotal = itemsTotalPaise + old;
      const expected = Math.round(Number(quick.totalAmount) * 100);
      if (grandTotal !== expected) {
        throw new Error(
          `${quick.invoiceNumber}: items+old ${money(grandTotal)} != totalAmount ${money(expected)}`,
        );
      }
      if (importedNumbers.has(quick.invoiceNumber)) {
        throw new Error(`Duplicate invoice number ${quick.invoiceNumber}`);
      }
      importedNumbers.add(quick.invoiceNumber);

      let customerId = customerIdByName.get(normalizeName(quick.receiverName)) ?? null;
      if (!customerId) unmatchedQuickCustomers++;

      const customerSnapshot: Record<string, string> = {
        name: quick.receiverName.trim(),
        country: "India",
        state,
        stateCode,
      };
      if (quick.district?.trim()) customerSnapshot.city = quick.district.trim();
      const pincode = extractPincode(quick.district);
      if (pincode) customerSnapshot.pincode = pincode;

      const notes = quick.notes?.trim();
      const oldDate = quick.oldBalance?.date?.trim();

      queueInvoice({
        invoiceNumber: quick.invoiceNumber,
        invoiceDate: quick.invoiceDate,
        fyId: fy.id,
        customerId,
        placeOfSupply: `${state} (${stateCode})`,
        status: "Pending",
        subtotalPaise: itemsTotalPaise + old - taxPaise,
        taxablePaise: itemsTotalPaise + old - taxPaise,
        taxPaise,
        cgstPaise,
        sgstPaise,
        igstPaise,
        grandTotalPaise: grandTotal,
        notes: [notes, old > 0 ? `Old balance carried forward${oldDate ? ` (as on ${oldDate})` : ""}` : null]
          .filter(Boolean)
          .join("\n") || null,
        vehicleNumber: quick.vehicleNo?.trim() || null,
        customerSnapshot,
        createdAt,
        items,
      });

      quickInvoices++;
      quickTotalPaise += grandTotal;
    }

    // Insert documents in batches (50 invoices / 200 items per statement).
    await insertRows("invoice", invoiceRows, ["customerSnapshot", "companySnapshot", "vehicleSnapshot"]);
    await insertRows("invoice_item", itemRows, [], 200);
    console.log(`Inserted ${invoiceRows.length} invoice rows and ${itemRows.length} line items`);

    // 7. Recompute customer totals -------------------------------------------
    await db.query(
      `update customer c
          set "totalInvoices" = agg.count,
              "totalSales" = agg.sales,
              "outstandingBalance" = agg.outstanding,
              "updatedAt" = now()
         from (
           select "customerId",
                  count(*) filter (where status <> 'Cancelled')::int as count,
                  coalesce(sum("grandTotal") filter (where status <> 'Cancelled'), 0) as sales,
                  coalesce(sum("grandTotal") filter (where status in ('Pending', 'Overdue')), 0) as outstanding
             from invoice
            where "businessId" = $1 and "customerId" is not null
            group by "customerId"
         ) agg
        where c.id = agg."customerId" and c."businessId" = $1`,
      [BUSINESS_ID],
    );

    // 8. Report ---------------------------------------------------------------
    const counts = (
      await q<{ customers: number; products: number; invoices: number; items: number }>(
        `select
           (select count(*) from customer where "businessId" = $1)::int as customers,
           (select count(*) from product where "businessId" = $1)::int as products,
           (select count(*) from invoice where "businessId" = $1)::int as invoices,
           (select count(*) from invoice_item i join invoice v on v.id = i."invoiceId" where v."businessId" = $1)::int as items`,
        [BUSINESS_ID],
      )
    )[0];

    console.log(`\nImported ${fullInvoices} invoices worth ${money(fullTotalPaise)}`);
    console.log(
      `Imported ${quickInvoices} quick invoices worth ${money(quickTotalPaise)} ` +
        `(incl. old balance ${money(oldBalancePaise)}); dropped ${duplicatesDropped} duplicate export(s)`,
    );
    console.log(
      `Customers ${counts.customers}, products ${counts.products}, invoices ${counts.invoices}, ` +
        `line items ${counts.items}, unmatched quick-invoice customers ${unmatchedQuickCustomers}`,
    );
    console.log(`Invoice total: ${money(fullTotalPaise + quickTotalPaise)}`);

    if (APPLY) {
      await db.query("COMMIT");
      console.log("\nAPPLIED — changes committed.");
    } else {
      await db.query("ROLLBACK");
      console.log("\nDRY RUN — rolled back. Re-run with --apply to commit.");
    }
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    console.error("\nFAILED — rolled back:", error);
    process.exitCode = 1;
  } finally {
    await db.end();
  }
}

void main();
