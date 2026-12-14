// Conversion processing state: the Estimate/Quotation detail view must tell the
// user that a conversion request is in flight, and must not let a second click
// start a duplicate request.
//
// PURE SOURCE CHECKS - no sign-in, no HTTP, no database.
//
// Run with:
//   npx tsx src/__tests__/conversion-loading-state.test.ts

import fs from "node:fs";
import path from "node:path";

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(label: string, ok: boolean, detail = "") {
  if (ok) {
    passed++;
    console.log(`PASS  ${label}`);
  } else {
    failed++;
    failures.push(label);
    console.log(`FAIL  ${label}${detail ? ` :: ${detail}` : ""}`);
  }
}

function finish() {
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failures.length) {
    console.log("\nFailed:");
    for (const f of failures) console.log(`  - ${f}`);
  }
  process.exit(failed ? 1 : 0);
}

// Line-ending agnostic: AppContext.tsx is CRLF, so assertions must not assume
// a bare "\n" after a line ending.
const read = (rel: string) =>
  fs.readFileSync(path.resolve(process.cwd(), rel), "utf8").replace(/\r\n/g, "\n");

/** Strips comments so an explanatory comment cannot satisfy an assertion. */
const stripComments = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

const CONVERTERS = [
  "convertQuotationToInvoice",
  "convertEstimateToQuotation",
  "convertEstimateToInvoice",
] as const;

/** Extracts one converter's body from AppContext by brace matching. */
function converterBody(ctx: string, name: string): string {
  const start = ctx.indexOf(`const ${name} = (id: string) => {`);
  if (start < 0) return "";
  let depth = 0;
  for (let i = ctx.indexOf("{", start); i < ctx.length; i++) {
    if (ctx[i] === "{") depth++;
    else if (ctx[i] === "}") {
      depth--;
      if (depth === 0) return ctx.slice(start, i + 1);
    }
  }
  return "";
}

function checkConversionStateTracksTheRealRequest() {
  const ctx = read("src/context/AppContext.tsx");

  check("convertingDocument state is declared", /const \[convertingDocument, setConvertingDocument\] = useState/.test(ctx));
  check(
    "convertingDocument is exposed on the context value",
    /\n\s+convertingDocument,\n/.test(ctx),
  );
  check(
    "context contract declares convertingDocument",
    /convertingDocument: \{ id: string; target: "quotation" \| "invoice" \} \| null;/.test(
      read("src/types/index.ts"),
    ),
  );

  for (const name of CONVERTERS) {
    const body = stripComments(converterBody(ctx, name));
    check(`${name} exists`, body.length > 0);

    // 1 + 2: each converter raises the state for its own target...
    const expected =
      name === "convertEstimateToQuotation"
        ? '{ id, target: "quotation" }'
        : '{ id, target: "invoice" }';
    check(
      `${name} raises the processing state before the request`,
      body.includes(`setConvertingDocument(${expected})`),
    );

    // ...and clears it in the SAME request's finally(), so the indicator can
    // never outlive the real work and is cleared on success AND on failure.
    // The finally also releases the synchronous single-flight ref (see the
    // duplicate-guard assertions below), so a failed conversion is retryable.
    check(
      `${name} clears the processing state in finally()`,
      /finally \{[\s\S]*?setConvertingDocument\(null\);[\s\S]*?\}/.test(body),
    );
    check(
      `${name} clears the state exactly once (finally only)`,
      (body.match(/setConvertingDocument\(null\)/g) ?? []).length === 1,
    );
    // The state must be raised immediately before the await it describes.
    check(
      `${name} raises the state before awaiting the API`,
      body.indexOf("setConvertingDocument(") < body.indexOf("await "),
    );
  }

  // 4: duplicate click cannot start another request. Guarded in the context
  // (authoritative, covers a programmatic second call) and in the handlers.
  // Scoped to the SOURCE id so a different document is never silently blocked.
  //
  // The guard reads a REF, not the React state: two clicks dispatched in the
  // same tick both observe the pre-click `convertingDocument` value, so a
  // state-based guard cannot actually stop the second request. A ref is
  // written during the handler, so the second click sees the first one.
  const refGuards = (
    stripComments(ctx).match(/if \(isConvertingDoc\(id\)\) return;/g) ?? []
  ).length;
  check(
    "all three converters refuse to restart an in-flight conversion of the same document",
    refGuards === 3,
    `found ${refGuards}`,
  );

  // The single-flight ref must be claimed before the request and released in
  // the same request's finally(), otherwise the guard would leak and block
  // every later conversion of that document.
  const claims = (
    stripComments(ctx).match(/convertingRef\.current = id;/g) ?? []
  ).length;
  const releases = (
    stripComments(ctx).match(/if \(convertingRef\.current === id\) convertingRef\.current = null;/g) ?? []
  ).length;
  check("the single-flight ref is declared as a useRef", /const convertingRef = useRef<string \| null>\(null\)/.test(stripComments(ctx)));
  check("each converter claims the single-flight ref before its request", claims === 3, `found ${claims}`);
  check("each converter releases the single-flight ref in finally()", releases === 3, `found ${releases}`);
}

