// The cross-SDK dependency summary fixture (ADR 0012): the dependency calls
// of one request and the deps[] every SDK must send for them. The canonical
// copy is test/fixtures/traces/deps_request_fixture.json; its README defines
// the order of the groups.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { DepSummary } from "../src/deps.js";

interface Call {
  kind: string;
  system: string;
  target: string;
  operation: string;
  duration_ms: number;
  error: boolean;
}

interface Case {
  name: string;
  calls: Call[];
  deps: Record<string, unknown>[];
}

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = join(here, "data", "deps_request_fixture.json");
const CANONICAL_PATH = join(here, "..", "..", "..", "test", "fixtures", "traces", "deps_request_fixture.json");
const cases = (JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as { cases: Case[] }).cases;

describe("cross-SDK dependency summary fixture", () => {
  it.skipIf(!existsSync(CANONICAL_PATH))("is the canonical one", () => {
    expect(readFileSync(FIXTURE_PATH).equals(readFileSync(CANONICAL_PATH))).toBe(true);
  });

  it("has a case that folds", () => {
    expect(cases.length).toBeGreaterThanOrEqual(3);
    const folds = cases.some(
      (c) => c.deps.length < new Set(c.calls.map((call) => JSON.stringify([call.kind, call.system, call.target, call.operation]))).size,
    );
    expect(folds).toBe(true);
  });

  for (const c of cases) {
    it(`sends the expected summary: ${c.name}`, () => {
      const summary = new DepSummary();
      for (const call of c.calls) {
        summary.add({
          kind: call.kind,
          system: call.system,
          target: call.target,
          operation: call.operation,
          durationMs: call.duration_ms,
          error: call.error,
        });
      }
      expect(summary.toWire()).toEqual(c.deps);
    });
  }
});
