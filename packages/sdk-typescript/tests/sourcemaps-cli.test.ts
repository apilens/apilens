import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type IncomingMessage, type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runCli, uploadSourceMaps } from "../src/cli/sourcemaps.js";

const ID_A = "85314830-023f-4cf1-a267-535f4e37bb17";
const ID_B = "0a1b2c3d-0000-4000-8000-000000000002";

interface Received {
  method: string;
  url: string;
  key: string | undefined;
  body: string;
}

let dir: string;
let server: Server;
let baseUrl: string;
let received: Received[];
let known: Set<string>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "apilens-maps-"));
  received = [];
  known = new Set();
  server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      received.push({ method: req.method ?? "", url: req.url ?? "", key: req.headers["x-api-key"] as string | undefined, body: Buffer.concat(chunks).toString() });
      const id = (req.url ?? "").split("/").pop() ?? "";
      if (req.method === "GET") {
        res.statusCode = known.has(id) ? 200 : 404;
      } else {
        res.statusCode = 200;
      }
      res.setHeader("content-type", "application/json");
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/v1`;
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

const map = (debugId?: string) => JSON.stringify({ version: 3, sources: ["a.ts"], mappings: "AAAA", ...(debugId ? { debugId } : {}) });

describe("apilens sourcemaps upload", () => {
  it("uploads every injected map of a directory, keyed by its Debug ID", async () => {
    mkdirSync(join(dir, "nested"));
    writeFileSync(join(dir, "app.js.map"), map(ID_A));
    writeFileSync(join(dir, "nested", "worker.js.map"), map(ID_B));
    writeFileSync(join(dir, "app.js"), "console.log(1)");

    const result = await uploadSourceMaps({ dir, apiKey: "k_test", baseUrl, warn: () => {} });

    expect(result.uploaded.sort()).toEqual([join(dir, "app.js.map"), join(dir, "nested", "worker.js.map")].sort());
    const puts = received.filter((r) => r.method === "PUT");
    expect(puts.map((p) => p.url).sort()).toEqual([`/v1/sourcemaps/${ID_B}`, `/v1/sourcemaps/${ID_A}`].sort());
    expect(puts.every((p) => p.key === "k_test")).toBe(true);
    expect(puts.find((p) => p.url.endsWith(ID_A))?.body).toBe(map(ID_A));
  });

  it("skips a map without a Debug ID and warns about it", async () => {
    writeFileSync(join(dir, "good.js.map"), map(ID_A));
    writeFileSync(join(dir, "bare.js.map"), map());
    const warnings: string[] = [];

    const result = await uploadSourceMaps({ dir, apiKey: "k_test", baseUrl, warn: (m) => warnings.push(m) });

    expect(result.uploaded).toEqual([join(dir, "good.js.map")]);
    expect(result.skipped).toEqual([join(dir, "bare.js.map")]);
    expect(received.filter((r) => r.method === "PUT")).toHaveLength(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("bare.js.map");
    expect(warnings[0]).toContain("Debug ID");
  });

  it("does not upload a map the server already holds", async () => {
    writeFileSync(join(dir, "app.js.map"), map(ID_A));
    known.add(ID_A);

    const result = await uploadSourceMaps({ dir, apiKey: "k_test", baseUrl, warn: () => {} });

    expect(result.uploaded).toEqual([]);
    expect(result.unchanged).toEqual([join(dir, "app.js.map")]);
    expect(received.some((r) => r.method === "PUT")).toBe(false);
  });

  it("fails when the server rejects an upload", async () => {
    writeFileSync(join(dir, "app.js.map"), map(ID_A));
    const closed = createServer((_req, res) => {
      res.statusCode = 401;
      res.end("{}");
    });
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const address = closed.address();
    const url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/v1`;
    await expect(uploadSourceMaps({ dir, apiKey: "bad", baseUrl: url, warn: () => {} })).rejects.toThrow(/401/);
    await new Promise((resolve) => closed.close(resolve));
  });
});

describe("apilens CLI", () => {
  it("reads the key and endpoint from flags and the environment", async () => {
    writeFileSync(join(dir, "app.js.map"), map(ID_A));
    const out: string[] = [];
    const code = await runCli(["sourcemaps", "upload", dir, "--base-url", baseUrl], { APILENS_API_KEY: "k_env" }, (m) => out.push(m));
    expect(code).toBe(0);
    expect(received.find((r) => r.method === "PUT")?.key).toBe("k_env");
    expect(out.join("\n")).toContain("1 uploaded");
  });

  it("exits non-zero without a key", async () => {
    const out: string[] = [];
    expect(await runCli(["sourcemaps", "upload", dir], {}, (m) => out.push(m))).toBe(1);
    expect(out.join("\n")).toContain("APILENS_API_KEY");
  });
});
