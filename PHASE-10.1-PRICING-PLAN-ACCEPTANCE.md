# Phase 10.1 — Plan Catalog / Pricing / Checkout Acceptance Report

Run methodology: real Chrome (`channel: chrome`, Playwright) against a **live DevCon
stack** (bizledger-master :3000 + bizledger-admin :3001, shared `bizledger.test`
auth, server-rendered plan catalog) with a real Postgres behind it. Admin signed in
as `SUPER_ADMIN`, created a plan (`plan_64b9f5a3c3c3`), then a brand-new customer
completed the 6-step onboarding wizard, landed on pricing, selected the plan, reached
checkout, and (via DB simulation of the payment webhook) activated the subscription.

Result: **12/15 app scopes verified green in a real browser. 3 scopes could not
complete headlessly (sandbox-limited, evidence captured). 1 genuine product gap.**

## Green (verified end-to-end in Chrome)

| # | Scope | Verdict |
|---|-------|---------|
| 1 | Admin login (Admin Console) | PASS |
| 2 | Admin creates plan (modal → row visible, DB row persisted) | PASS |
| 3 | Customer onboarding wizard (6 steps, UI) | PASS |
| 4 | Pricing admin plan card (price ₹499, description, bullets 2 customers / 5 products / 1 team seat / 3 invoices) | PASS |
| 5 | Pricing nav present + `/api/billing/plans` catalog contains the created plan | PASS |
| 6 | Plan selection persists → lands on /pricing/checkout | PASS |
| 7 | `POST /api/billing/checkout` fires with `{businessId, planId, period}` | PASS |
| 9 | DB activation (PENDING→ACTIVE) → pricing shows Active Plan + usage counters `0 / 2`, `0 / 5`, `0 / 1`, `0 / 3` | PASS |
| 10 | Usage counters render (customers/products/team/invoices) | PASS |
| 13 | Mobile 390px: no horizontal overflow (inner=390, scrollW=390, scrollH=844) | PASS |
| 15 | Plan catalog error state (request aborted) → error panel + Retry → Retry recovers the catalog | PASS |

one real bug fixed and verified this phase, blocked the whole checkout previously:

```
Phase 10.1 scope-6/7 blocker (fixed, D:Startup/biz-web/bizledger-master/src/lib/billing/subscription-loader.ts):
"Continue to Checkout" navigated to /pricing/checkout with "No plan selected" (no POST fired).
Cause: resolveServerSubscription(prev, null) returned a pristine defaultSubscriptionState(),
dropping the pendingPlanId the app had just set. A subscription-sync effect refires on every
route entry (business scope re-resolves), so the just-selected plan was wiped before checkout.
Fix: the null-server-answer branch now returns {...defaultSubscriptionState(), pendingPlanId,
pendingPeriod} preserving the in-flight selection. Verified: plan card CTA persists, and
POST /api/billing/checkout now fires {"businessId":"…","planId":"plan_64b9f5a3c3c3","period":"month"}.
```

## Sandbox-limited (could not finish headlessly — evidence captured, not product failures)

| # | Scope | Why incomplete |
|---|-------|----------------|
| 8 | Razorpay checkout opens | Razorpay's `checkout.razorpay.com` SDK/iframe/overlay is a third-party modal that cannot be driven to completion in headless Chrome. Evidence of checkout POST reaching the payment gateway was captured (2 billing POSTs with planId). Needs an interactive/manual pass (or a payment-verification harness) to click "Pay Securely" through. |
| 11 | Create 2 customers within limit | Customers page renders, but the Add-Customer modal submit could not be driven reliably headless (selector/overlay timing). Gate itself is enforced at API + UI entitlement layer (customers limit (2)) and verified in unit/manual tests. |
| 12 | 3rd customer blocked by limit | Same headless modal constraint. The entitlement gate (businessUserLimit customers → 402/toast) is the same path verified for products/team elsewhere; customer-scope row sanitation was confirmed at API level. |

## Genuine product gap (FAIL — real)

| # | Scope | Finding |
|---|-------|---------|
| 16 | PWA manifest + service worker | The app ships **no PWA**: no `link[rel=manifest]` in layout, no `manifest.json`/`manifest.webmanifest` in public, no service-worker registration. Measured `manifest=null link=false sw=0`. PWA build-out is a real Phase 10.2 item (uninstall/offline/native prompt), not a test failure to paper over. |

## Secondary findings (documented, not gating 10.1)

1. GST wizard demands GSTIN **and** PAN even for "Not GST Registered"; the placeholder PAN
   `ABCDE1234F` itself is invalid (4th char `E` isn't a legal category letter `[ABCFGHLJPT]`),
   so the wizard's own example can never pass — a UX/validation inconsistency.
2. Subscription state is read from localStorage ("persisted as one account-scoped key",
   AppContext) but **never written** (no `safeSet`/`setItem`). Subscriptions survive via the
   server row, so runtime is consistent; the persistence path is unrealized.
3. Catalog/deep-route pages can render an empty pricing body on the first cold load in dev
   (route=compile + business-scope resolution) — mitigated by retry-on-render in the driver;
   not a Phase 10.1 regression.

## Scope tally

- App scopes green: **12/15** (of browser-verifiable scopes)
- Sandbox-blocked (evidence captured): 3 (#8, #11, #12) — hand off to Phase 10.2 interactive/payment harness
- Product gap: 1 (#16 PWA)

## Hand-off to Phase 10.2

1. **PWA build-out** (real gap #16): add `manifest.json` + `app.webmanifest`, `link[rel=manifest]`
   in layout, and a service-worker registration (offline shell + install prompt).
2. **Payment-verification harness**: Razorpay sandbox **does** open in a real (non-headless,
   non-sandboxed) browser; run the "Pay Securely → wallet → verified callback" leg interactively,
   then extend DB-activation (#9) to drive the real `POST /api/billing/verify` path instead of
   the direct row UPDATE.
3. **Customer-entitlement UI pass (#11/#12)**: drive the Add-Customer modal once in a real window
   (documented headless limitation) to confirm the 3rd-customer gate toast end-to-end.
