import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const DEFAULT_BASE_URL = "https://ingest.apilens.ai/v1";

export interface UploadOptions {
  dir: string;
  apiKey: string;
  baseUrl?: string;
  warn?: (message: string) => void;
}

export interface UploadResult {
  uploaded: string[];
  unchanged: string[];
  skipped: string[];
}

function mapFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...mapFiles(path));
    } else if (entry.name.endsWith(".map")) {
      files.push(path);
    }
  }
  return files.sort();
}

/** The Debug ID a bundler or `sentry-cli sourcemaps inject` wrote into the map. */
function debugIdOf(raw: string): string | undefined {
  try {
    const parsed = JSON.parse(raw) as { debugId?: unknown; debug_id?: unknown };
    const id = parsed.debugId ?? parsed.debug_id;
    return typeof id === "string" && id !== "" ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Uploads every source map under `dir` that carries a Debug ID; others are skipped with a warning. */
export async function uploadSourceMaps(options: UploadOptions): Promise<UploadResult> {
  const base = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const warn = options.warn ?? ((m: string) => console.warn(m));
  const headers = { "X-API-Key": options.apiKey };
  const result: UploadResult = { uploaded: [], unchanged: [], skipped: [] };
  for (const file of mapFiles(options.dir)) {
    const raw = readFileSync(file, "utf8");
    const debugId = debugIdOf(raw);
    if (debugId === undefined) {
      warn(`${file}: no Debug ID in the map, skipped. Inject Debug IDs with your bundler or "sentry-cli sourcemaps inject" first.`);
      result.skipped.push(file);
      continue;
    }
    const url = `${base}/sourcemaps/${debugId}`;
    const known = await fetch(url, { headers });
    if (known.ok) {
      result.unchanged.push(file);
      continue;
    }
    const put = await fetch(url, { method: "PUT", headers: { ...headers, "Content-Type": "application/json" }, body: raw });
    if (!put.ok) {
      throw new Error(`${file}: upload failed with ${put.status}`);
    }
    result.uploaded.push(file);
  }
  return result;
}

const USAGE = "usage: apilens sourcemaps upload <dir> [--base-url <url>]\nThe project API key is read from APILENS_API_KEY.";

/** `apilens sourcemaps upload <dir>`; returns the exit code. */
export async function runCli(argv: string[], env: Record<string, string | undefined>, print: (message: string) => void): Promise<number> {
  const [group, action, dir, ...rest] = argv;
  if (group !== "sourcemaps" || action !== "upload" || !dir) {
    print(USAGE);
    return 1;
  }
  const apiKey = env.APILENS_API_KEY;
  if (!apiKey) {
    print("APILENS_API_KEY is not set.");
    return 1;
  }
  const flag = rest.indexOf("--base-url");
  const baseUrl = (flag >= 0 ? rest[flag + 1] : undefined) ?? env.APILENS_BASE_URL;
  try {
    const r = await uploadSourceMaps({ dir, apiKey, baseUrl, warn: print });
    print(`${r.uploaded.length} uploaded, ${r.unchanged.length} already uploaded, ${r.skipped.length} skipped`);
    return 0;
  } catch (err) {
    print(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
