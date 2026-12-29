import { describe, expect, it } from "vitest";
import type { InboundFilters } from "./identity";
import {
  DEFAULT_FILTERS,
  MAX_RULES,
  addError,
  checkFilters,
  checkList,
  filteredTiles,
  filtersOf,
  inboundFiltersError,
  inboundFiltersPath,
  ipError,
  pathError,
  rowOfDetail,
  sameFilters,
} from "./inbound-filters";

const saved: InboundFilters = {
  health_checks: false,
  bots: true,
  localhost: true,
  paths: ["/internal/*"],
  ips: null,
  updated_at: "2026-12-28T10:00:00Z",
  updated_by: "6b1f0c3e-0000-4000-8000-000000000001",
  filtered: { days: 7, health_checks: 12400, bots: 980, localhost: 3, paths: 30, ips: 7 },
};

describe("pathError", () => {
  it("accepts globs that start with /", () => {
    for (const p of ["/internal/*", "/metrics", "/**/debug", "/v1/*/admin", "/"]) expect(pathError(p)).toBeNull();
  });

  it("refuses the rest with a sentence", () => {
    expect(pathError("internal/*")).toMatch(/start with \//);
    expect(pathError("/a?b=1")).toMatch(/query strings/);
    expect(pathError("/a b")).toMatch(/spaces/);
    expect(pathError("/***")).toMatch(/\*\* across/);
    expect(pathError(`/${"a".repeat(200)}`)).toMatch(/200 characters/);
  });
});

describe("ipError", () => {
  it("accepts addresses and ranges", () => {
    for (const s of ["10.0.0.0/8", "203.0.113.9", "::1", "2001:db8::/32", "fe80::1", "::ffff:1.2.3.4", "0.0.0.0/0"]) expect(ipError(s)).toBeNull();
  });

  it("refuses hostnames, bad octets and prefixes", () => {
    for (const s of ["localhost", "10.0.0.300", "10.0.0.0/33", "2001:db8::/129", "1.2.3", "1::2::3", "10.0.0.0/8/1", "/8"]) expect(ipError(s)).toMatch(/IP address or a CIDR range/);
  });
});

describe("checkList", () => {
  it("trims, drops blanks and repeats", () => {
    expect(checkList("paths", [" /a ", "", "/a", "/b"])).toEqual({ ok: true, list: ["/a", "/b"] });
  });

  it("names the first bad row by index", () => {
    expect(checkList("ips", ["10.0.0.1", "nope"])).toMatchObject({ ok: false, index: 1 });
  });

  it("caps the list", () => {
    const rows = Array.from({ length: MAX_RULES + 1 }, (_, i) => `/p${i}`);
    expect(checkList("paths", rows)).toMatchObject({ ok: false, index: MAX_RULES });
  });
});

describe("addError", () => {
  it("refuses repeats, a full list and bad entries", () => {
    expect(addError("paths", ["/a"], " /a ")).toBe("Already in this list.");
    expect(addError("paths", Array.from({ length: MAX_RULES }, (_, i) => `/p${i}`), "/new")).toMatch(/At most 50/);
    expect(addError("ips", [], "host")).toMatch(/CIDR/);
    expect(addError("ips", [], "10.0.0.0/8")).toBeNull();
  });
});

describe("filtersOf / sameFilters", () => {
  it("reads a response, null lists as empty", () => {
    expect(filtersOf(saved)).toEqual({ health_checks: false, bots: true, localhost: true, paths: ["/internal/*"], ips: [] });
  });

  it("falls back to the defaults", () => {
    expect(filtersOf(null)).toEqual(DEFAULT_FILTERS);
    expect(DEFAULT_FILTERS).toEqual({ health_checks: true, bots: true, localhost: false, paths: [], ips: [] });
  });

  it("compares every field", () => {
    const a = filtersOf(saved);
    expect(sameFilters(a, filtersOf(saved))).toBe(true);
    expect(sameFilters(a, { ...a, bots: false })).toBe(false);
    expect(sameFilters(a, { ...a, paths: ["/internal/*", "/x"] })).toBe(false);
    expect(sameFilters(a, { ...a, ips: ["10.0.0.0/8"] })).toBe(false);
  });
});

describe("checkFilters", () => {
  it("accepts a well-formed body", () => {
    expect(checkFilters({ health_checks: true, bots: false, localhost: true, paths: [" /a "], ips: ["::1"] })).toEqual({
      ok: true,
      filters: { health_checks: true, bots: false, localhost: true, paths: ["/a"], ips: ["::1"] },
    });
  });

  it("refuses missing toggles, wrong types and bad entries", () => {
    expect(checkFilters({ bots: true, localhost: false })).toMatchObject({ ok: false });
    expect(checkFilters({ health_checks: true, bots: true, localhost: false, paths: [1] })).toMatchObject({ ok: false });
    expect(checkFilters({ health_checks: true, bots: true, localhost: false, ips: ["nope"] })).toMatchObject({ ok: false });
    expect(checkFilters(null)).toMatchObject({ ok: false });
  });
});

describe("rowOfDetail", () => {
  it("reads the server's field and index", () => {
    expect(rowOfDetail("paths[1]: must start with /")).toEqual({ key: "paths", index: 1, reason: "must start with /" });
    expect(rowOfDetail("ips[0]: not an IP address or CIDR range")).toEqual({ key: "ips", index: 0, reason: "not an IP address or CIDR range" });
    expect(rowOfDetail("something else")).toBeNull();
    expect(rowOfDetail(undefined)).toBeNull();
  });
});

describe("filteredTiles", () => {
  it("sums paths, IPs and localhost into Custom", () => {
    expect(filteredTiles(saved.filtered)).toEqual([
      { label: "Health checks", value: 12400 },
      { label: "Bots", value: 980 },
      { label: "Custom", value: 40 },
    ]);
  });

  it("is null without counters", () => {
    expect(filteredTiles(null)).toBeNull();
  });
});

describe("misc", () => {
  it("links the section", () => {
    expect(inboundFiltersPath("shop")).toBe("/project/shop/settings/inbound-filters");
  });

  it("has a sentence for each code", () => {
    expect(inboundFiltersError("forbidden")).toMatch(/Ask a project admin/);
    expect(inboundFiltersError("invalid_request")).toMatch(/highlighted/);
    expect(inboundFiltersError("timeout")).toMatch(/couldn’t reach/);
    expect(inboundFiltersError("weird")).toMatch(/Something went wrong/);
  });
});
