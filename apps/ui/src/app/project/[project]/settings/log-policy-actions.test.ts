import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/identity";

const putLogPolicy = vi.fn();

vi.mock("@/lib/identity", async (orig) => ({
  ...(await orig<typeof import("@/lib/identity")>()),
  identity: () => ({ putLogPolicy }),
}));
vi.mock("@/lib/server-session", async (orig) => {
  const real = await orig<typeof import("@/lib/server-session")>();
  const session = { call: async <T,>(fn: (o: { accessToken: string }) => Promise<T>) => fn({ accessToken: "a" }) };
  return { ...real, withActionSession: async <T,>(fn: (s: typeof session) => Promise<T>) => fn(session) };
});

const { saveLogPolicy } = await import("./log-policy-actions");

const APP = "7f1c2a3b-4d5e-4f60-8a9b-0c1d2e3f4a5b";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("saveLogPolicy", () => {
  it("puts the checked policy as the signed-in user", async () => {
    const saved = { app_id: APP, app: "shop", project: "shop", min_level: "WARNING", drops: [], updated_at: "2026-11-05T10:00:00Z", updated_by: "u1" };
    putLogPolicy.mockResolvedValue(saved);
    await expect(saveLogPolicy("shop", APP, { min_level: "WARNING" })).resolves.toEqual({ ok: true, policy: saved });
    expect(putLogPolicy).toHaveBeenCalledWith(APP, { min_level: "WARNING" }, { accessToken: "a" });
  });

  it("puts the drop rules and refuses a rule scoped to ERROR", async () => {
    const drops = [{ kind: "logger", pattern: "urllib3" }];
    putLogPolicy.mockResolvedValue({ app_id: APP, drops });
    await saveLogPolicy("shop", APP, { min_level: "", drops });
    expect(putLogPolicy).toHaveBeenCalledWith(APP, { min_level: "", drops }, { accessToken: "a" });
    putLogPolicy.mockClear();
    await expect(saveLogPolicy("shop", APP, { min_level: "", drops: [{ kind: "logger", pattern: "x", max_level: "ERROR" }] })).resolves.toMatchObject({ ok: false, code: "invalid_request" });
    expect(putLogPolicy).not.toHaveBeenCalled();
  });

  it("refuses CRITICAL and bad ids without calling the API", async () => {
    await expect(saveLogPolicy("shop", APP, { min_level: "CRITICAL" })).resolves.toMatchObject({ ok: false, code: "invalid_request" });
    await expect(saveLogPolicy("Not A Slug", APP, { min_level: "INFO" })).resolves.toMatchObject({ ok: false, code: "not_found" });
    await expect(saveLogPolicy("shop", "shop", { min_level: "INFO" })).resolves.toMatchObject({ ok: false, code: "not_found" });
    expect(putLogPolicy).not.toHaveBeenCalled();
  });

  it("answers a sentence for API errors", async () => {
    putLogPolicy.mockImplementation(async () => {
      throw new ApiError({ status: 403, code: "forbidden" });
    });
    await expect(saveLogPolicy("shop", APP, { min_level: "INFO" })).resolves.toEqual({ ok: false, error: "Only project admins can change the log policy.", code: "forbidden" });
  });
});
