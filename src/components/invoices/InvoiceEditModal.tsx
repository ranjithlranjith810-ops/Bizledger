"use client";

import React, { useEffect, useState } from "react";
import { useApp } from "@/context/AppContext";
import {
  Invoice,
  PricingMode,
  BusinessBranch,
  CustomerBranch,
} from "@/types";
import {
  calculateInvoiceTotals,
  calculateLineTotals,
  normalizeManualInvoiceNumber,
  resolveTaxType,
} from "@/lib/invoice";
import { stateWithCode, INDIAN_STATES } from "@/lib/india";
import { useSubmitGuard } from "@/hooks/useSubmitGuard";
import { useModalBehavior } from "@/components/shared/useModalBehavior";
import { SearchablePicker } from "@/components/invoices/SearchablePicker";
import { businessBranchesApi } from "@/lib/api/business-branches";
import { customerBranchesApi } from "@/lib/api/customer-branches";
import {
  validatePrice,
  validateQuantity,
  validateGstRate,
  validateHsnSAC,
  validateVehicleNumber,
  normalizeBusinessText,
} from "@/lib/validation";
import { X, FileText, Check, Plus, Trash2, ShieldCheck } from "lucide-react";
import { Icon } from "../ui/Icon";

interface EditableLine {
  id: string;
  productId?: string;
  description: string;
  hsnSac: string;
  unit: string;
  gstRate: number;
  quantity: number;
  unitPrice: number;
}

interface InvoiceEditModalProps {
  invoice: Invoice;
  onClose?: () => void;
}

const GST_RATES = [0, 0.25, 3, 5, 12, 18, 28];

/**
 * Full invoice editor. Every content field can be changed — customer, invoice
 * date (the financial year is re-derived from it), due date, place of supply,
 * pricing mode, notes, terms, e-way bill, vehicle and the line items. The
 * server re-snapshots the customer/product/branch blocks and recomputes all
 * totals; status still moves only through the lifecycle endpoint.
 */
