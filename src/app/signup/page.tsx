"use client";

import Link from "next/link";
import { Suspense, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useAuth } from "@/context/AuthContext";
import { isValidEmail, EMAIL_INVALID_MESSAGE } from "@/lib/auth/email-validation";
import { postAuthRedirect } from "@/lib/auth/safe-redirect";
import { googleButtonVisible } from "@/lib/auth/oauth-config";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { BizLedgerLogo } from "@/components/shared/BizLedgerLogo";
import { LegalFooter } from "@/components/legal/LegalFooter";
import { GoogleSignInButton } from "@/components/auth/GoogleSignInButton";

const googleEnabled = googleButtonVisible(process.env.NEXT_PUBLIC_GOOGLE_OAUTH_ENABLED);

export default function SignupPage() {
  return (
    <Suspense fallback={null}>
      <SignupForm />
    </Suspense>
  );
}

function SignupForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { createAccount, isAuthenticated } = useAuth();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [businessName, setBusinessName] = useState("");
  const [error, setError] = useState("");
  const [consent, setConsent] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  // An emailed team invitation sends a brand-new recipient here with
  // `?next=<invitation page>`; validated as a same-origin relative path so it
  // cannot become an open redirect (src/lib/auth/safe-redirect.ts).
  const next = postAuthRedirect(searchParams?.get("next"));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (!name.trim() || !email.trim()) {
      setError("Please enter your name and email address.");
      return;
    }
    if (!isValidEmail(email)) {
      setError(EMAIL_INVALID_MESSAGE);
      return;
    }
    if (password.length < 8) {
      setError("Password must be at least 8 characters long.");
      return;
    }
    if (password !== confirmPassword) {
      setError("Passwords do not match.");
      return;
    }
    if (!consent) {
      setError("Please accept the Terms of Service and Privacy Policy to continue.");
      return;
    }
    setSubmitting(true);
    const result = await createAccount({ name, email, password, businessName });
    if (!result.ok) {
      setSubmitting(false);
      setError(result.error);
      return;
    }
    // Route through the home page, which sends a fresh account into the
    // onboarding wizard only once Providers confirms the server has no business
    // for it yet — never on a stale client snapshot. An invitation `next` target
    // is honoured instead so the recipient lands back on the accept page.
    router.replace(next);
  };

  return (
    <div className="min-h-screen flex flex-col bg-background">
      <div className="flex-1 flex items-center justify-center px-4 py-12">
      <div className="w-full max-w-md">
        <div className="mb-8 flex flex-col items-center text-center">
          <Link href="/" className="flex items-center gap-2">
            <BizLedgerLogo size="default" />
            <span className="text-xl font-bold tracking-tight">BizLedger</span>
          </Link>
          <h1 className="mt-6 text-2xl font-bold">Create your account</h1>
          <p className="mt-2 text-sm text-outline">
            Start with a fresh, zero-value business ledger.
          </p>
        </div>

        <div className="rounded-xl border border-outline-variant/50 bg-surface-container-lowest p-6 shadow-sm">
          <GoogleSignInButton errorCallbackURL="/signup" />
          {googleEnabled && (
            <div className="mt-5 flex items-center gap-3 text-[11px] font-semibold uppercase tracking-wider text-outline">
              <span className="h-px flex-1 bg-outline-variant/50" />
              or
              <span className="h-px flex-1 bg-outline-variant/50" />
            </div>
          )}
          <form onSubmit={handleSubmit}>
          <div className="space-y-4">
            <Input
              label="Your name"
              placeholder="e.g. Ramesh Kumar"
              icon="person"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <Input
              label="Email address"
              type="email"
              autoComplete="email"
              placeholder="you@example.com"
              icon="mail"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
            <Input
              label="Password"
              type="password"
              autoComplete="new-password"
              placeholder="Minimum 8 characters"
              icon="lock"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            <Input
              label="Confirm password"
              type="password"
              autoComplete="new-password"
              placeholder="Re-enter your password"
              icon="lock"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
            />
            <Input
              label="Business name (optional)"
              placeholder="e.g. Ramesh Furniture Works"
              icon="storefront"
              value={businessName}
              onChange={(e) => setBusinessName(e.target.value)}
            />
          </div>

          {error && (
            <p className="mt-3 rounded-md bg-error/10 px-3 py-2 text-xs font-medium text-error">
              {error}
            </p>
          )}

          <label className="mt-4 flex items-start gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={consent}
              onChange={(e) => setConsent(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-gray-300 text-[#93000b] accent-[#93000b]"
            />
            <span className="text-xs leading-relaxed text-outline">
              I agree to the{" "}
              <Link href="/terms" className="font-semibold text-primary hover:underline">Terms of Service</Link>{" "}
              and{" "}
              <Link href="/privacy" className="font-semibold text-primary hover:underline">Privacy Policy</Link>{" "}
              as published.
            </span>
          </label>

          <Button
            type="submit"
            variant="primary"
            size="lg"
            className="mt-5 w-full"
            loading={submitting}
            icon={isAuthenticated ? undefined : "arrow_forward"}
            iconPosition="right"
          >
            {isAuthenticated ? "Continue" : "Create account & open app"}
          </Button>

          <p className="mt-4 text-center text-xs text-outline">
            Already have an account?{" "}
              <Link
                href={next === "/" ? "/login" : `/login?next=${encodeURIComponent(next)}`}
                className="font-semibold text-primary hover:underline"
              >
              Log in
            </Link>
          </p>
        </form>
      </div>
      </div>
      </div>
      <LegalFooter />
    </div>
  );
}
