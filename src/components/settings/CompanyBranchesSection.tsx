"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useApp } from "@/context/AppContext";
import { BusinessBranch, BusinessBranchInput } from "@/types";
import { INDIAN_STATES } from "@/lib/india";
import { businessBranchesApi } from "@/lib/api/business-branches";
import { ApiError } from "@/lib/api-client";
import { Icon } from "../ui/Icon";
import {
  Building2,
  Check,
  MapPin,
  Pencil,
  Plus,
  Star,
  X,
} from "lucide-react";

interface BranchFormState {
  name: string;
  code: string;
  gstin: string;
  phone: string;
  email: string;
  addressLine1: string;
  addressLine2: string;
  city: string;
  state: string;
  pincode: string;
  isDefault: boolean;
}

const EMPTY_FORM: BranchFormState = {
  name: "",
  code: "",
  gstin: "",
  phone: "",
  email: "",
  addressLine1: "",
  addressLine2: "",
  city: "",
  state: "",
  pincode: "",
  isDefault: false,
};

function branchToForm(branch: BusinessBranch): BranchFormState {
  return {
    name: branch.name ?? "",
    code: branch.code ?? "",
    gstin: branch.gstin ?? "",
    phone: branch.phone ?? "",
    email: branch.email ?? "",
    addressLine1: branch.addressLine1 ?? "",
    addressLine2: branch.addressLine2 ?? "",
    city: branch.city ?? "",
    state: branch.state ?? "",
    pincode: branch.pincode ?? "",
    isDefault: branch.isDefault,
  };
}

function branchAddress(branch: BusinessBranch): string {
  return [
    branch.addressLine1,
    branch.addressLine2,
    branch.city,
    branch.state,
    branch.pincode,
  ]
    .filter((part) => part && part.trim())
    .join(", ");
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "Something went wrong. Please try again.";
}

/**
 * Seller ("company") branch management, backed by /api/business/branches.
 *
 * Branches are the registered places of business an invoice can be issued
 * from. They are never hard-deleted (invoices keep a RESTRICT reference), so
 * this section deactivates instead of deleting, and the default branch cannot
 * be deactivated until another branch is promoted.
 */
