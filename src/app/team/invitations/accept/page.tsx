"use client";

import Link from "next/link";
import { Suspense, useCallback, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useAuth } from "@/context/AuthContext";
import { teamApi, type TeamInvitationPreview } from "@/lib/api/team";
import { ApiError } from "@/lib/api-client";
import { Button } from "@/components/ui/Button";
import { BizLedgerLogo } from "@/components/shared/BizLedgerLogo";
import { LegalFooter } from "@/components/legal/LegalFooter";

type Phase = "loading" | "signed-out" | "preview" | "accepting" | "accepted" | "failed";

// Server messages are already safe to show (they are the sanitized strings from
// api-error.ts), but the status is mapped to specific copy so an expired link
// reads as "ask for a new one" instead of a bare error.
function describeFailure(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 410) return error.message;
    if (error.status === 404) return "This invitation link is not valid.";
    if (error.status === 403) return error.message;
    if (error.status === 401) return "Your session has expired. Please sign in again.";
  }
  return "We could not process this invitation. Please try again.";
}

function InvitationAcceptView() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const { isAuthenticated, authPending, account } = useAuth();
  const token = searchParams?.get("token") ?? "";
  const hasToken = token.length > 0;

  const [resolved, setResolved] = useState<Phase>("loading");
  const [preview, setPreview] = useState<TeamInvitationPreview | null>(null);
  const [detail, setDetail] = useState("");

  // The accept page is reached from an email link, so the common first visit is
  // signed out. Preview is deliberately attempted only once a session exists --
  // the endpoint refuses to describe an invitation to anyone but the invitee.
  useEffect(() => {
    if (!hasToken || authPending || !isAuthenticated) return;
    let cancelled = false;
    (async () => {
      try {
        const { invitation } = await teamApi.previewInvitation(token);
        if (cancelled) return;
        setPreview(invitation);
        setResolved("preview");
      } catch (error) {
        if (cancelled) return;
        setResolved("failed");
        setDetail(describeFailure(error));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [authPending, hasToken, isAuthenticated, token]);

  // Everything the server has not answered for yet is derived during render
  // rather than pushed through state from an effect: a malformed link, a
  // session still resolving, and "signed out, please authenticate" are all
  // pure functions of the current inputs.
  const phase: Phase = !hasToken
    ? "failed"
    : resolved !== "loading"
      ? resolved
      : authPending || isAuthenticated
        ? "loading"
        : "signed-out";
  const message = hasToken ? detail : "This invitation link is missing its token.";

  const accept = useCallback(async () => {
    setResolved("accepting");
    setDetail("");
    try {
      await teamApi.acceptInvitation(token);
      setResolved("accepted");
    } catch (error) {
      setResolved("failed");
      setDetail(describeFailure(error));
    }
  }, [token]);

  // Return to this exact invitation after authenticating. `next` is validated as
  // a same-origin relative path on the login/signup pages.
  const next = `/team/invitations/accept?token=${encodeURIComponent(token)}`;
  const expiry = preview
    ? new Date(preview.expiresAt).toLocaleDateString(undefined, {
        year: "numeric",
        month: "long",
        day: "numeric",
      })
    : "";

  return (
    <div className="flex min-h-dvh flex-col bg-background px-4 py-8 sm:px-6 sm:py-10">
      <div className="mx-auto my-auto w-full max-w-md">
        <div className="mb-4 flex flex-col items-center text-center">
          <Link href="/" className="flex items-center gap-2">
            <BizLedgerLogo size="default" />
            <span className="text-xl font-bold tracking-tight">BizLedger</span>
          </Link>
          <h1 className="mt-4 text-2xl font-bold">Team invitation</h1>
        </div>

        <div className="rounded-xl border border-outline-variant/50 bg-surface-container-lowest p-6 shadow-sm">
          {(phase === "loading" || phase === "accepting") && (
            <p className="text-sm text-outline">
              {phase === "accepting" ? "Joining the team…" : "Checking your invitation…"}
            </p>
          )}

          {phase === "signed-out" && (
            <div>
              <p className="text-sm text-on-surface">
                Sign in as <span className="font-semibold">{account?.email ?? "the invited email address"}</span>{" "}
                to accept this invitation.
              </p>
              <p className="mt-2 text-xs text-outline">
                If you do not have a BizLedger account yet, create one with the invited email
                address, then open this link again.
              </p>
              <Button
                variant="primary"
                size="lg"
                className="mt-5 w-full"
                onClick={() => router.push(`/login?next=${encodeURIComponent(next)}`)}
              >
                Sign in
              </Button>
              <Button
                variant="outline"
                size="lg"
                className="mt-2 w-full"
                onClick={() => router.push(`/signup?next=${encodeURIComponent(next)}`)}
              >
                Create an account
              </Button>
            </div>
          )}

          {phase === "preview" && preview && (
            <div>
              <p className="text-sm text-on-surface">
                <span className="font-semibold">{preview.inviterName}</span> invited you to join{" "}
                <span className="font-semibold">{preview.businessName}</span> as{" "}
                <span className="font-semibold">{preview.role}</span>.
              </p>
              <dl className="mt-4 space-y-2 text-sm">
                <div className="flex justify-between">
                  <dt className="text-outline">Email</dt>
                  <dd className="font-medium">{preview.email}</dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-outline">Business</dt>
                  <dd className="font-medium">{preview.businessName}</dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-outline">Role</dt>
                  <dd className="font-medium">{preview.role}</dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-outline">Link expires</dt>
                  <dd className="font-medium">{expiry}</dd>
                </div>
              </dl>
              <Button
                variant="primary"
                size="lg"
                className="mt-5 w-full"
                onClick={accept}
              >
                Accept invitation
              </Button>
              <p className="mt-3 text-center text-xs text-outline">
                This link can only be used once.
              </p>
            </div>
          )}

          {phase === "accepted" && (
            <div>
              <p className="text-sm text-on-surface">
                You have joined the team. Your access is active now.
              </p>
              <Button
                variant="primary"
                size="lg"
                className="mt-5 w-full"
                onClick={() => router.push("/team")}
              >
                Go to team
              </Button>
            </div>
          )}

          {phase === "failed" && (
            <div>
              <p className="text-sm text-on-surface">{message}</p>
              <Button
                variant="outline"
                size="lg"
                className="mt-5 w-full"
                onClick={() => router.push("/team")}
              >
                Back to team
              </Button>
            </div>
          )}
        </div>

        <LegalFooter variant="compact" />
      </div>
    </div>
  );
}

export default function TeamInvitationAcceptPage() {
  return (
    <Suspense fallback={null}>
      <InvitationAcceptView />
    </Suspense>
  );
}
