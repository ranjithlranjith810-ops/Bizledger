// Canonical audit-JSON sanitizer, shared by BOTH audit trails.
//
// It was extracted verbatim from src/lib/admin/admin-audit-service.ts (which
// re-exports `sanitizeSnapshot`, so its public surface is unchanged) because a
// second audit trail now exists - the tenant/team security trail in
// src/lib/team/team-audit-service.ts. Two copies of a credential-stripping rule
// will drift, and the one that drifts is the one that starts writing passwords
// and bearer tokens into a database column. There is now exactly one definition.
//
// WHY THIS EXISTS: audit snapshots and metadata are attacker-influenced. A caller
// controls the `permissions` override on an invite, the `designation`/`name`
// fields, and any future metadata. If a caller could pass `{"token": "..."}`, the
// audit row would become a durable secret store - and audit rows are read back to
// administrators. Credential-like KEYS are therefore dropped before the value ever
// reaches Prisma, and again on the read path as defense in depth (an operator
// reviewing a trail must never be shown a credential).

/**
 * Credential-ish key names. Matched case-insensitively against every object key
 * at every depth, including array elements.
 *
 * `token` deliberately also covers `tokenHash`, `invitationToken`, `accessToken`,
 * `refreshToken` and `idToken` (all present in this schema's Account/Verification
 * models) because the invitation bearer secret and its SHA-256 digest are equally
 * unrecoverable if leaked.
 *
 * `digest`/`hash` cover the invitation token hash. `authorization`/`cookie` cover
 * Better Auth session material. `salt`/`signature` cover signing secrets.
 */
export const SENSITIVE_KEY_PATTERN =
  /password|passphrase|secret|token|authorization|cookie|apikey|api.?key|private.?key|credential|digest|hash|salt|signature|otp|pin\b/i;

export const MAX_SANITIZE_DEPTH = 20;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

/**
 * Recursively strips credential-like keys from a snapshot/metadata object.
 * Unknown values (functions/symbols) are dropped; cycles and pathological nesting
 * are bounded by MAX_SANITIZE_DEPTH. Returns null for null/undefined so callers can
 * omit the column entirely (SQL NULL) rather than store JSON null.
 *
 * NOTE: this bounds STRUCTURE, not SIZE. Callers must additionally bound the byte
 * size of what they pass (see TEAM_AUDIT_MAX_METADATA_BYTES); a shallow but
 * arbitrarily wide object would otherwise still produce an oversized row.
 */
export function sanitizeSnapshot<T>(value: T, depth = 0): unknown {
  if (value === null || value === undefined) return null;
  if (depth >= MAX_SANITIZE_DEPTH) return null;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeSnapshot(item, depth + 1));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      if (isSensitiveKey(key)) continue;
      out[key] = sanitizeSnapshot(child, depth + 1);
    }
    return out;
  }
  const t = typeof value;
  if (t === "string" || t === "number" || t === "boolean") return value;
  return null;
}