// Writes openapi/ingest.json: the public ingest operations (/v1/*) of the
// committed spec api/openapi/apilens.v1.json. The dashboard API (/api/v1/*)
// is internal and stays out of the public reference.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const spec = JSON.parse(
  readFileSync(join(here, "../../../api/openapi/apilens.v1.json"), "utf8"),
);

const paths = Object.fromEntries(
  Object.entries(spec.paths).filter(([path]) => !path.startsWith("/api/")),
);

const out = {
  ...spec,
  info: { ...spec.info, title: "apiLens Ingest API" },
  tags: (spec.tags ?? []).filter((tag) => tag.name === "Ingest"),
  servers: [{ url: "https://ingest.apilens.ai", description: "apiLens Cloud" }],
  paths,
};

mkdirSync(join(here, "../openapi"), { recursive: true });
writeFileSync(join(here, "../openapi/ingest.json"), `${JSON.stringify(out, null, 2)}\n`);
console.log(`openapi: ${Object.keys(paths).length} ingest paths`);
