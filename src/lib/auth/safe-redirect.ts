// Same-origin redirect targets.
//
// An emailed invitation link sends the recipient through `/login?next=...` or
// `/signup?next=...`. That parameter is attacker-controlled, so it is NEVER used
// verbatim: only a single-slash relative path is accepted. This rejects absolute
// URLs (`https://evil.example`), protocol-relative URLs (`//evil.example`),
// backslash variants (`/\evil.example`) and anything that is not a path, which
// are the shapes that turn a post-login redirect into an open redirect.

/** Returns the value when it is a safe same-origin path, otherwise null. */
export function safeInternalRedirect(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith("/")) return null;
  // "//host" and "/\host" are protocol-relative once a browser normalizes them.
  if (trimmed.startsWith("//") || trimmed.startsWith("/\\")) return null;
  if (/[\r\n\t]/.test(trimmed)) return null;
  return trimmed;
}

/** The post-authentication destination: the validated `next`, else the app root. */
export function postAuthRedirect(next: unknown): string {
  return safeInternalRedirect(next) ?? "/";
}
