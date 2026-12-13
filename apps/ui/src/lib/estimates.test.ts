import { describe, expect, it } from "vitest";
import { estimateText, estimateTitle, formatEstimate, joinLatency, latencyByDep, reliabilityLabel } from "./estimates";
import type { DependencyLatencyRow } from "./identity";

const lat = (over: Partial<DependencyLatencyRow>): DependencyLatencyRow => ({
  kind: "db",
  system: "postgresql",
  target: "shop",
  operation: "SELECT",
  samples: 40,
  estimated_calls: 400,
  margin: 37.2,
  reliability: "high",
  p50_ms: 2,
  p95_ms: 9,
  p99_ms: 30,
  ...over,
});

describe("reliabilityLabel", () => {
  it("marks nothing exact, quietly a reliable estimate, plainly a weak one", () => {
    expect(reliabilityLabel("exact")).toBe("");
    expect(reliabilityLabel("high")).toBe("est.");
    expect(reliabilityLabel("low")).toBe("low confidence");
  });

  it("marks nothing when an older server does not say", () => {
    expect(reliabilityLabel(undefined)).toBe("");
    expect(reliabilityLabel(null)).toBe("");
  });
});

describe("formatEstimate", () => {
  it("rounds to a whole number with separators", () => {
    expect(formatEstimate(1234.56)).toBe("1,235");
    expect(formatEstimate(0.4)).toBe("0");
    expect(formatEstimate(Number.NaN)).toBe("0");
    expect(formatEstimate(-3)).toBe("0");
  });
});

describe("estimateTitle", () => {
  it("names the stored spans and the margin", () => {
    expect(estimateTitle({ samples: 42, margin: 58.8 })).toBe("Estimated from 42 stored spans, ± 59 calls");
    expect(estimateTitle({ samples: 1200, margin: 1500 })).toBe("Estimated from 1,200 stored spans, ± 1,500 calls");
    expect(estimateTitle({ samples: 1, margin: 0 })).toBe("Estimated from 1 stored span, ± 0 calls");
  });
});

describe("estimateText", () => {
  it("gives the estimate with its margin", () => {
    expect(estimateText(105.2, { margin: 58.8, reliability: "low" })).toBe("105 ± 59");
    expect(estimateText(12000, { margin: 300, reliability: "high" })).toBe("12,000 ± 300");
  });

  it("gives the count alone when exact or when the margin rounds to nothing", () => {
    expect(estimateText(17, { margin: 0, reliability: "exact" })).toBe("17");
    expect(estimateText(17, { margin: 5, reliability: "exact" })).toBe("17");
    expect(estimateText(17, { margin: 0.2, reliability: "high" })).toBe("17");
    expect(estimateText(17, { margin: Number.NaN, reliability: "high" })).toBe("17");
  });
});

describe("joinLatency", () => {
  const deps = [
    { kind: "db" as const, system: "postgresql", target: "shop", operation: "SELECT", calls: 900 },
    { kind: "db" as const, system: "postgresql", target: "shop", operation: "INSERT", calls: 20 },
    { kind: "http" as const, system: "http", target: "api.stripe.com", operation: "POST", calls: 5 },
  ];

  it("joins on kind, system, target and operation, keeping the exact rows and their order", () => {
    const stripe = lat({ kind: "http", system: "http", target: "api.stripe.com", operation: "POST", p95_ms: 800, reliability: "low" });
    const select = lat({});
    const joined = joinLatency(deps, { dependencies: [stripe, select] });
    expect(joined.map((j) => j.dep)).toEqual(deps);
    expect(joined.map((j) => j.latency?.p95_ms ?? null)).toEqual([9, null, 800]);
    expect(joined[2].latency?.reliability).toBe("low");
  });

  it("does not match a dependency that differs in one name", () => {
    const joined = joinLatency(deps, { dependencies: [lat({ target: "shop_eu" }), lat({ system: "mysql" }), lat({ kind: "cache" }), lat({ operation: "" })] });
    expect(joined.every((j) => j.latency === null)).toBe(true);
  });

  it("gives no latency to a dependency without stored spans, never zeros", () => {
    const joined = joinLatency(deps, { dependencies: [lat({ samples: 0, p50_ms: 0, p95_ms: 0, p99_ms: 0 })] });
    expect(joined[0].latency).toBeNull();
  });

  it("gives every row no latency when the latency read failed", () => {
    expect(joinLatency(deps, null).map((j) => j.latency)).toEqual([null, null, null]);
    expect(joinLatency(deps, undefined).map((j) => j.dep)).toEqual(deps);
    expect(latencyByDep(null).size).toBe(0);
  });

  it("tells names with a separator in them apart", () => {
    const joined = joinLatency([{ kind: "db" as const, system: "a|b", target: "c", operation: "" }], { dependencies: [lat({ system: "a", target: "b|c", operation: "" })] });
    expect(joined[0].latency).toBeNull();
  });
});