export const InvoiceEditModal: React.FC<InvoiceEditModalProps> = ({
  invoice,
  onClose,
}) => {
  const {
    products,
    customers,
    companyProfile,
    updateInvoice,
    activeBusinessId,
  } = useApp();

  const initialPlaceOfSupply = (() => {
    const stored = invoice.placeOfSupply || "";
    if (!stored) return "";
    if (/\(\d+\)/.test(stored)) return stored;
    const found = INDIAN_STATES.find(
      (s) =>
        s.name.toLowerCase() === stored.toLowerCase() ||
        s.code === invoice.placeOfSupplyCode,
    );
    return found ? `${found.name} (${found.code})` : stored;
  })();
  const initialPlaceOfSupplyCode =
    invoice.placeOfSupplyCode ||
    (/\((\d+)\)/.exec(initialPlaceOfSupply)?.[1] ?? "");

  const [invoiceNumber, setInvoiceNumber] = useState<string>(
    invoice.invoiceNumber || "",
  );
  const [customerId, setCustomerId] = useState<string>(invoice.customerId || "");
  const [date, setDate] = useState<string>(invoice.date || "");
  const [dueDate, setDueDate] = useState<string>(invoice.dueDate || "");
  const [placeOfSupply, setPlaceOfSupply] = useState<string>(
    initialPlaceOfSupply,
  );
  const [placeOfSupplyCode, setPlaceOfSupplyCode] = useState<string>(
    initialPlaceOfSupplyCode,
  );
  const [pricingMode, setPricingMode] = useState<PricingMode>(
    invoice.pricingMode || "inclusive",
  );
  const [sellerBranches, setSellerBranches] = useState<BusinessBranch[]>([]);
  const [customerBranches, setCustomerBranches] = useState<CustomerBranch[]>(
    [],
  );
  const [sellerBranchId, setSellerBranchId] = useState<string>(
    invoice.sellerBranchId || "",
  );
  const [customerBranchId, setCustomerBranchId] = useState<string>(
    invoice.customerBranchId || "",
  );
  const [notes, setNotes] = useState<string>(invoice.notes || "");
  const [terms, setTerms] = useState<string>(invoice.terms || "");
  const [vehicleNumber, setVehicleNumber] = useState<string>(
    invoice.vehicle?.vehicleNumber || "",
  );
  const [driverName, setDriverName] = useState<string>(
    invoice.vehicle?.driverName || "",
  );
  const [vehicleStatus, setVehicleStatus] = useState<string>(
    invoice.vehicle?.status || "Loaded",
  );
  const [ewayBillNumber, setEwayBillNumber] = useState<string>(
    invoice.ewayBillNumber || "",
  );
  const [ewayBillDate, setEwayBillDate] = useState<string>(
    invoice.ewayBillDate || "",
  );
  const [lines, setLines] = useState<EditableLine[]>(() =>
    invoice.items.map((it) => ({
      id: it.id,
      productId: it.productId,
      description: it.description,
      hsnSac: it.hsnSac || "",
      unit: it.unit,
      gstRate: it.gstRate,
      quantity: it.quantity,
      unitPrice: it.unitPrice,
    })),
  );
  const [error, setError] = useState<string | null>(null);
  const { isSubmitting, run } = useSubmitGuard();

  const selectedCustomer = customers.find((c) => c.id === customerId);

  const close = () => {
    if (onClose) onClose();
  };

  const dialogRef = useModalBehavior(close);

  const sellerStateCode = (() => {
    const m = /\((\d+)\)/.exec(stateWithCode(companyProfile.state));
    return m ? m[1] : "";
  })();
  const taxType = resolveTaxType(sellerStateCode, placeOfSupplyCode);

  const totals = calculateInvoiceTotals(
    lines.map((it) => ({
      quantity: it.quantity,
      unitPrice: it.unitPrice,
      gstRate: it.gstRate,
    })),
    pricingMode,
    taxType,
  );

  // Seller branches (company) and the selected customer's ship-to branches.
  // Both are optional: an empty selection means the server keeps/falls back to
  // the default branch, and the snapshots are always rebuilt server-side.
  useEffect(() => {
    if (!activeBusinessId) return;
    let cancelled = false;
    void businessBranchesApi
      .list(activeBusinessId)
      .then(({ branches }) => {
        if (cancelled) return;
        const active = branches.filter((b) => b.isActive);
        setSellerBranches(active);
        setSellerBranchId((prev) =>
          prev && active.some((b) => b.id === prev)
            ? prev
            : active.find((b) => b.isDefault)?.id ?? "",
        );
      })
      .catch(() => {
        if (!cancelled) setSellerBranches([]);
      });
    return () => {
      cancelled = true;
    };
  }, [activeBusinessId]);

  useEffect(() => {
    // Initial state is already empty; a cleared customer is handled by
    // handleCustomerSelect. Nothing to synchronously reset here.
    if (!activeBusinessId || !customerId) return;
    let cancelled = false;
    void customerBranchesApi
      .list(activeBusinessId, customerId)
      .then(({ branches }) => {
        if (cancelled) return;
        const active = branches.filter((b) => b.isActive);
        setCustomerBranches(active);
        setCustomerBranchId((prev) =>
          prev && active.some((b) => b.id === prev)
            ? prev
            : active.find((b) => b.isDefault)?.id ?? "",
        );
      })
      .catch(() => {
        if (!cancelled) {
          setCustomerBranches([]);
          setCustomerBranchId("");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeBusinessId, customerId]);

  const handleCustomerSelect = (id: string) => {
    setCustomerId(id);
    setCustomerBranches([]);
    setCustomerBranchId("");
    const cust = customers.find((c) => c.id === id);
    if (cust?.billingAddress?.state) {
      const full = stateWithCode(cust.billingAddress.state);
      setPlaceOfSupply(full);
      const codeMatch = /\((\d+)\)/.exec(full);
      setPlaceOfSupplyCode(codeMatch ? codeMatch[1] : "");
    }
  };

  const handlePlaceOfSupplyChange = (value: string) => {
    setPlaceOfSupply(value);
    const codeMatch = /\((\d+)\)/.exec(value);
    setPlaceOfSupplyCode(codeMatch ? codeMatch[1] : "");
  };

  const replaceProduct = (index: number, productId: string) => {
    const prod = products.find((p) => p.id === productId);
    if (!prod) return;
    setLines((prev) =>
      prev.map((it, i) =>
        i === index
          ? {
              ...it,
              productId: prod.id,
              description: normalizeBusinessText(prod.name),
              hsnSac: prod.hsnSac,
              unit: prod.unit || "Pcs",
              gstRate: prod.gstRate,
            }
          : it,
      ),
    );
  };

  const updateLine = (index: number, patch: Partial<EditableLine>) => {
    setLines((prev) =>
      prev.map((it, i) => (i === index ? { ...it, ...patch } : it)),
    );
  };

  const addLine = () => {
    setLines((prev) => [
      ...prev,
      {
        id: `new-${Date.now()}-${prev.length}`,
        description: "",
        hsnSac: "",
        unit: "Pcs",
        gstRate: 18,
        quantity: 1,
        unitPrice: 0,
      },
    ]);
  };

  const removeLine = (index: number) => {
    setLines((prev) => prev.filter((_, i) => i !== index));
  };

  const submit = async () => {
    if (lines.length === 0) {
      setError("An invoice needs at least one line item.");
      return;
    }
    if (!date) {
      setError("Invoice date is required.");
      return;
    }
    const parsed = normalizeManualInvoiceNumber(invoiceNumber);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    for (const it of lines) {
      const desc = normalizeBusinessText(it.description);
      if (!it.productId && !desc) {
        setError("Every custom line needs a description.");
        return;
      }
      const hsn = it.hsnSac ? validateHsnSAC(true).validate(it.hsnSac) : null;
      const qty = validateQuantity().validate(String(it.quantity));
      const price = validatePrice().validate(String(it.unitPrice));
      const gst = validateGstRate().validate(String(it.gstRate));
      if (hsn || qty || price || gst) {
        setError(hsn || qty || price || gst || "");
        return;
      }
    }
    if (vehicleNumber.trim()) {
      const veh = validateVehicleNumber(true).validate(vehicleNumber);
      if (veh) {
        setError(veh);
        return;
      }
    }
    setError(null);

    const cust = selectedCustomer;
    const billing = cust?.billingAddress;
    const customerAddress = [
      billing?.addressLine1,
      billing?.city,
      billing?.state,
      billing?.pincode,
    ]
      .filter(Boolean)
      .join(", ");

    const updated: Invoice = {
      ...invoice,
      invoiceNumber: parsed.value,
      customerId,
      customerName: cust?.name ?? invoice.customerName,
      customerGstin: cust?.gstin ?? invoice.customerGstin,
      customerAddress: cust ? customerAddress : invoice.customerAddress,
      customerPhone: cust?.primaryContact?.mobile ?? invoice.customerPhone,
      date,
      dueDate,
      placeOfSupply,
      placeOfSupplyCode,
      sellerBranchId: sellerBranchId || undefined,
      customerBranchId: customerBranchId || undefined,
      pricingMode,
      notes: notes.trim() ? notes.trim() : undefined,
      terms,
      vehicle:
        vehicleNumber.trim() || driverName.trim()
          ? {
              vehicleNumber: vehicleNumber.trim() || undefined,
              driverName: normalizeBusinessText(driverName) || undefined,
              status: vehicleStatus,
            }
          : undefined,
      ewayBillNumber: ewayBillNumber.trim() || undefined,
      ewayBillDate: ewayBillDate || undefined,
      items: lines.map((it) => {
        const line = calculateLineTotals(
          { quantity: it.quantity, unitPrice: it.unitPrice, gstRate: it.gstRate },
          pricingMode,
          taxType,
        );
        return {
          id: it.id,
          productId: it.productId,
          description: normalizeBusinessText(it.description) || "ITEM",
          hsnSac: it.hsnSac || undefined,
          quantity: it.quantity,
          unit: it.unit,
          unitPrice: it.unitPrice,
          taxableAmount: line.taxable,
          gstRate: it.gstRate,
          taxAmount: line.taxAmount,
          totalAmount: line.totalAmount,
        };
      }),
      subtotal: totals.subtotal,
      cgst: totals.cgst,
      sgst: totals.sgst,
      igst: totals.igst,
      totalTax: totals.totalTax,
      grandTotal: totals.grandTotal,
    };
    const ok = await updateInvoice(updated);
    if (ok) close();
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void run(submit);
  };

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-labelledby="invoice-edit-title"
      className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto"
    >
      <div className="bg-white rounded-2xl shadow-2xl max-w-5xl w-full max-h-[92vh] flex flex-col overflow-hidden border border-[#eceef0] animate-in fade-in zoom-in-95">
        <div className="px-6 py-4 border-b border-[#eceef0] flex items-center justify-between bg-[#f7f9fb]">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-[#eef6ff] text-[#0057c8] flex items-center justify-center">
              <FileText className="w-5 h-5" />
            </div>
            <div>
              <h3 id="invoice-edit-title" className="text-base font-bold text-[#191c1e]">
                Edit Tax Invoice
              </h3>
              <p className="text-xs text-gray-500">
                Change any field below — totals and snapshots are recalculated
                by the server.
              </p>
            </div>
          </div>
          <button
            onClick={close}
            aria-label="Close invoice edit dialog"
            className="p-2 text-gray-400 hover:text-gray-700 hover:bg-gray-200 rounded-lg transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form
          onSubmit={handleSubmit}
          className="flex-1 overflow-y-auto p-6 space-y-5 text-xs"
        >
          <div className="flex items-start gap-2.5 bg-emerald-50 border border-emerald-200 text-emerald-900 rounded-xl px-4 py-3">
            <ShieldCheck className="w-4 h-4 mt-0.5 shrink-0" />
            <div className="text-xs">
              <span className="font-semibold block">Full edit access</span>
              <p className="text-emerald-800 mt-0.5">
                Every content field can be changed. The financial year is
                derived from the invoice date, and all totals are recomputed by
                the server — they can never be typed in directly. Status is
                changed separately from the invoice view.
              </p>
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className="bg-red-50 border border-red-200 text-red-700 rounded-xl px-4 py-3 text-xs"
            >
              {error}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 bg-[#f7f9fb] p-4 rounded-xl border border-[#eceef0]">
            <div className="sm:col-span-2">
              <label className="block font-semibold text-gray-700 mb-1">
                Customer
              </label>
              <SearchablePicker
                items={customers}
                value={customerId}
                onSelect={handleCustomerSelect}
                getLabel={(c) => c.name}
                getSub={(c) =>
                  `GSTIN: ${c.gstin || "-"} · ${c.billingAddress?.city || ""} · ${
                    c.billingAddress?.state || ""
                  }`
                }
                searchText={(c) =>
                  `${c.name} ${c.gstin || ""} ${c.primaryContact?.mobile || ""} ${
                    c.billingAddress?.city || ""
                  } ${c.billingAddress?.state || ""}`
                }
                placeholder="Select customer..."
                emptyText="No customers found."
              />
              <p className="mt-1 text-[11px] text-gray-500">
                Leave empty to keep this a receiver-only (cash/quick) invoice.
              </p>
            </div>

            <div>
              <label className="block font-semibold text-gray-700 mb-1">
                Invoice Number
              </label>
              <input
                type="text"
                value={invoiceNumber}
                onChange={(e) => {
                  setInvoiceNumber(e.target.value);
                  if (error) setError(null);
                }}
                className="w-full rounded-lg border border-[#eceef0] px-3 py-2 font-mono font-bold uppercase focus:outline-none focus:border-[#93000b]"
                placeholder="e.g. INV/FY26-27/0042"
                maxLength={64}
              />
            </div>

            <div>
              <label className="block font-semibold text-gray-700 mb-1">
                Invoice Date <span className="text-rose-500">*</span>
              </label>
              <input
                type="date"
                required
                value={date}
                onChange={(e) => setDate(e.target.value)}
                className="w-full py-2 px-3 bg-white border border-[#eceef0] focus:border-[#93000b] rounded-lg outline-none"
              />
              <p className="mt-1 text-[11px] text-gray-500">
                The financial year follows this date.
              </p>
            </div>

            <div>
              <label className="block font-semibold text-gray-700 mb-1">
                Due Date
              </label>
              <input
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
                className="w-full py-2 px-3 bg-white border border-[#eceef0] focus:border-[#93000b] rounded-lg outline-none"
              />
            </div>

            <div>
              <label className="block font-semibold text-gray-700 mb-1">
                Place of Supply
              </label>
              <select
                value={placeOfSupply}
                onChange={(e) => handlePlaceOfSupplyChange(e.target.value)}
                className="w-full bg-white border border-[#eceef0] focus:border-[#93000b] py-2 px-3 rounded-lg outline-none font-medium"
              >
                <option value="">Not specified</option>
                {INDIAN_STATES.map((s) => (
                  <option key={s.code} value={`${s.name} (${s.code})`}>
                    {s.name} ({s.code})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block font-semibold text-gray-700 mb-1">
                Price Type
              </label>
              <select
                value={pricingMode}
                onChange={(e) => setPricingMode(e.target.value as PricingMode)}
                className="w-full bg-white border border-[#eceef0] focus:border-[#93000b] py-2 px-3 rounded-lg outline-none font-medium"
              >
                <option value="inclusive">GST Inclusive</option>
                <option value="exclusive">GST Exclusive</option>
              </select>
            </div>

            <div>
              <label className="block font-semibold text-gray-700 mb-1">
                Tax Type
              </label>
              <div className="py-2 px-3 bg-white border border-[#eceef0] rounded-lg text-gray-700 font-medium">
                {taxType === "interstate" ? "IGST (inter-state)" : "CGST + SGST (intra-state)"}
              </div>
            </div>

            <div>
              <label className="block font-semibold text-gray-700 mb-1">
                Seller / Company Branch
              </label>
              <select
                value={sellerBranchId}
                onChange={(e) => setSellerBranchId(e.target.value)}
                className="w-full bg-white border border-[#eceef0] focus:border-[#93000b] py-2 px-3 rounded-lg outline-none font-medium"
              >
                <option value="">Use default branch / primary address</option>
                {sellerBranches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                    {b.code ? ` (${b.code})` : ""}
                    {b.isDefault ? " — Default" : ""}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block font-semibold text-gray-700 mb-1">
                Ship-to / Customer Branch
              </label>
              <select
                value={customerBranchId}
                onChange={(e) => setCustomerBranchId(e.target.value)}
                disabled={!customerId || customerBranches.length === 0}
                className="w-full bg-white border border-[#eceef0] focus:border-[#93000b] py-2 px-3 rounded-lg outline-none font-medium disabled:opacity-60 disabled:cursor-not-allowed"
              >
                <option value="">
                  {customerId
                    ? "Use customer default / billing address"
                    : "No customer selected"}
                </option>
                {customerBranches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                    {b.code ? ` (${b.code})` : ""}
                    {b.isDefault ? " — Default" : ""}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block font-semibold text-gray-700 mb-1">
                Notes
              </label>
              <textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={2}
                maxLength={1000}
                className="w-full py-2 px-3 bg-white border border-[#eceef0] focus:border-[#93000b] rounded-lg outline-none"
              />
            </div>
            <div>
              <label className="block font-semibold text-gray-700 mb-1">
                Terms
              </label>
              <textarea
                value={terms}
                onChange={(e) => setTerms(e.target.value)}
                rows={2}
                maxLength={1000}
                className="w-full py-2 px-3 bg-white border border-[#eceef0] focus:border-[#93000b] rounded-lg outline-none"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 bg-[#f7f9fb] p-4 rounded-xl border border-[#eceef0]">
            <div>
              <label className="block font-semibold text-gray-700 mb-1">
                Vehicle Number
              </label>
              <input
                type="text"
                value={vehicleNumber}
                onChange={(e) => setVehicleNumber(e.target.value.toUpperCase())}
                className="w-full py-2 px-3 bg-white border border-[#eceef0] focus:border-[#93000b] rounded-lg outline-none font-mono"
              />
            </div>
            <div>
              <label className="block font-semibold text-gray-700 mb-1">
                Driver Name
              </label>
              <input
                type="text"
                value={driverName}
                onChange={(e) => setDriverName(e.target.value)}
                className="w-full py-2 px-3 bg-white border border-[#eceef0] focus:border-[#93000b] rounded-lg outline-none"
              />
            </div>
            <div>
              <label className="block font-semibold text-gray-700 mb-1">
                Dispatch Status
              </label>
              <select
                value={vehicleStatus}
                onChange={(e) => setVehicleStatus(e.target.value)}
                className="w-full py-2 px-3 bg-white border border-[#eceef0] focus:border-[#93000b] rounded-lg outline-none font-medium"
              >
                <option value="Loaded">Loaded</option>
                <option value="In Transit">In Transit</option>
                <option value="Delivered">Delivered</option>
              </select>
            </div>
            <div>
              <label className="block font-semibold text-gray-700 mb-1">
                E-Way Bill Number
              </label>
              <input
                type="text"
                value={ewayBillNumber}
                onChange={(e) => setEwayBillNumber(e.target.value)}
                className="w-full py-2 px-3 bg-white border border-[#eceef0] focus:border-[#93000b] rounded-lg outline-none font-mono"
              />
            </div>
            <div>
              <label className="block font-semibold text-gray-700 mb-1">
                E-Way Bill Date
              </label>
              <input
                type="date"
                value={ewayBillDate}
                onChange={(e) => setEwayBillDate(e.target.value)}
                className="w-full py-2 px-3 bg-white border border-[#eceef0] focus:border-[#93000b] rounded-lg outline-none"
              />
            </div>
          </div>

          <fieldset className="min-w-0 p-0 m-0 border-0 space-y-3">
            <div className="flex items-center justify-between">
              <h4 className="font-bold text-[#191c1e] uppercase tracking-wider text-xs">
                Line Items
              </h4>
              <button
                type="button"
                onClick={addLine}
                className="inline-flex items-center gap-1.5 border border-[#eceef0] bg-white hover:bg-gray-50 text-gray-700 rounded-lg px-3 py-1.5 font-semibold"
              >
                <Plus className="w-3.5 h-3.5" /> Add line
              </button>
            </div>
            <div className="bg-[#f7f9fb] border border-[#eceef0] rounded-xl overflow-x-auto">
              <table className="w-full text-left text-xs min-w-[880px]">
                <thead className="bg-white border-b border-[#eceef0] text-gray-600 font-semibold text-[11px] uppercase">
                  <tr>
                    <th className="py-2.5 px-3">Product</th>
                    <th className="py-2.5 px-3">Description</th>
                    <th className="py-2.5 px-3">HSN</th>
                    <th className="py-2.5 px-3 text-right">Qty</th>
                    <th className="py-2.5 px-3">Unit</th>
                    <th className="py-2.5 px-3 text-right">Rate (₹)</th>
                    <th className="py-2.5 px-3 text-right">GST %</th>
                    <th className="py-2.5 px-3 text-right">Total (₹)</th>
                    <th className="py-2.5 px-2"></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#eceef0]">
                  {lines.map((it, idx) => {
                    const line = calculateLineTotals(
                      {
                        quantity: it.quantity,
                        unitPrice: it.unitPrice,
                        gstRate: it.gstRate,
                      },
                      pricingMode,
                      taxType,
                    );
                    return (
                      <tr key={it.id} className="bg-white align-top">
                        <td className="py-2 px-3 min-w-56">
                          <SearchablePicker
                            items={products}
                            value={it.productId || ""}
                            onSelect={(id) => replaceProduct(idx, id)}
                            getLabel={(p) => p.name}
                            getSub={(p) =>
                              `₹${p.unitPrice}/${p.unit} · GST ${p.gstRate}%`
                            }
                            searchText={(p) =>
                              `${p.name} ${p.sku} ${p.hsnSac} ${p.category}`
                            }
                            placeholder="Select product…"
                            emptyText="No products found."
                          />
                        </td>
                        <td className="py-2 px-3 min-w-44">
                          <input
                            type="text"
                            value={it.description}
                            readOnly={!!it.productId}
                            onChange={(e) =>
                              updateLine(idx, {
                                description: e.target.value,
                              })
                            }
                            className="w-full py-1.5 px-2 bg-[#f7f9fb] border border-[#eceef0] rounded text-xs outline-none read-only:text-gray-500"
                          />
                        </td>
                        <td className="py-2 px-3">
                          <input
                            type="text"
                            value={it.hsnSac}
                            readOnly={!!it.productId}
                            onChange={(e) =>
                              updateLine(idx, {
                                hsnSac: e.target.value.toUpperCase(),
                              })
                            }
                            className="w-24 py-1.5 px-2 bg-[#f7f9fb] border border-[#eceef0] rounded text-xs font-mono outline-none read-only:text-gray-500"
                          />
                        </td>
                        <td className="py-2 px-3 text-right">
                          <input
                            type="number"
                            min="0"
                            value={it.quantity}
                            onChange={(e) =>
                              updateLine(idx, {
                                quantity: parseFloat(e.target.value) || 0,
                              })
                            }
                            aria-label={`Quantity for line ${idx + 1}`}
                            className="w-20 py-1.5 px-2 bg-[#f7f9fb] border border-[#eceef0] rounded text-xs text-right font-mono font-bold outline-none"
                          />
                        </td>
                        <td className="py-2 px-3">
                          <input
                            type="text"
                            value={it.unit}
                            readOnly={!!it.productId}
                            onChange={(e) =>
                              updateLine(idx, { unit: e.target.value })
                            }
                            className="w-16 py-1.5 px-2 bg-[#f7f9fb] border border-[#eceef0] rounded text-xs outline-none read-only:text-gray-500"
                          />
                        </td>
                        <td className="py-2 px-3 text-right">
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            value={it.unitPrice}
                            onChange={(e) =>
                              updateLine(idx, {
                                unitPrice: parseFloat(e.target.value) || 0,
                              })
                            }
                            aria-label={`Rate for line ${idx + 1}`}
                            className="w-24 py-1.5 px-2 bg-[#f7f9fb] border border-[#eceef0] rounded text-xs text-right font-mono font-bold outline-none"
                          />
                        </td>
                        <td className="py-2 px-3 text-right">
                          <select
                            value={it.gstRate}
                            disabled={!!it.productId}
                            onChange={(e) =>
                              updateLine(idx, {
                                gstRate: parseFloat(e.target.value) || 0,
                              })
                            }
                            aria-label={`GST rate for line ${idx + 1}`}
                            className="w-20 py-1.5 px-2 bg-[#f7f9fb] border border-[#eceef0] rounded text-xs text-right font-mono outline-none disabled:text-gray-500"
                          >
                            {GST_RATES.map((rate) => (
                              <option key={rate} value={rate}>
                                {rate}%
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className="py-2 px-3 text-right font-mono font-semibold text-gray-700 whitespace-nowrap">
                          ₹{line.totalAmount.toLocaleString("en-IN")}
                        </td>
                        <td className="py-2 px-2 text-center">
                          <button
                            type="button"
                            onClick={() => removeLine(idx)}
                            title="Remove line"
                            className="p-1.5 text-gray-400 hover:text-[#93000b] hover:bg-rose-50 rounded-lg"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="text-[11px] text-gray-500">
              Product lines pull their name, HSN, unit and GST from your product
              master. Custom lines can be typed in full. Adding or removing lines
              is allowed; the server validates and recomputes everything.
            </p>
          </fieldset>

          <div className="bg-[#f7f9fb] p-4 rounded-xl border border-[#eceef0] space-y-2 sm:ml-auto sm:max-w-xs">
            <div className="flex justify-between">
              <span className="text-gray-500">GST Exclusive Amount</span>
              <span className="font-mono font-semibold">
                ₹{totals.subtotal.toLocaleString("en-IN")}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-500">
                {taxType === "interstate" ? "IGST" : "CGST + SGST"}
              </span>
              <span className="font-mono font-semibold">
                ₹{totals.totalTax.toLocaleString("en-IN")}
              </span>
            </div>
            <div className="flex justify-between pt-2 border-t border-gray-200">
              <span className="font-bold text-[#93000b]">Total Including GST</span>
              <span className="font-mono font-bold text-[#93000b] text-base">
                ₹{totals.grandTotal.toLocaleString("en-IN")}
              </span>
            </div>
          </div>

          <div className="pt-3 border-t border-gray-100 flex items-center justify-end gap-3">
            <button
              type="button"
              onClick={close}
              className="bg-gray-100 hover:bg-gray-200 text-gray-700 py-2.5 px-5 rounded-xl font-semibold transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              aria-busy={isSubmitting}
              className="bg-[#93000b] hover:bg-[#770008] text-white py-2.5 px-6 rounded-xl font-bold shadow-xs transition-colors flex items-center gap-2 disabled:opacity-40"
            >
              <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                {isSubmitting ? (
                  <Icon name="progress_activity" className="h-4 w-4 animate-spin text-[16px] leading-none" aria-hidden="true" />
                ) : (
                  <Check className="w-4 h-4" aria-hidden="true" />
                )}
              </span>
              <span>{isSubmitting ? "Saving…" : "Save Changes"}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
