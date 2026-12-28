import { describe, expect, it } from "vitest";
import {
  BODY_MEDIUM,
  BODY_SMALL,
  bodySizeOf,
  bodySizePatch,
  DEFAULT_POLICY,
  SLOW_TRACE_MAX_MS,
  SLOW_TRACE_MIN_MS,
  capPresets,
  DEFAULT_RESOURCES,
  captureError,
  capturePath,
  checkDraft,
  checkPolicy,
  draftOf,
  effectiveRows,
  formatCap,
  formatSize,
  isAppId,
  payloadBounds,
  percentText,
  policyValues,
  runtimeLine,
  samePolicy,
  sdkCapsBelow,
} from "./capture-policy";
import type { CapturePolicy } from "./identity";

const stored = (over: Partial<CapturePolicy> = {}): CapturePolicy => ({
  app_id: "7f1c2a3b-4d5e-4f60-8a9b-0c1d2e3f4a5b",
  app: "shop",
  project: "shop",
  ...DEFAULT_POLICY,
  resources: DEFAULT_RESOURCES,
  updated_at: null,
  updated_by: null,
  ...over,
});

describe("capturePath", () => {
  it("names the app in the query", () => {
    expect(capturePath("shop")).toBe("/project/shop/settings/capture");
    expect(capturePath("shop", "checkout api")).toBe("/project/shop/settings/capture?app=checkout%20api");
  });
});

describe("draft round trip", () => {
  it("shows the rate in percent and the cap as text", () => {
    expect(draftOf({ ...DEFAULT_POLICY, sample_rate: 0.125, max_payload_bytes: 4096 })).toMatchObject({ percent: "12.5", cap: "4096" });
    expect(draftOf(DEFAULT_POLICY)).toMatchObject({ percent: "100", cap: "" });
    expect(percentText(0.0001)).toBe("0.01");
  });

  it("turns a valid draft into the API's body", () => {
    const d = { ...draftOf(DEFAULT_POLICY), percent: " 25 ", cap: "65536", capture_headers: false };
    expect(checkDraft(d)).toEqual({ ok: true, policy: { ...DEFAULT_POLICY, sample_rate: 0.25, capture_headers: false, max_payload_bytes: 65536 } });
    expect(checkDraft({ ...d, percent: "12.34" })).toMatchObject({ ok: true, policy: { sample_rate: 0.1234 } });
    expect(checkDraft({ ...d, percent: "0", cap: "" })).toMatchObject({ ok: true, policy: { sample_rate: 0, max_payload_bytes: null } });
  });

  it("refuses rates and caps the API would refuse", () => {
    const d = draftOf(DEFAULT_POLICY);
    for (const percent of ["", "101", "12.345", "-1", "abc", "1e2"]) {
      const r = checkDraft({ ...d, percent });
      expect(r.ok, percent).toBe(false);
      if (!r.ok) expect(r.errors.percent).toBeTruthy();
    }
    for (const cap of ["0", "1048577", "1.5", "-4", "12kb"]) {
      const r = checkDraft({ ...d, cap });
      expect(r.ok, cap).toBe(false);
      if (!r.ok) expect(r.errors.cap).toBeTruthy();
    }
    expect(checkDraft({ ...d, cap: "1048576" }).ok).toBe(true);
  });

  it("checks the cap against the server's limit", () => {
    const d = draftOf(DEFAULT_POLICY);
    expect(checkDraft({ ...d, cap: "4194304" }, 4_194_304).ok).toBe(true);
    const r = checkDraft({ ...d, cap: "4194305" }, 4_194_304);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.cap).toMatch(/4 MiB/);
  });
});