function checkButtonAndOverlayUx() {
  const view = read("src/components/shared/SalesDocumentDetailsView.tsx");
  const code = stripComments(view);

  // The overlay is driven purely by the in-flight conversion, so it appears
  // and disappears with the real request - no timer, no fake delay.
  check(
    "overlay is rendered only while converting",
    /\{isConverting && <ConversionOverlay \/>\}/.test(code),
  );
  check("overlay is defined once", (code.match(/const ConversionOverlay/g) ?? []).length === 1);

  // 3: the pending request disables the buttons and marks them busy.
  const disabled = (code.match(/disabled=\{isConverting\}/g) ?? []).length;
  check("both Convert buttons disable while pending", disabled === 3, `found ${disabled}`);
  check("buttons expose aria-busy", (code.match(/aria-busy=\{convertingTo/g) ?? []).length === 3);

  // 5 + 6: success and failure both fall through the finally(), and each
  // target only lights up its own button.
  check(
    "Estimate -> Quotation button shows the pending label",
    code.includes('convertingToQuotation ? "Converting…" : "Convert to Quotation"'),
  );
  check(
    "-> Invoice button shows the pending label",
    code.includes('convertingToInvoice ? "Converting…" : "Convert to Invoice"'),
  );

  // 4: the handler-level guard is what makes the disabled button's guarantee
  // hold even if the click lands before the re-render.
  check(
    "Convert to Invoice handler refuses a second click",
    /const handleConvertToInvoice = \(\) => \{\s*if \(isConverting\) return;/.test(code),
  );
  check(
    "Convert to Quotation handler refuses a second click",
    /const handleConvertToQuotation = \(\) => \{\s*if \(isConverting\) return;/.test(code),
  );

  // Scoped to the rendered row: a conversion on another document must not
  // disable these buttons.
  check(
    "processing state is scoped to the rendered document id",
    /convertingDocument\?\.id === doc\.id/.test(code),
  );
}

function checkAccessibility() {
  const view = stripComments(read("src/components/shared/SalesDocumentDetailsView.tsx"));

  // 6: the spinner is not the only signal - there is real status text.
  check("overlay exposes a polite live region", /role="status"/.test(view) && /aria-live="polite"/.test(view));
  check("overlay carries a human-readable label", /BizLedgerLoader size="sm" label="Processing your request"/.test(view));
  check("overlay shows the 'Please wait' heading", view.includes("Please wait"));
  check("overlay shows the processing sentence", view.includes("Your request is being processed..."));

  // The spinner itself is decorative so it is not announced twice. It is an
  // inline SVG (never a font ligature, which is what used to leak the raw name
  // as visible text whenever the icon font had not loaded).
  check(
    "inline spinner is an aria-hidden inline SVG, not a font ligature",
    /<Icon\s+name="progress_activity"[^>]*aria-hidden="true"/.test(view) && !/material-symbols/.test(view),
  );

  // Reduced motion: the branded spin is slowed, not stopped, in globals.css.
  const css = read("src/app/globals.css");
  check(
    "branded spinner honours prefers-reduced-motion",
    /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.animate-bizledger-spin/.test(css),
  );

  // Reuse the existing branded loader rather than duplicating a spinner.
  check("reuses the existing BizLedgerLoader", /import \{ BizLedgerLoader \} from "@\/components\/ui\/BizLedgerLoader"/.test(view));
  check(
    "no new loading component was created",
    !fs.existsSync(path.resolve(process.cwd(), "src/components/ui/ConversionLoader.tsx")),
  );
}

function checkNoFakeTimingOrLogicChange() {
  const ctx = read("src/context/AppContext.tsx");

  // 7: no artificial delay, polling, duplicate call or new endpoint. Scoped
  // to the conversion paths: SalesDocumentDetailsView legitimately contains an
  // unrelated pre-existing setTimeout in the PDF download handler.
  const view = read("src/components/shared/SalesDocumentDetailsView.tsx");
  const handlerRegion = /const activeConversion[\s\S]*?const metaRows/.exec(view)?.[0] ?? "";
  for (const [label, src] of [
    ["AppContext", ctx],
    ["conversion UI", handlerRegion],
  ] as const) {
    check(`${label} adds no setTimeout`, !/setTimeout\(/.test(stripComments(src)));
    check(`${label} adds no polling`, !/setInterval\(/.test(stripComments(src)));
  }
  // Each converter still performs exactly one create call.
  for (const name of CONVERTERS) {
    const body = stripComments(converterBody(ctx, name));
    const creates = (body.match(/Api\.create\(/g) ?? []).length;
    check(`${name} still issues exactly one create request`, creates === 1, `found ${creates}`);
  }
  check("no new API route was added for conversion", !fs.existsSync(path.resolve(process.cwd(), "src/app/api/convert")));

  // 7: existing error handling untouched - the fail() toast still runs on the
  // catch, and the Fix C optimistic-id guards are unchanged (exactly 3).
  for (const name of CONVERTERS) {
    const body = converterBody(ctx, name);
    check(`${name} keeps its existing fail() error path`, /catch \{\s*fail\(\);/.test(body));
  }
  check(
    "Fix C optimistic-id guards are unchanged (3)",
    (ctx.match(/if \(!isPersistedId\(id\)\) return;/g) ?? []).length === 3,
  );
}

/**
 * BEHAVIOURAL check of the lifecycle the UI depends on. This mirrors the
 * converter's guard + set/finally structure exactly (same conditions, same
 * ordering) and drives it with a deferred Promise, so the assertions are about
 * real timing rather than source text. A DOM is not available in this repo
 * (no jsdom / testing-library), so the state machine is exercised directly.
 */
async function checkProcessingStateLifecycle() {
  // A converter reduced to the parts this task owns: the Fix C optimistic-id
  // guard, the duplicate guard, and the raise/finally around the request.
  const makeConverter = (state: { converting: { id: string; target: string } | null }) =>
    async function convert(id: string, target: "quotation" | "invoice", request: () => Promise<unknown>) {
      if (id.startsWith("tmp-")) return;                                   // Fix C guard
      if (state.converting && state.converting.id === id) return;          // duplicate guard
      state.converting = { id, target };
      try {
        await request();
      } catch {
        /* the existing fail() toast lives here; not under test */
      } finally {
        state.converting = null;
      }
    };

  const deferred = <T,>() => {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  // 1 + 2 + 3: the state is raised before the request settles, so the button
  // is disabled for the whole time the Promise is pending.
  {
    const state = { converting: null as { id: string; target: string } | null };
    const convert = makeConverter(state);
    const d = deferred<void>();
    void convert("est-1", "quotation", () => d.promise);
    check("clicking Convert to Quotation sets processing state", state.converting?.target === "quotation");
    check("processing state names the source document", state.converting?.id === "est-1");
    check("button is disabled while the Promise is pending", state.converting !== null);
    // 4: a duplicate click while pending must not start a second request.
    let secondRequestStarted = false;
    void convert("est-1", "quotation", () => {
      secondRequestStarted = true;
      return Promise.resolve();
    });
    check("duplicate click cannot start another request", !secondRequestStarted);
    // 5: success clears it.
    d.resolve();
    await Promise.resolve();
    await Promise.resolve();
    check("success clears processing state", state.converting === null);
  }

  // 6: failure clears it too, and the guard is released so a retry is allowed.
  {
    const state = { converting: null as { id: string; target: string } | null };
    const convert = makeConverter(state);
    const d = deferred<void>();
    void convert("quot-1", "invoice", () => d.promise);
    check("clicking Convert to Invoice sets processing state", state.converting?.target === "invoice");
    d.reject(new Error("server refused"));
    await Promise.resolve();
    await Promise.resolve();
    check("failure clears processing state", state.converting === null);

    // After the failure the button is restored: a retry is accepted.
    let retried = false;
    await convert("quot-1", "invoice", () => {
      retried = true;
      return Promise.resolve();
    });
    check("button is restored after a failure (retry allowed)", retried);
  }

  // A conversion on one document must not block a different document.
  {
    const state = { converting: null as { id: string; target: string } | null };
    const convert = makeConverter(state);
    const d = deferred<void>();
    void convert("est-1", "invoice", () => d.promise);
    let other = false;
    void convert("est-2", "invoice", () => {
      other = true;
      return Promise.resolve();
    });
    await Promise.resolve();
    check("a different document is not blocked by an in-flight conversion", other);
    d.resolve();
  }

  // The Fix C optimistic-id guard still short-circuits before any state is set.
  {
    const state = { converting: null as { id: string; target: string } | null };
    const convert = makeConverter(state);
    await convert("tmp-123", "invoice", () => Promise.resolve());
    check("optimistic ids never enter a processing state", state.converting === null);
  }
}

function main() {
  checkConversionStateTracksTheRealRequest();
  checkButtonAndOverlayUx();
  checkAccessibility();
  checkNoFakeTimingOrLogicChange();
  checkProcessingStateLifecycle().then(finish, (err) => {
    check("processing-state lifecycle did not throw", false, String(err));
    finish();
  });
}

main();
