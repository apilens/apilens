import { readFileSync } from "node:fs";

import { defineConfig } from "tsup";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };

export default defineConfig({
  entry: ["src/index.ts"],
  // esm + cjs for bundlers, iife (dist/index.global.js, window.ApiLensRum) for a <script> tag.
  format: ["esm", "cjs", "iife"],
  globalName: "ApiLensRum",
  platform: "browser",
  target: "es2019",
  dts: true,
  sourcemap: true,
  minify: true,
  clean: true,
  splitting: false,
  bundle: true,
  // web-vitals is the one runtime dependency and ships inside every build.
  noExternal: ["web-vitals"],
  define: { __SDK_VERSION__: JSON.stringify(pkg.version) },
});
