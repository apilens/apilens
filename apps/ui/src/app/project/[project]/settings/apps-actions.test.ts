import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/identity";

const api = {
  renameApp: vi.fn(),
  deleteApp: vi.fn(),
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

const { renameApp, removeApp } = await import("./apps-actions");

const ID = "6f1c2d3e-4a5b-4c6d-8e7f-001122334455";
const O = { accessToken: "a" };

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
});

describe("renameApp", () => {
  it("renames to the trimmed name and answers it", async () => {
    await expect(renameApp("shop", ID, "  Checkout API ")).resolves.toEqual({ ok: true, name: "Checkout API" });
    expect(api.renameApp).toHaveBeenCalledWith("shop", ID, "Checkout API", O);
  });

  it("refuses an empty or long name, a bad id or project without calling the API", async () => {
    await expect(renameApp("shop", ID, "   ")).resolves.toEqual({ ok: false, error: "Enter a name.", code: "invalid_request" });
    await expect(renameApp("shop", ID, "x".repeat(101))).resolves.toMatchObject({ ok: false, code: "invalid_request" });
    await expect(renameApp("shop", ID, 7)).resolves.toMatchObject({ ok: false, code: "invalid_request" });
    await expect(renameApp("shop", "not-a-uuid", "Shop")).resolves.toMatchObject({ ok: false, code: "not_found" });
    await expect(renameApp("Not A Slug", ID, "Shop")).resolves.toMatchObject({ ok: false, code: "not_found" });
    expect(api.renameApp).not.toHaveBeenCalled();
  });

  it("turns an API refusal into a sentence", async () => {
    api.renameApp.mockRejectedValue(new ApiError({ status: 403, code: "forbidden" }));
    await expect(renameApp("shop", ID, "Shop")).resolves.toEqual({
      ok: false,
      code: "forbidden",
      error: "You don’t have permission to manage this project’s apps. Ask a project admin.",
    });
  });
});

describe("removeApp", () => {
  it("deletes the app", async () => {
    await expect(removeApp("shop", ID)).resolves.toEqual({ ok: true });
    expect(api.deleteApp).toHaveBeenCalledWith("shop", ID, O);
  });

  it("passes on the API's detail, e.g. for the default app", async () => {
    const detail = "The default app receives records that name no app; it cannot be archived, merged or deleted.";
    api.deleteApp.mockRejectedValue(new ApiError({ status: 400, code: "invalid_request", problem: { detail } }));
    await expect(removeApp("shop", ID)).resolves.toEqual({ ok: false, code: "invalid_request", error: detail });
  });

  it("refuses a bad id without calling the API", async () => {
    await expect(removeApp("shop", "../x")).resolves.toMatchObject({ ok: false, code: "not_found" });
    expect(api.deleteApp).not.toHaveBeenCalled();
  });
});
