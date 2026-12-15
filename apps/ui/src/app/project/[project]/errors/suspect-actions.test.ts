import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/identity";

const dismissSuspect = vi.fn();

vi.mock("@/lib/identity", async (orig) => ({
  ...(await orig<typeof import("@/lib/identity")>()),
  identity: () => ({ dismissSuspect }),
}));
vi.mock("@/lib/server-session", async (orig) => {
  const real = await orig<typeof import("@/lib/server-session")>();
  const session = { call: async <T,>(fn: (o: { accessToken: string }) => Promise<T>) => fn({ accessToken: "a" }) };
  return { ...real, withActionSession: async <T,>(fn: (s: typeof session) => Promise<T>) => fn(session) };
});

const action = (await import("./suspect-actions")).dismissSuspect;
const issue = "0b8f8a8e-3f7c-4c2e-9d55-1a2b3c4d5e6f";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("dismissSuspect", () => {
  it("dismisses the commit shown", async () => {
    dismissSuspect.mockResolvedValue({ sha: "a41c9e2d0c" });
    await expect(action("shop", issue, "a41c9e2d0c")).resolves.toEqual({ ok: true });
    expect(dismissSuspect).toHaveBeenCalledWith("shop", issue, "a41c9e2d0c", { accessToken: "a" });
  });
  it("refuses bad input without calling the API", async () => {
    await expect(action("shop", "nope", "a41c9e2")).resolves.toMatchObject({ ok: false });
    await expect(action("shop", issue, "not-a-sha")).resolves.toMatchObject({ ok: false });
    expect(dismissSuspect).not.toHaveBeenCalled();
  });
  it("says when the suspect changed", async () => {
    dismissSuspect.mockRejectedValue(new ApiError({ status: 409, code: "conflict" }));
    await expect(action("shop", issue, "a41c9e2d0c")).resolves.toEqual({ ok: false, error: "The suspect changed. Reload the page." });
  });
});
