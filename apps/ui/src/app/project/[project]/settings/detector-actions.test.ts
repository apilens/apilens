import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/identity";

const api = { updateDetector: vi.fn() };

vi.mock("@/lib/identity", async (orig) => ({
  ...(await orig<typeof import("@/lib/identity")>()),
  identity: () => api,
}));
vi.mock("@/lib/server-session", async (orig) => {
  const real = await orig<typeof import("@/lib/server-session")>();
  const session = { call: async <T,>(fn: (o: { accessToken: string }) => Promise<T>) => fn({ accessToken: "a" }) };
  return { ...real, withActionSession: async <T,>(fn: (s: typeof session) => Promise<T>) => fn(session) };
});

const { setDetectorEnabled } = await import("./detector-actions");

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
});
