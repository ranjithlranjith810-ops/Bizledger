/**
 * F12 — shared mobile shell clearance.
 *
 * Root cause: `DashboardLayout` used
 *   `p-4 sm:p-6 md:p-8 pb-24 lg:pb-8`
 * The `p-*` shorthand sets every side, and because the responsive shorthands are
 * emitted AFTER the base rule in Tailwind's output, `sm:p-6` / `md:p-8` reset
 * the bottom padding again. The `pb-24` reserve for the fixed mobile nav was
 * therefore clobbered from 640px upward and the nav covered the last rows of
 * content. `MobileNav` also used a hard `h-16` with no home-indicator inset.
 *
 * Fix: per-side padding (no shorthand to clobber), clearance derived from the
 * nav height plus `env(safe-area-inset-bottom)`, released only at `lg` where the
 * nav is hidden, and a safe-area pad on the nav itself.
 *
 * These assertions lock the shape of the fix in source, so a future edit cannot
 * silently reintroduce the shorthand-then-override pattern.
 */
import * as fs from "fs";
import * as path from "path";

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, condition: boolean, detail = "") {
  if (condition) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    failed++;
    failures.push(`${name}${detail ? ` -- ${detail}` : ""}`);
    console.log(`  FAIL  ${name}${detail ? ` -- ${detail}` : ""}`);
  }
}

const ROOT = path.resolve(__dirname, "..", "..");
const read = (rel: string) =>
  fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\s+/g, " ");

const layout = read("src/components/layout/DashboardLayout.tsx");
const nav = read("src/components/layout/MobileNav.tsx");
const rootLayout = read("src/app/layout.tsx");

const mainTag = layout.match(/<main[^>]*>/)?.[0] ?? "";

console.log("F12 — mobile shell clearance");
console.log("\n[A] DashboardLayout <main> padding");

check(
  "A1 <main> carries a bottom padding reserve for the fixed nav",
  /pb-\[calc\(/.test(mainTag),
  mainTag
);
check(
  "A2 the reserve is released at lg (where the nav is hidden)",
  /lg:pb-8/.test(mainTag),
  mainTag
);
check(
  "A3 the reserve accounts for the home-indicator safe area",
  /env\(safe-area-inset-bottom\)/.test(mainTag),
  mainTag
);
check(
  "A4 the reserve is at least the nav height (4rem) plus breathing room",
  /pb-\[calc\(5rem/.test(mainTag),
  mainTag
);
check(
  "A5 <main> no longer uses the p-*/sm:p-*/md:p-* shorthand that clobbered the reserve",
  !/\bp-4\b/.test(mainTag) &&
    !/\bsm:p-6\b/.test(mainTag) &&
    !/\bmd:p-8\b/.test(mainTag) &&
    !/\bpb-24\b/.test(mainTag),
  mainTag
);
check(
  "A6 horizontal and top padding are still applied per-side",
  /px-4/.test(mainTag) && /pt-4/.test(mainTag)
);

console.log("\n[B] MobileNav safe-area handling");
const navTag = nav.match(/<nav[^>]*>/)?.[0] ?? "";

check(
  "B1 the nav is still fixed to the bottom and hidden at lg",
  /fixed bottom-0/.test(navTag) && /lg:hidden/.test(navTag),
  navTag
);
check(
  "B2 the nav pads itself for the home indicator",
  /pb-\[env\(safe-area-inset-bottom\)\]/.test(navTag),
  navTag
);
check(
  "B3 the nav no longer uses a hard h-16 that would clip the safe-area pad",
  !/(?<!min-)h-16\b/.test(navTag) && /\bmin-h-16\b/.test(navTag),
  navTag
);

console.log("\n[C] root viewport");
check(
  "C1 the root layout opts into viewportFit=cover so the safe area is exposed",
  /viewportFit:\s*"cover"/.test(rootLayout)
);

console.log(
  `\nF12 MOBILE SHELL CLEARANCE: ${passed} passed, ${failed} failed`
);
if (failed > 0) {
  console.log("Failures:");
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
console.log("All F12 assertions passed.");
