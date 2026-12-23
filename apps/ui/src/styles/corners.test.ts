import { globSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

// Corners come from the five radius tokens (design/tokens.json), never from a page's own number.
it("uses a radius token for every border-radius", () => {
  const raw = globSync("src/**/*.css").flatMap((file) =>
    [...readFileSync(file, "utf8").matchAll(/border(?:-[a-z]+)*-radius:\s*([^;}]+)/g)]
      .map((m) => m[1].trim())
      .filter((v) => !v.split(/\s+/).every((p) => /^(0|50%|inherit|var\(--radius-(label|control|card|mark|pill)\))$/.test(p)))
      .map((v) => `${file}: ${v}`),
  );
  expect(raw).toEqual([]);
});

// Dialogs, drawers and popovers take their surface from styles/components.css, never their own.
it("draws every floating surface with the shared classes", () => {
  const own = globSync("src/components/**/*.css")
    .filter((file) => !file.endsWith("shell/shell.css")) // the navigation rail, not a popover
    .filter((file) => /::backdrop|box-shadow:\s*(var\(--shadow-frame\)|(?!inset)[^;}]*[1-9]\d*px \d{2,}px)/.test(readFileSync(file, "utf8")));
  // components/dialog.tsx is the only `<dialog>`: everything else uses it.
  const bare = globSync("src/**/*.tsx").filter((file) => !file.endsWith("components/dialog.tsx") && /<dialog\s|\.showModal\(/.test(readFileSync(file, "utf8")));
  expect([...own, ...bare]).toEqual([]);
});
