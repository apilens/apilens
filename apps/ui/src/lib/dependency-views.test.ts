import { describe, expect, it } from "vitest";
import { dependenciesCsv, dependenciesJson, parseDependenciesQuery } from "./dependencies";
import { dependencyStateQuery, dependencyViewQuery, dependencyViewState } from "./dependency-views";
import { exportFileName } from "./explore-detail";
import type { DependencyRow } from "./identity";

const APP = "7f1c2a3b-4d5e-4f60-8a9b-0c1d2e3f4a5b";
const parse = (url: Record<string, string>) => parseDependenciesQuery(url, "production");

describe("saved views of Dependencies", () => {
  it("keeps the filters and Failed only, never an open drawer nor its choices", () => {
    const q = parse({ range: "6h", env: "staging", app: APP, method: "POST", path: "/v1/charges", dep: "http", failed_only: "1", sel_kind: "http", sel_system: "http", sel_target: "api.stripe.com", sel_op: "POST", calls: "latest", failed: "1" });
    const kept = dependencyStateQuery(q);
    expect(Object.fromEntries(new URLSearchParams(kept))).toEqual({ range: "6h", env: "staging", app: APP, method: "POST", path: "/v1/charges", dep: "http", failed_only: "1" });
    expect(dependencyViewState({ filter: { query: kept } }, "production")).toEqual({ ...q, open: null, sort: "slowest", failed: false });
  });

  it("reads a stored query through the page's parser, dropping what it does not know", () => {
    expect(dependencyViewQuery("dep=db&q=charge&unknown=1&range=7d", "production")).toBe(dependencyStateQuery(parse({ dep: "db", range: "7d" })));
    // A view without a filter is the page's default state.
    expect(dependencyViewState({ filter: null }, "production")).toEqual(parse({}));
    expect(dependencyViewState({ filter: { query: 7 } }, "production")).toEqual(parse({}));
  });
});

describe("export of Dependencies", () => {
  const row = {
    kind: "http", system: "http", target: "api.stripe.com", operation: "POST", requests: 8556, calls: 9412, errors: 212, calls_per_request: 1.1, avg_ms: 238, max_ms: 4210,
    total_ms: 2_240_000, share_of_request_ms: 0.12, share_of_requests: null, request_p50_ms: 0, request_p95_ms: 0,
  } as DependencyRow;

  it("writes the shown rows as CSV and JSON, with the API's field names", () => {
    expect(dependenciesCsv([row, { ...row, target: "a,b", operation: "" }])).toBe(
      "kind,system,target,operation,requests,calls,errors,calls_per_request,avg_ms,max_ms,total_ms,share_of_request_ms,share_of_requests\r\n" +
        "http,http,api.stripe.com,POST,8556,9412,212,1.1,238,4210,2240000,0.12,\r\n" +
        'http,http,"a,b",,8556,9412,212,1.1,238,4210,2240000,0.12,\r\n',
    );
    expect(JSON.parse(dependenciesJson([row]))).toEqual([
      { kind: "http", system: "http", target: "api.stripe.com", operation: "POST", requests: 8556, calls: 9412, errors: 212, calls_per_request: 1.1, avg_ms: 238, max_ms: 4210, total_ms: 2_240_000, share_of_request_ms: 0.12, share_of_requests: null },
    ]);
    expect(dependenciesCsv([])).toBe("kind,system,target,operation,requests,calls,errors,calls_per_request,avg_ms,max_ms,total_ms,share_of_request_ms,share_of_requests\r\n");
  });

  it("names the file after the project, the range and the time", () => {
    expect(exportFileName("shop", "24h", Date.UTC(2027, 0, 2, 9, 30, 0), "csv", "dependencies")).toBe("apilens-shop-dependencies-24h-20270102T093000Z.csv");
  });
});
