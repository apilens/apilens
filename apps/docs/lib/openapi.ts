import { createOpenAPI } from "fumadocs-openapi/server";

// openapi/ingest.json is written by scripts/openapi.mjs (predev / prebuild)
// from the committed spec, so the reference always matches this checkout.
export const openapi = createOpenAPI({
  input: ["./openapi/ingest.json"],
});
