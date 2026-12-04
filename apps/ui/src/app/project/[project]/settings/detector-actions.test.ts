import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/identity";

const api = { updateDetector: vi.fn(), updateDetectorApp: vi.fn(), createDetectorExclusion: vi.fn(), deleteDetectorExclusion: vi.fn(), createMute: vi.fn(), deleteMute: vi.fn() };

vi.mock("@/lib/identity", async (orig) => ({
  ...(await orig<typeof import("@/lib/identity")>()),
  identity: () => api,
}));
vi.mock("@/lib/server-session", async (orig) => {
  const real = await orig<typeof import("@/lib/server-session")>();
  const session = { call: async <T,>(fn: (o: { accessToken: string }) => Promise<T>) => fn({ accessToken: "a" }) };
  return { ...real, withActionSession: async <T,>(fn: (s: typeof session) => Promise<T>) => fn(session) };
});

const { setDetectorEnabled, setDetectorSensitivity, setDetectorAppOverride, addDetectorExclusion, removeDetectorExclusion, addMute, liftMute } = await import("./detector-actions");

const APP = "0190a1b2-0000-7000-8000-000000000001";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("detector actions", () => {
  it("turns a Detector off", async () => {
    api.updateDetector.mockResolvedValue({});
    await expect(setDetectorEnabled("shop", "error_burn", false)).resolves.toEqual({ ok: true });
    expect(api.updateDetector).toHaveBeenCalledWith("shop", "error_burn", { enabled: false }, { accessToken: "a" });
  });

  it("refuses an unknown Detector or a non-boolean without calling the API", async () => {
    await expect(setDetectorEnabled("shop", "made_up", true)).resolves.toMatchObject({ ok: false, code: "not_found" });
    await expect(setDetectorEnabled("shop", "error_burn", "yes")).resolves.toMatchObject({ ok: false });
    expect(api.updateDetector).not.toHaveBeenCalled();
  });

  it("says why an editor cannot change it", async () => {
    api.updateDetector.mockRejectedValue(new ApiError({ status: 403, code: "forbidden", problem: { status: 403 } }));
    await expect(setDetectorEnabled("shop", "error_burn", true)).resolves.toEqual({
      ok: false,
      error: "Only project admins can change alerts. Ask a project admin.",
      code: "forbidden",
    });
  });

  it("sets a Sensitivity and refuses an unknown one", async () => {
    api.updateDetector.mockResolvedValue({});
    await expect(setDetectorSensitivity("shop", "client_error_burst", "high")).resolves.toEqual({ ok: true });
    expect(api.updateDetector).toHaveBeenCalledWith("shop", "client_error_burst", { sensitivity: "high" }, { accessToken: "a" });
    await expect(setDetectorSensitivity("shop", "client_error_burst", "extreme")).resolves.toMatchObject({ ok: false });
    expect(api.updateDetector).toHaveBeenCalledTimes(1);
  });

  it("overrides an app, following the project where asked", async () => {
    api.updateDetectorApp.mockResolvedValue({});
    await expect(setDetectorAppOverride("shop", "client_error_burst", APP, "follow", "low")).resolves.toEqual({ ok: true });
    expect(api.updateDetectorApp).toHaveBeenCalledWith("shop", "client_error_burst", APP, { enabled: null, sensitivity: "low" }, { accessToken: "a" });
    await expect(setDetectorAppOverride("shop", "client_error_burst", "not-an-id", "on", "low")).resolves.toMatchObject({ ok: false });
    await expect(setDetectorAppOverride("shop", "client_error_burst", APP, "maybe", "low")).resolves.toMatchObject({ ok: false });
    expect(api.updateDetectorApp).toHaveBeenCalledTimes(1);
  });

  it("adds and removes an Exclusion", async () => {
    api.createDetectorExclusion.mockResolvedValue({});
    api.deleteDetectorExclusion.mockResolvedValue(undefined);
    await expect(addDetectorExclusion("shop", "error_burn", "endpoint", "", " GET /orders/{id} ")).resolves.toEqual({ ok: true });
    expect(api.createDetectorExclusion).toHaveBeenCalledWith("shop", "error_burn", { kind: "endpoint", value: "GET /orders/{id}" }, { accessToken: "a" });
    await expect(addDetectorExclusion("shop", "error_burn", "app", APP, "")).resolves.toEqual({ ok: true });
    expect(api.createDetectorExclusion).toHaveBeenLastCalledWith("shop", "error_burn", { kind: "app", app_id: APP }, { accessToken: "a" });
    await expect(removeDetectorExclusion("shop", APP)).resolves.toEqual({ ok: true });
    await expect(addDetectorExclusion("shop", "error_burn", "pattern", "", "x")).resolves.toMatchObject({ ok: false });
  });

  it("mutes a Detector for a while, or a rule for a window, and lifts a Mute", async () => {
    api.createMute.mockResolvedValue({});
    api.deleteMute.mockResolvedValue(undefined);
    await expect(addMute("shop", "detector:error_burn", APP, "GET /orders", 60, "", "")).resolves.toEqual({ ok: true });
    expect(api.createMute).toHaveBeenLastCalledWith("shop", { detector: "error_burn", app_id: APP, endpoint: "GET /orders", duration_minutes: 60 }, { accessToken: "a" });
    await expect(addMute("shop", `rule:${APP}`, "", "", 0, "2026-12-05T10:00:00Z", "2026-12-05T12:00:00Z")).resolves.toEqual({ ok: true });
    expect(api.createMute).toHaveBeenLastCalledWith("shop", { rule_id: APP, starts_at: "2026-12-05T10:00:00.000Z", ends_at: "2026-12-05T12:00:00.000Z" }, { accessToken: "a" });
    await expect(addMute("shop", "detector:made_up", "", "", 60, "", "")).resolves.toMatchObject({ ok: false });
    await expect(addMute("shop", "detector:error_burn", "", "", 0, "", "")).resolves.toMatchObject({ ok: false });
    expect(api.createMute).toHaveBeenCalledTimes(2);
    await expect(liftMute("shop", APP)).resolves.toEqual({ ok: true });
  });
});
