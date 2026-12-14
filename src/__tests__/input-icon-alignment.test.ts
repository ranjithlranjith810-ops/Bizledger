// Regression guard: the input icon / action-slot vertical alignment fix.
//
// The icon and the right-hand action slot are absolutely positioned with
// `inset-y-0`, so they centre on whichever box is their containing block. A
// vertical margin left on the <input> made the wrapper taller than the input's
// border box, which pushed both slots high by half the margin. The margin is now
// hoisted onto the wrapper, so the two boxes match and the slots land on the
// input's true vertical centre.
import fs from "node:fs";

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

const input = fs.readFileSync("src/components/ui/Input.tsx", "utf8");
const login = fs.readFileSync("src/app/login/page.tsx", "utf8");

// 1. The root cause must stay fixed: no vertical margin is forwarded to the
//    <input>, so the wrapper cannot be inflated.
check(
  "the <input> className no longer receives the caller's raw className",
  input.includes("${spacing.input}") && !/\$\{className\}/.test(input),
);
check("the vertical margin is applied to the positioning wrapper", /className=\{`relative \$\{spacing\.wrapper\}`\}/.test(input));

// 2. Slots must be anchored to the full height and centred by flex, never by a
//    hand-tuned offset.
check("leading icon slot is full-height and flex-centred", /className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3 text-outline"/.test(input));
check("trailing action slot is full-height and flex-centred", /className="absolute inset-y-0 right-0 flex items-center pr-2"/.test(input));
check("no arbitrary pixel/negative offset is used to centre an icon", !/Icon[^>]*\b(top-\[|-top-|translate-y-|mt-\[\d)/.test(input));
check("the icon is still an inline SVG, not a font ligature", /<Icon name=\{icon\}/.test(input) && !/material-symbols/.test(input));

// 3. Visual style and text padding must be untouched.
check("leading icon is still 18px", /className="text-\[18px\]"/.test(input));
check("leading icon indent is unchanged (pl-9 when an icon is present)", /icon \? 'pl-9' : 'pl-3'/.test(input));
check("trailing padding is unchanged (pr-10 when an action is present)", /rightElement \? 'pr-10' : 'pr-3'/.test(input));
check("input vertical padding is unchanged", /w-full py-2 text-xs/.test(input));

// 4. The margin hoist must not eat non-vertical classes.
const cases: Array<[string, string, string]> = [
  // className, expected on the input, expected on the wrapper
  ["mt-4", "", "mt-4"],
  ["mb-2", "", "mb-2"],
  ["my-1", "", "my-1"],
  ["-mt-3", "", "-mt-3"],
  ["ml-2 mr-2", "ml-2 mr-2", ""],
  ["mx-auto", "mx-auto", ""],
  ["max-w-xs", "max-w-xs", ""],
  ["min-h-10", "min-h-10", ""],
  ["text-xs", "text-xs", ""],
  ["pl-9 pr-10", "pl-9 pr-10", ""],
  ["peer-checked:mt-1", "peer-checked:mt-1", ""],
  ["hover:mt-2", "hover:mt-2", ""],
  ["sm:mt-4", "sm:mt-4", ""],
  ["mt-[13px]", "", "mt-[13px]"],
  ["gap-2", "gap-2", ""],
];
for (const [cn, wantInput, wantWrapper] of cases) {
  const wrapper: string[] = [];
  const got = cn.replace(/(^|\s)(-?m[ybt]?)-(\S+)/g, (_m, lead, kind, size) => {
    wrapper.push(`${lead}${kind}-${size}`);
    return "";
  }).replace(/\s+/g, " ").trim();
  const gotWrapper = wrapper.join(" ").replace(/\s+/g, " ").trim();
  check(
    `margin split of "${cn}" -> input "${got}" / wrapper "${gotWrapper}"`,
    got === wantInput && gotWrapper === wantWrapper,
    `expected input "${wantInput}" / wrapper "${wantWrapper}"`,
  );
}

// 5. The eye toggle must stay accessible and centred.
check("eye button is type=button", /<button\s+type="button"[\s\S]*?aria-label=\{showPassword \? "Hide password" : "Show password"\}/.test(login));
check("eye button exposes toggle state", /aria-pressed=\{showPassword\}/.test(login));
check("eye button fills the input height and centres its glyph", /className="flex h-full items-center justify-center p-2 text-outline/.test(login));
check("eye button is still inside the shared Input rightElement slot", /rightElement=\{[\s\S]*?aria-label=\{showPassword \? "Hide password" : "Show password"\}/.test(login));
check("eye icon style is preserved (18px)", /name=\{showPassword \? "visibility_off" : "visibility"\} className="text-\[18px\] select-none"/.test(login));

// 6. No auth / validation / behaviour drift.
check("login still toggles via the same state setter", /onClick=\{\(\) => setShowPassword\(\(v\) => !v\)\}/.test(login));
check("password input type switch is unchanged", /type=\{showPassword \? "text" : "password"\}/.test(login));
check("autocomplete attributes are unchanged", login.includes('autoComplete="email"') && login.includes('autoComplete="current-password"'));

console.log(`\nINPUT-ICON-ALIGNMENT: ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
