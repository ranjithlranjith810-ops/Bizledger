// Regression guard for the icon-font fallback bug.
//
// Root cause: icons were Material Symbols ligature text
// (`<span class="material-symbols-outlined">dashboard</span>`) whose glyph came
// from a Google Fonts `@import`. Until that font was fetched and applied, the
// literal word "dashboard" painted in its place, and any `animate-spin` wrapper
// rotated the word. These assertions pin the deterministic replacement.
import fs from "node:fs";
import path from "node:path";

let pass = 0;
const failures: string[] = [];
function check(label: string, ok: boolean, detail = "") {
  if (ok) {
    pass++;
    console.log(`PASS  ${label}`);
  } else {
    failures.push(label);
    console.log(`FAIL  ${label} ${detail}`);
  }
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(tsx|ts)$/.test(e.name)) out.push(p);
  }
  return out;
}

const files = walk("src").filter((f) => !f.includes("__tests__"));
const icon = fs.readFileSync("src/components/ui/Icon.tsx", "utf8");
const css = fs.readFileSync("src/app/globals.css", "utf8");

// 1. No ligature-font markup survives anywhere.
const offenders = files.filter((f) => {
  const s = fs.readFileSync(f, "utf8");
  return /material-symbols-outlined/.test(s) && !f.endsWith(path.join("ui", "Icon.tsx"));
});
check(
  "no component still renders an icon-name ligature span",
  offenders.length === 0,
  offenders.join(", "),
);

// 2. The remote icon font is gone from CSS.
check("globals.css does not import Material Symbols", !/Material\+Symbols/.test(css));
check("the .material-symbols-outlined font rule is gone", !/\.material-symbols-outlined\s*\{/.test(css));

// 3. The shared component is deterministic: inline SVG, no font dependency.
check("Icon renders an inline SVG element", /<Glyph\b/.test(icon));
check("Icon sizes in em so existing text-[Npx] utilities still apply", /width="1em"/.test(icon) && /height="1em"/.test(icon));
check("Icon inherits colour from currentColor", !/stroke="#/.test(icon));
check("Icon is aria-hidden by default (decorative)", /aria-hidden="true"/.test(icon));
check("Icon never renders the raw name as text content", !/>\{name\}</.test(icon));

// 4. An unregistered name can never paint as text: it renders nothing.
check("an unknown icon name renders nothing instead of text", /if \(!Glyph\)[\s\S]*?return null/.test(icon));

// 5. Every icon is registered.
const mapBody = icon.slice(icon.indexOf("const ICONS = {"));
const mapped = new Set([...mapBody.matchAll(/^\s{2}([a-z][a-z0-9_]*):/gm)].map((m) => m[1]));
const used = new Set<string>();
for (const f of files) {
  const s = fs.readFileSync(f, "utf8");
  for (const m of s.matchAll(/<Icon\b[^>]*?\bname="([a-z][a-z0-9_]*)"/g)) used.add(m[1]);
  for (const m of s.matchAll(/icon[:=]\s*\{?\s*["']([a-z][a-z0-9_]*)["']/g)) used.add(m[1]);
  // values inside an icon lookup table
  for (const m of s.matchAll(/(?:ICONS|TYPE_ICONS)[\s\S]{0,600}?\n\};/g)) {
    for (const v of m[0].matchAll(/:\s*["']([a-z][a-z0-9_]*)["']/g)) used.add(v[1]);
  }
}
const missing = [...used].filter((n) => !mapped.has(n));
check(`every icon name used in the app is registered (${used.size} checked)`, missing.length === 0, missing.join(", "));

// 6. The nav and topbar icons the bug was reported against are all present.
for (const n of [
  "dashboard", "group", "inventory_2", "description", "request_quote",
  "insights", "menu", "notifications", "add", "expand_more", "progress_activity",
]) {
  check(`reported icon "${n}" is registered`, mapped.has(n));
}

// 7. Loading spinners are real icons, not rotated words.
const spinners = files.filter((f) => /animate-spin/.test(fs.readFileSync(f, "utf8")));
const badSpinners = spinners.filter((f) => {
  const s = fs.readFileSync(f, "utf8");
  return /<span[^>]*animate-spin/.test(s);
});
check("no spinner is a <span> (which is what rotated the literal name)", badSpinners.length === 0, badSpinners.join(", "));
check("the branded reduced-motion spinner rule still has a live user", /animate-bizledger-spin/.test(fs.readFileSync("src/components/ui/BizLedgerLoader.tsx", "utf8")) && /\.animate-bizledger-spin/.test(css));

console.log(`\nICON-FONT-FALLBACK: ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