export const CompanyBranchesSection: React.FC = () => {
  const { activeBusinessId } = useApp();

  const [branches, setBranches] = useState<BusinessBranch[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<BranchFormState>(EMPTY_FORM);

  const editingBranch = useMemo(
    () => branches.find((b) => b.id === editingId) ?? null,
    [branches, editingId]
  );

  const load = useCallback(async () => {
    if (!activeBusinessId) {
      setLoadError("No active business selected.");
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const { branches: rows } = await businessBranchesApi.list(activeBusinessId);
      setBranches(rows);
    } catch (error) {
      setLoadError(errorMessage(error));
    } finally {
      setLoading(false);
    }
  }, [activeBusinessId]);

  useEffect(() => {
    // Defer one tick so the effect body never calls setState synchronously
    // (React 19 lint rule); `load` owns the spinner state.
    const timer = setTimeout(() => {
      void load();
    }, 0);
    return () => clearTimeout(timer);
  }, [load]);

  const openAddForm = () => {
    setEditingId(null);
    setActionError(null);
    setForm({ ...EMPTY_FORM, isDefault: branches.length === 0 });
    setFormOpen(true);
  };

  const openEditForm = (branch: BusinessBranch) => {
    setEditingId(branch.id);
    setActionError(null);
    setForm(branchToForm(branch));
    setFormOpen(true);
  };

  const closeForm = () => {
    setFormOpen(false);
    setEditingId(null);
    setForm(EMPTY_FORM);
    setActionError(null);
  };

  const setField = <K extends keyof BranchFormState>(
    key: K,
    value: BranchFormState[K]
  ) => setForm((prev) => ({ ...prev, [key]: value }));

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!activeBusinessId || !form.name.trim() || saving) return;

    const stateCode = INDIAN_STATES.find((s) => s.name === form.state)?.code;
    const payload: BusinessBranchInput = {
      name: form.name.trim(),
      code: form.code.trim() || undefined,
      gstin: form.gstin.trim() || undefined,
      phone: form.phone.trim() || undefined,
      email: form.email.trim() || undefined,
      addressLine1: form.addressLine1.trim() || undefined,
      addressLine2: form.addressLine2.trim() || undefined,
      city: form.city.trim() || undefined,
      state: form.state.trim() || undefined,
      stateCode,
      pincode: form.pincode.trim() || undefined,
      country: "India",
    };

    // Never try to un-default the current default branch: the server rejects it,
    // and the list already offers "Make default" on other branches.
    if (!(editingBranch?.isDefault && !form.isDefault)) {
      payload.isDefault = form.isDefault;
    }

    setSaving(true);
    setActionError(null);
    try {
      if (editingId) {
        await businessBranchesApi.update(activeBusinessId, editingId, payload);
      } else {
        await businessBranchesApi.create(activeBusinessId, payload);
      }
      closeForm();
      await load();
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const makeDefault = async (branch: BusinessBranch) => {
    if (!activeBusinessId || branch.isDefault || busyId) return;
    setBusyId(branch.id);
    setActionError(null);
    try {
      await businessBranchesApi.update(activeBusinessId, branch.id, {
        isDefault: true,
      });
      await load();
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setBusyId(null);
    }
  };

  const deactivate = async (branch: BusinessBranch) => {
    if (!activeBusinessId || branch.isDefault || busyId) return;
    setBusyId(branch.id);
    setActionError(null);
    try {
      await businessBranchesApi.deactivate(activeBusinessId, branch.id);
      if (editingId === branch.id) closeForm();
      await load();
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setBusyId(null);
    }
  };

  const stateOptions = useMemo(() => {
    const names = INDIAN_STATES.map((s) => s.name);
    return form.state && !names.includes(form.state)
      ? [form.state, ...names]
      : names;
  }, [form.state]);

  return (
    <div className="bg-white p-5 rounded-xl border border-[#eceef0] shadow-xs space-y-4 text-xs">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
        <div className="flex items-center gap-2 font-bold text-[#191c1e] uppercase tracking-wider">
          <Building2 className="w-4 h-4 text-[#93000b]" />
          <span>Company Branches (Places of Business)</span>
        </div>
        {!loading && !loadError && (
          <button
            type="button"
            onClick={openAddForm}
            disabled={formOpen || saving}
            className="inline-flex items-center gap-1.5 border border-[#eceef0] bg-white hover:bg-gray-50 text-gray-700 rounded-lg px-3 py-1.5 font-semibold transition-colors disabled:opacity-50"
          >
            <Plus className="w-3.5 h-3.5" /> Add Branch
          </button>
        )}
      </div>

      <p className="text-gray-500">
        Branches are the registered locations your business issues invoices
        from. An invoice can select one, and its details are snapshotted on the
        document. Manage them here; the default branch is used when an invoice
        does not choose one.
      </p>

      {actionError && (
        <div className="flex items-start gap-2 px-3 py-2.5 rounded-lg border border-rose-100 bg-[#fef2f2] text-[#93000b]">
          <Icon name="error" className="text-[18px] shrink-0" />
          <p className="font-medium">{actionError}</p>
        </div>
      )}

      {loading ? (
        <div className="py-8 flex flex-col items-center gap-3">
          <Icon
            name="progress_activity"
            className="animate-spin text-[26px] text-[#93000b]"
          />
          <p className="text-xs font-semibold text-[#515f74]">
            Loading branches…
          </p>
        </div>
      ) : loadError ? (
        <div className="py-8 flex flex-col items-center gap-3 text-center">
          <Icon name="cloud_off" className="text-[28px] text-[#93000b]" />
          <p className="text-sm font-semibold text-[#191c1e]">
            Couldn&apos;t load branches
          </p>
          <p className="text-xs text-[#515f74] max-w-sm">{loadError}</p>
          <button
            type="button"
            onClick={() => void load()}
            className="inline-flex items-center gap-1.5 border border-[#eceef0] bg-white hover:bg-gray-50 text-gray-700 rounded-lg px-3 py-1.5 font-semibold"
          >
            <Icon name="refresh" className="text-[16px]" /> Retry
          </button>
        </div>
      ) : (
        <>
          {branches.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[#d7dbe0] bg-[#f7f9fb] px-5 py-6 text-center">
              <MapPin className="w-7 h-7 mx-auto text-gray-300" />
              <p className="mt-2 text-sm font-semibold text-[#191c1e]">
                No company branches yet
              </p>
              <p className="mt-1 text-xs text-gray-500 max-w-md mx-auto">
                The primary business address is used by default. Add branches to
                issue invoices from additional registered locations.
              </p>
            </div>
          ) : (
            <ul className="space-y-3">
              {branches.map((branch) => (
                <li
                  key={branch.id}
                  className={`rounded-xl border p-4 transition-colors ${
                    branch.isDefault
                      ? "border-[#93000b]/30 bg-[#fff7f7]"
                      : "border-[#eceef0] bg-white"
                  } ${branch.isActive ? "" : "opacity-60"}`}
                >
                  <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-bold text-gray-900">
                          {branch.name}
                        </span>
                        {branch.isDefault && (
                          <span className="inline-flex items-center gap-1 bg-[#93000b] text-white text-[10px] font-bold px-2 py-0.5 rounded-full">
                            <Star className="w-3 h-3" /> Default
                          </span>
                        )}
                        {!branch.isActive && (
                          <span className="bg-gray-200 text-gray-600 text-[10px] font-bold px-2 py-0.5 rounded-full">
                            Inactive
                          </span>
                        )}
                        {branch.code && (
                          <span className="font-mono text-[10px] text-gray-500 bg-gray-100 px-2 py-0.5 rounded">
                            {branch.code}
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-gray-600 mt-1">
                        {branchAddress(branch) || "No address provided"}
                      </p>
                      <div className="text-[11px] text-gray-500 mt-1 flex flex-wrap gap-x-3 gap-y-0.5">
                        {branch.gstin && (
                          <span className="font-mono">GSTIN {branch.gstin}</span>
                        )}
                        {branch.phone && <span>{branch.phone}</span>}
                        {branch.email && <span>{branch.email}</span>}
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      {!branch.isDefault && branch.isActive && (
                        <button
                          type="button"
                          onClick={() => makeDefault(branch)}
                          disabled={busyId === branch.id || saving}
                          className="p-1.5 text-gray-400 hover:text-amber-700 hover:bg-amber-50 rounded-lg transition-colors disabled:opacity-40"
                          title="Make default issuing branch"
                        >
                          <Star className="w-4 h-4" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => openEditForm(branch)}
                        disabled={saving}
                        className="p-1.5 text-gray-400 hover:text-[#166534] hover:bg-[#f0fdf4] rounded-lg transition-colors disabled:opacity-40"
                        title="Edit branch"
                      >
                        <Pencil className="w-4 h-4" />
                      </button>
                      {branch.isActive && (
                        <button
                          type="button"
                          onClick={() => deactivate(branch)}
                          disabled={
                            branch.isDefault || busyId === branch.id || saving
                          }
                          className="p-1.5 text-gray-400 hover:text-[#93000b] hover:bg-[#fef2f2] rounded-lg transition-colors disabled:opacity-40"
                          title={
                            branch.isDefault
                              ? "Promote another branch to default first"
                              : "Deactivate branch"
                          }
                        >
                          <Icon name="cancel" className="text-[18px]" />
                        </button>
                      )}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}

          {formOpen && (
            <form
              onSubmit={handleSubmit}
              className="rounded-xl border border-[#eceef0] bg-[#f7f9fb] p-4 space-y-4"
            >
              <div className="flex items-center justify-between">
                <h4 className="font-bold text-[#191c1e]">
                  {editingId ? "Edit Branch" : "New Branch"}
                </h4>
                <button
                  type="button"
                  onClick={closeForm}
                  className="p-1 text-gray-400 hover:text-gray-700 rounded"
                  aria-label="Cancel branch form"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="sm:col-span-2">
                  <label className="block font-semibold text-gray-700 mb-1">
                    Branch / Location Name{" "}
                    <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="text"
                    required
                    value={form.name}
                    onChange={(e) => setField("name", e.target.value)}
                    placeholder="e.g. Peenya Works"
                    className="w-full py-2 px-3 bg-white border border-[#eceef0] focus:border-[#93000b] rounded-lg outline-none font-semibold text-gray-900"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-gray-700 mb-1">
                    Branch Code
                  </label>
                  <input
                    type="text"
                    value={form.code}
                    onChange={(e) => setField("code", e.target.value)}
                    placeholder="PEENYA-01"
                    className="w-full py-2 px-3 bg-white border border-[#eceef0] focus:border-[#93000b] rounded-lg outline-none font-mono"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-gray-700 mb-1">
                    GSTIN
                  </label>
                  <input
                    type="text"
                    value={form.gstin}
                    onChange={(e) =>
                      setField("gstin", e.target.value.toUpperCase())
                    }
                    placeholder="33AAAAA0000A1Z5"
                    className="w-full py-2 px-3 bg-white border border-[#eceef0] focus:border-[#93000b] rounded-lg outline-none font-mono uppercase"
                  />
                </div>

                <div className="sm:col-span-2">
                  <label className="block font-semibold text-gray-700 mb-1">
                    Address Line 1
                  </label>
                  <input
                    type="text"
                    value={form.addressLine1}
                    onChange={(e) => setField("addressLine1", e.target.value)}
                    placeholder="Plot 12, Industrial Area"
                    className="w-full py-2 px-3 bg-white border border-[#eceef0] focus:border-[#93000b] rounded-lg outline-none"
                  />
                </div>

                <div className="sm:col-span-2">
                  <label className="block font-semibold text-gray-700 mb-1">
                    Address Line 2
                  </label>
                  <input
                    type="text"
                    value={form.addressLine2}
                    onChange={(e) => setField("addressLine2", e.target.value)}
                    placeholder="Landmark, Building (optional)"
                    className="w-full py-2 px-3 bg-white border border-[#eceef0] focus:border-[#93000b] rounded-lg outline-none"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-gray-700 mb-1">
                    City
                  </label>
                  <input
                    type="text"
                    value={form.city}
                    onChange={(e) => setField("city", e.target.value)}
                    placeholder="Chennai"
                    className="w-full py-2 px-3 bg-white border border-[#eceef0] focus:border-[#93000b] rounded-lg outline-none"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-gray-700 mb-1">
                    Pincode
                  </label>
                  <input
                    type="text"
                    value={form.pincode}
                    onChange={(e) => setField("pincode", e.target.value)}
                    placeholder="600001"
                    className="w-full py-2 px-3 bg-white border border-[#eceef0] focus:border-[#93000b] rounded-lg outline-none font-mono"
                  />
                </div>

                <div className="sm:col-span-2">
                  <label className="block font-semibold text-gray-700 mb-1">
                    State
                  </label>
                  <select
                    value={form.state}
                    onChange={(e) => setField("state", e.target.value)}
                    className="w-full bg-white border border-[#eceef0] focus:border-[#93000b] py-2 px-3 rounded-lg outline-none font-medium"
                  >
                    <option value="">Select state...</option>
                    {stateOptions.map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-gray-700 mb-1">
                    Phone
                  </label>
                  <input
                    type="tel"
                    value={form.phone}
                    onChange={(e) => setField("phone", e.target.value)}
                    placeholder="+91 98765 43210"
                    className="w-full py-2 px-3 bg-white border border-[#eceef0] focus:border-[#93000b] rounded-lg outline-none"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-gray-700 mb-1">
                    Email
                  </label>
                  <input
                    type="email"
                    value={form.email}
                    onChange={(e) => setField("email", e.target.value)}
                    placeholder="accounts@company.com"
                    className="w-full py-2 px-3 bg-white border border-[#eceef0] focus:border-[#93000b] rounded-lg outline-none"
                  />
                </div>

                <label className="sm:col-span-2 flex items-start gap-2 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={form.isDefault}
                    onChange={(e) => setField("isDefault", e.target.checked)}
                    disabled={!!editingBranch?.isDefault}
                    className="mt-0.5 accent-[#93000b]"
                  />
                  <span className="text-[11px] text-gray-600">
                    Use as the default issuing branch for new invoices.
                    {editingBranch?.isDefault && (
                      <span className="block text-gray-400">
                        This is the current default — promote another branch to
                        change it.
                      </span>
                    )}
                  </span>
                </label>
              </div>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={closeForm}
                  disabled={saving}
                  className="bg-gray-100 hover:bg-gray-200 text-gray-700 py-2 px-4 rounded-lg font-semibold transition-colors disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving || !form.name.trim()}
                  className="bg-[#93000b] hover:bg-[#770008] text-white py-2 px-5 rounded-lg font-bold shadow-xs transition-colors flex items-center gap-2 disabled:opacity-50"
                >
                  {saving ? (
                    <Icon
                      name="progress_activity"
                      className="animate-spin text-[16px]"
                    />
                  ) : (
                    <Check className="w-4 h-4" />
                  )}
                  <span>{editingId ? "Save Changes" : "Add Branch"}</span>
                </button>
              </div>
            </form>
          )}
        </>
      )}
    </div>
  );
};