describe("checkPolicy", () => {
  it("leaves the upper bound to the API, which knows the operator's limit", () => {
    expect(checkPolicy({ ...DEFAULT_POLICY, max_payload_bytes: 4_194_304 }).ok).toBe(true);
  });

  it("accepts what the form sends", () => {
    expect(checkPolicy({ ...DEFAULT_POLICY, sample_rate: 0.5, max_payload_bytes: 10 })).toEqual({ ok: true, policy: { ...DEFAULT_POLICY, sample_rate: 0.5, max_payload_bytes: 10 } });
    expect(checkPolicy({ ...DEFAULT_POLICY, max_payload_bytes: undefined })).toMatchObject({ ok: true, policy: { max_payload_bytes: null } });
  });

  it("refuses anything else", () => {
    for (const bad of [null, "x", { ...DEFAULT_POLICY, enabled: "yes" }, { ...DEFAULT_POLICY, sample_rate: 1.5 }, { ...DEFAULT_POLICY, sample_rate: 0.12345 }, { ...DEFAULT_POLICY, max_payload_bytes: 0 }, { ...DEFAULT_POLICY, max_payload_bytes: 2.5 }, { ...DEFAULT_POLICY, max_payload_bytes: 3_000_000_000 }]) {
      expect(checkPolicy(bad).ok).toBe(false);
    }
  });
});

