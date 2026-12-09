import { readFileSync } from "node:fs";

import { defineConfig, type Options } from "tsup";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };

const shared: Options = {
  platform: "browser",
  target: "es2019",
  dts: true,
  sourcemap: true,
  minify: true,
  // The build script empties dist once; two configs cleaning it would race.
  clean: false,
  splitting: false,
  bundle: true,
  define: { __SDK_VERSION__: JSON.stringify(pkg.version) },
};

export default defineConfig([
  {
    ...shared,
    entry: { index: "src/index.ts" },
    // esm + cjs for bundlers, iife (dist/index.global.js, window.ApiLensRum) for a <script> tag.
    format: ["esm", "cjs", "iife"],
    globalName: "ApiLensRum",
    // web-vitals is the one runtime dependency of this entry and ships inside every build.
    noExternal: ["web-vitals"],
  },
  {
    ...shared,
    // Session replay is its own entry: the recorder is far larger than the rest
    // of the SDK and only apps that import it pay for it.
    entry: { replay: "src/replay.ts" },
    // iife: dist/replay.global.js, window.ApiLensReplay.
    format: ["esm", "cjs", "iife"],
    globalName: "ApiLensReplay",
    noExternal: [/rrweb/],
  },
]);
