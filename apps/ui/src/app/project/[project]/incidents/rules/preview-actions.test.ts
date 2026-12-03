import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/identity";

const api = {
  trafficTimeseries: vi.fn(),
  appResources: vi.fn(),
  instanceEvents: vi.fn(),
  aiOverview: vi.fn(),
};

vi.mock("@/lib/identity", async (orig) => ({
  ...(await orig<typeof import("@/lib/identity")>()),
  identity: () => api,
}));
vi.mock("@/lib/server-session", async (orig) => {
  const real = await orig<typeof import("@/lib/server-session")>();
  const session = { call: async <T,>(fn: (o: { accessToken: string }) => Promise<T>) => fn({ accessToken: "a" }) };
  return { ...real, withActionSession: async <T,>(fn: (s: typeof session) => Promise<T>) => fn(session) };
});

const { loadRulePreview } = await import("./preview-actions");
const A = { accessToken: "a" };
const APP = "0b8a2f40-0000-4000-8000-000000000001";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("rule preview", () => {
  it("reads a request metric from the traffic series of the app and environment", async () => {
    api.trafficTimeseries.mockResolvedValue({ bucket_seconds: 1800, points: [{ ts: "2026-11-16T00:00:00Z", requests: 10, client_errors: 0, server_errors: 1, p95_ms: 90 }] });
    const got = await loadRulePreview("shop", APP, " production ", "error_rate");
    expect(got).toMatchObject({ ok: true, kind: "traffic", bucket_seconds: 1800 });
    expect(api.trafficTimeseries).toHaveBeenCalledWith("shop", { range: "24h", app: APP, env: "production" }, A);
  });

  it("reads a resource metric from the resources series, keeping gaps", async () => {
    api.appResources.mockResolvedValue({ bucket_seconds: 1800, points: [{ t: "2026-11-16T00:00:00Z", avg: 93, min: 90, max: 96, instances: 2 }, { t: "2026-11-16T00:30:00Z", avg: null, min: null, max: null, instances: 0 }] });
    const got = await loadRulePreview("shop", APP, "production", "cpu_pct_of_limit");
    expect(got).toEqual({
      ok: true,
      kind: "values",
      bucket_seconds: 1800,
      points: [
        { ts: "2026-11-16T00:00:00Z", value: 93 },
        { ts: "2026-11-16T00:30:00Z", value: null },
      ],
    });
    expect(api.appResources).toHaveBeenCalledWith("shop", APP, { metric: "cpu_pct", range: "24h", environment: "production" }, A);
  });

  it("counts restarts per hour from the instance events", async () => {
    api.instanceEvents.mockResolvedValue({
      from: "2026-11-16T00:00:00Z",
      to: "2026-11-16T03:00:00Z",
      events: [{ kind: "restart", at: "2026-11-16T01:20:00Z" }, { kind: "oom_kill", at: "2026-11-16T01:30:00Z" }],
    });
    const got = await loadRulePreview("shop", APP, "production", "restarts");
    expect(got).toMatchObject({ ok: true, kind: "values", bucket_seconds: 3600 });
    expect(got.ok && got.kind === "values" && got.points.map((p) => p.value)).toEqual([0, 1, 0]);
    expect(api.instanceEvents).toHaveBeenCalledWith("shop", APP, { range: "24h", environment: "production" }, A);
  });

  it("reads an AI metric from one overview per hour of the last day", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-16T10:30:00Z"));
    try {
      api.aiOverview.mockResolvedValue({ totals: { calls: 4, cost_nusd: 1_000_000_000, unpriced_calls: 0, input_tokens: 0, output_tokens: 0 }, errors: 1, ttft_p95_ms: 900 });
      const got = await loadRulePreview("shop", APP, "production", "ai_error_rate");
      expect(api.aiOverview).toHaveBeenCalledTimes(24);
      expect(api.aiOverview).toHaveBeenCalledWith("shop", { app: APP, env: "production", from: "2026-11-15T10:00:00.000Z", to: "2026-11-15T11:00:00.000Z" }, A);
      expect(api.aiOverview).toHaveBeenLastCalledWith("shop", { app: APP, env: "production", from: "2026-11-16T09:00:00.000Z", to: "2026-11-16T10:00:00.000Z" }, A);
      expect(got).toMatchObject({ ok: true, kind: "values", bucket_seconds: 3600 });
      expect(got.ok && got.kind === "values" && got.points.every((p) => p.value === 0.25)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses bad input and metrics without a series, and says so when a read fails", async () => {
    await expect(loadRulePreview("Not A Slug", APP, "production", "p95")).resolves.toMatchObject({ ok: false });
    await expect(loadRulePreview("shop", "", "production", "p95")).resolves.toMatchObject({ ok: false });
    await expect(loadRulePreview("shop", APP, "production", "nonsense")).resolves.toMatchObject({ ok: false });
    await expect(loadRulePreview("shop", APP, "production", "apdex")).resolves.toMatchObject({ ok: false });
    expect(Object.values(api).every((f) => f.mock.calls.length === 0)).toBe(true);
    api.trafficTimeseries.mockRejectedValue(new ApiError({ status: 503, code: "unavailable" }));
    await expect(loadRulePreview("shop", APP, "production", "p95")).resolves.toEqual({ ok: false, error: "We couldn’t load the last 24 hours for the preview just now." });
  });
});