describe("slow traces", () => {
  it("keeps slow traces at the SDK's own threshold by default", () => {
    expect(DEFAULT_POLICY).toMatchObject({ keep_slow_traces: true, slow_trace_ms: null });
    expect([SLOW_TRACE_MIN_MS, SLOW_TRACE_MAX_MS]).toEqual([1000, 600000]);
    expect(draftOf(DEFAULT_POLICY)).toMatchObject({ keep_slow_traces: true, slowMs: "" });
    expect(draftOf({ ...DEFAULT_POLICY, keep_slow_traces: false, slow_trace_ms: 5000 })).toMatchObject({ keep_slow_traces: false, slowMs: "5000" });
  });

  it("reads a policy from a server older than the fields as kept, with no threshold", () => {
    const old = stored();
    delete old.keep_slow_traces;
    delete old.slow_trace_ms;
    expect(policyValues(old)).toMatchObject({ keep_slow_traces: true, slow_trace_ms: null });
    expect(samePolicy(policyValues(old), DEFAULT_POLICY)).toBe(true);
    const { keep_slow_traces: _k, slow_trace_ms: _m, ...bare } = DEFAULT_POLICY;
    expect(draftOf(bare)).toMatchObject({ keep_slow_traces: true, slowMs: "" });
    expect(samePolicy(bare, DEFAULT_POLICY)).toBe(true);
  });

  it("turns the draft into the API's fields", () => {
    const d = draftOf(DEFAULT_POLICY);
    expect(checkDraft({ ...d, slowMs: " 2500 " })).toMatchObject({ ok: true, policy: { keep_slow_traces: true, slow_trace_ms: 2500 } });
    expect(checkDraft({ ...d, slowMs: "" })).toMatchObject({ ok: true, policy: { keep_slow_traces: true, slow_trace_ms: null } });
    expect(checkDraft({ ...d, keep_slow_traces: false, slowMs: "600000" })).toMatchObject({ ok: true, policy: { keep_slow_traces: false, slow_trace_ms: 600000 } });
    expect(checkDraft({ ...d, slowMs: "1000" }).ok).toBe(true);
  });

  it("refuses thresholds outside 1000 to 600000 ms, with the switch on or off", () => {
    const d = draftOf(DEFAULT_POLICY);
    for (const slowMs of ["0", "999", "600001", "1500.5", "-1000", "2s", "1e4"]) {
      for (const keep_slow_traces of [true, false]) {
        const r = checkDraft({ ...d, keep_slow_traces, slowMs });
        expect(r.ok, slowMs).toBe(false);
        if (!r.ok) expect(r.errors).toEqual({ slowMs: expect.stringMatching(/1000 to 600000 ms/) });
      }
    }
  });

  it("sees a change of either field", () => {
    expect(samePolicy({ ...DEFAULT_POLICY, keep_slow_traces: false }, DEFAULT_POLICY)).toBe(false);
    expect(samePolicy({ ...DEFAULT_POLICY, slow_trace_ms: 2000 }, DEFAULT_POLICY)).toBe(false);
    expect(samePolicy(policyValues(stored({ keep_slow_traces: false, slow_trace_ms: 2000 })), { ...DEFAULT_POLICY, keep_slow_traces: false, slow_trace_ms: 2000 })).toBe(true);
  });

  it("checks what a Server Action received", () => {
    expect(checkPolicy({ ...DEFAULT_POLICY, keep_slow_traces: false, slow_trace_ms: 30000 })).toEqual({ ok: true, policy: { ...DEFAULT_POLICY, keep_slow_traces: false, slow_trace_ms: 30000 } });
    expect(checkPolicy({ ...DEFAULT_POLICY, slow_trace_ms: undefined })).toMatchObject({ ok: true, policy: { keep_slow_traces: true, slow_trace_ms: null } });
    // A caller that names neither field sends neither: the API keeps the stored ones.
    const { keep_slow_traces: _k, slow_trace_ms: _m, ...bare } = DEFAULT_POLICY;
    const r = checkPolicy(bare);
    expect(r).toEqual({ ok: true, policy: bare });
    if (r.ok) expect("keep_slow_traces" in r.policy || "slow_trace_ms" in r.policy).toBe(false);
    for (const bad of [
      { ...DEFAULT_POLICY, keep_slow_traces: "yes" },
      { ...DEFAULT_POLICY, keep_slow_traces: null },
      { ...DEFAULT_POLICY, slow_trace_ms: 999 },
      { ...DEFAULT_POLICY, slow_trace_ms: 600001 },
      { ...DEFAULT_POLICY, slow_trace_ms: 1500.5 },
      { ...DEFAULT_POLICY, slow_trace_ms: "2000" },
    ]) {
      expect(checkPolicy(bad).ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it("names the threshold when values are refused", () => {
    expect(captureError("invalid_request")).toMatch(/slow threshold/);
  });
});

describe("samePolicy and policyValues", () => {
  it("compares only the saveable fields", () => {
    expect(samePolicy(policyValues(stored({ updated_at: "2026-11-01T00:00:00Z" })), DEFAULT_POLICY)).toBe(true);
    expect(samePolicy(policyValues(stored({ sample_rate: 0.5 })), DEFAULT_POLICY)).toBe(false);
  });
});

describe("formatting", () => {
  it("formats rates and caps", () => {
    expect(formatCap(null)).toBe("Default (64 KiB)");
    expect(formatCap(null, 32768)).toBe("Default (32 KiB)");
    expect(formatSize(65536)).toBe("64 KiB");
    expect(formatSize(1048576)).toBe("1 MiB");
    expect(formatSize(1000)).toBe("1,000 bytes");
    expect(formatCap(65536)).toBe("65,536 bytes (64 KiB)");
    expect(formatCap(1048576)).toBe("1,048,576 bytes (1 MiB)");
    expect(formatCap(1000)).toBe("1,000 bytes");
  });

  it("describes the runtime with what was reported", () => {
    expect(runtimeLine({ framework: "fastapi", framework_version: "0.115.0", runtime_version: "Python 3.12.4", sdk_version: "0.6.0" })).toBe("fastapi 0.115.0 · Python 3.12.4 · SDK 0.6.0");
    expect(runtimeLine({ framework: "", framework_version: "", runtime_version: "", sdk_version: "" })).toBe("");
  });
});

describe("effectiveRows", () => {
  it("applies the narrower of the policy and the SDK config", () => {
    const rows = effectiveRows(
      { ...DEFAULT_POLICY, sample_rate: 0.5, capture_request_body: false, max_payload_bytes: 8192 },
      { sample_rate: 0.25, capture_headers: false, capture_request_body: true, capture_response_body: true, max_payload_bytes: 65536 },
    );
    expect(rows.map((r) => [r.label, r.policy, r.sdk, r.effective, r.narrowedBySdk])).toEqual([
      ["Capture", "On", null, "On", false],
      ["Sample rate", "50.0%", "25.0%", "25.0%", true],
      ["Headers", "On", "Off", "Off", true],
      ["Request bodies", "Off", "On", "Off", false],
      ["Response bodies", "On", "On", "On", false],
      ["Body size cap", "8,192 bytes (8 KiB)", "65,536 bytes (64 KiB)", "8,192 bytes (8 KiB)", false],
    ]);
  });

  it("treats a policy without a cap as the server default", () => {
    const row = effectiveRows(DEFAULT_POLICY, { max_payload_bytes: 1048576 }).find((r) => r.label === "Body size cap");
    expect(row).toMatchObject({ policy: "Default (64 KiB)", sdk: "1,048,576 bytes (1 MiB)", effective: "65,536 bytes (64 KiB)", narrowedBySdk: false });
    expect(effectiveRows(DEFAULT_POLICY, {}).find((r) => r.label === "Body size cap")).toMatchObject({ effective: "65,536 bytes (64 KiB)" });
  });

  it("follows the policy for settings the SDK did not report, and the SDK's cap when it is smaller", () => {
    const rows = effectiveRows(DEFAULT_POLICY, { max_payload_bytes: "4096", sample_rate: "lots" });
    expect(rows.find((r) => r.label === "Sample rate")).toMatchObject({ sdk: null, effective: "100.0%" });
    expect(rows.find((r) => r.label === "Headers")).toMatchObject({ sdk: null, effective: "On" });
    expect(rows.find((r) => r.label === "Body size cap")).toMatchObject({ sdk: "4,096 bytes (4 KiB)", effective: "4,096 bytes (4 KiB)", narrowedBySdk: true });
  });

  it("is off everywhere when the policy turns capture off", () => {
    expect(effectiveRows({ ...DEFAULT_POLICY, enabled: false }, {})[0]).toMatchObject({ policy: "Off", effective: "Off" });
  });
});

describe("payload bounds, presets and SDK caps", () => {
  it("reads the server's default and limit, with fallbacks for older servers", () => {
    expect(payloadBounds(null)).toEqual({ fallback: 65536, limit: 1048576 });
    expect(payloadBounds(stored())).toEqual({ fallback: 65536, limit: 1048576 });
    expect(payloadBounds(stored({ default_max_payload_bytes: 32768, max_payload_bytes_limit: 4194304 }))).toEqual({ fallback: 32768, limit: 4194304 });
  });

  it("offers presets up to the limit, plus the limit when it is larger than 1 MiB", () => {
    expect(capPresets(1048576)).toEqual([16384, 65536, 262144, 1048576]);
    expect(capPresets(131072)).toEqual([16384, 65536]);
    expect(capPresets(4194304)).toEqual([16384, 65536, 262144, 1048576, 4194304]);
  });

  it("lists the environments whose SDK caps bodies below the chosen cap", () => {
    const reports = [
      { environment: "production", config: { max_payload_bytes: 65536 } },
      { environment: "staging", config: { max_payload_bytes: 2097152 } },
      { environment: "dev", config: {} },
    ];
    expect(sdkCapsBelow(reports, 1048576, 65536)).toEqual([{ environment: "production", sdkCap: 65536 }]);
    expect(sdkCapsBelow(reports, null, 65536)).toEqual([]);
  });
});

describe("isAppId and captureError", () => {
  it("recognises app ids", () => {
    expect(isAppId("7f1c2a3b-4d5e-4f60-8a9b-0c1d2e3f4a5b")).toBe(true);
    expect(isAppId("shop")).toBe(false);
    expect(isAppId(undefined)).toBe(false);
  });

  it("explains each error code", () => {
    expect(captureError("forbidden")).toBe("Only project admins can change the capture policy.");
    expect(captureError("invalid_request")).toMatch(/sample rate/);
    expect(captureError("not_found")).toMatch(/no longer exists/);
    expect(captureError("unavailable")).toMatch(/couldn’t reach/);
    expect(captureError("weird")).toBe("Something went wrong. Try again in a moment.");
  });
});

describe("request body size", () => {
  const limit = 1_048_576;
  const fallback = 65_536;
  it("names the draft's size: never when off, else small, medium, always or custom by its cap", () => {
    expect(bodySizeOf({ capture_request_body: false, cap: "1024" }, fallback, limit)).toBe("never");
    expect(bodySizeOf({ capture_request_body: true, cap: String(BODY_SMALL) }, fallback, limit)).toBe("small");
    expect(bodySizeOf({ capture_request_body: true, cap: String(BODY_MEDIUM) }, fallback, limit)).toBe("medium");
    expect(bodySizeOf({ capture_request_body: true, cap: String(limit) }, fallback, limit)).toBe("always");
    expect(bodySizeOf({ capture_request_body: true, cap: "" }, fallback, limit)).toBe("custom");
  });
  it("turns a pick into the draft fields", () => {
    expect(bodySizePatch("never", limit)).toEqual({ capture_request_body: false });
    expect(bodySizePatch("small", limit)).toEqual({ capture_request_body: true, cap: "1024" });
    expect(bodySizePatch("always", limit)).toEqual({ capture_request_body: true, cap: String(limit) });
  });
});
