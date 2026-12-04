import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/identity";

const api = { respondToIncident: vi.fn(), assignIncident: vi.fn(), commentOnIncident: vi.fn(), editIncidentTitle: vi.fn(), setIncidentCause: vi.fn() };

vi.mock("@/lib/identity", async (orig) => ({ ...(await orig<typeof import("@/lib/identity")>()), identity: () => api }));
vi.mock("@/lib/server-session", async (orig) => {
  const real = await orig<typeof import("@/lib/server-session")>();
  const session = { call: async <T,>(fn: (o: { accessToken: string }) => Promise<T>) => fn({ accessToken: "a" }) };
  return { ...real, withActionSession: async <T,>(fn: (s: typeof session) => Promise<T>) => fn(session) };
});

const { assignIncident, commentOnIncident, editIncidentTitle, respondToIncident, setIncidentCause } = await import("./actions");

const A = { accessToken: "a" };
const USER = "11111111-2222-3333-4444-555555555555";

beforeEach(() => vi.clearAllMocks());

describe("incident actions", () => {
  it("acknowledges, resolves and reopens through the API", async () => {
    api.respondToIncident.mockResolvedValue({});
    await expect(respondToIncident("shop", 3, "acknowledge")).resolves.toEqual({ ok: true });
    expect(api.respondToIncident).toHaveBeenCalledWith("shop", 3, "acknowledge", A);
    await respondToIncident("shop", 3, "resolve");
    await respondToIncident("shop", 3, "reopen");
    expect(api.respondToIncident.mock.calls.map((c) => c[2])).toEqual(["acknowledge", "resolve", "reopen"]);
  });

  it("refuses an action it does not know without calling the API", async () => {
    expect((await respondToIncident("shop", 3, "delete")).ok).toBe(false);
    expect((await respondToIncident("shop", 0, "resolve")).ok).toBe(false);
    expect((await respondToIncident("not a slug!", 3, "resolve")).ok).toBe(false);
    expect(api.respondToIncident).not.toHaveBeenCalled();
  });

  it("sets the Cause to an Issue and refuses anything that is not an Issue id", async () => {
    api.setIncidentCause.mockResolvedValue({});
    const issue = "0a1b2c3d-0000-4000-8000-000000000003";
    await expect(setIncidentCause("shop", 3, issue)).resolves.toEqual({ ok: true });
    expect(api.setIncidentCause).toHaveBeenCalledWith("shop", 3, issue, A);
    expect((await setIncidentCause("shop", 3, "disk full")).ok).toBe(false);
    expect((await setIncidentCause("shop", 3, null)).ok).toBe(false);
    expect(api.setIncidentCause).toHaveBeenCalledTimes(1);
  });

  it("says a changed incident needs a reload", async () => {
    api.respondToIncident.mockRejectedValue(new ApiError({ status: 409, code: "conflict", message: "x" }));
    const result = await respondToIncident("shop", 3, "acknowledge");
    expect(result).toEqual({ ok: false, error: expect.stringContaining("Reload the page") });
  });

  it("assigns a member or nobody, and refuses anything else", async () => {
    api.assignIncident.mockResolvedValue({});
    await assignIncident("shop", 3, USER);
    await assignIncident("shop", 3, null);
    expect(api.assignIncident.mock.calls.map((c) => c[2])).toEqual([USER, null]);
    expect((await assignIncident("shop", 3, "someone")).ok).toBe(false);
    expect(api.assignIncident).toHaveBeenCalledTimes(2);
  });

  it("trims comments and titles and refuses blank ones", async () => {
    api.commentOnIncident.mockResolvedValue({});
    api.editIncidentTitle.mockResolvedValue({});
    await commentOnIncident("shop", 3, "  rolling back  ");
    await editIncidentTitle("shop", 3, " Checkout is down ");
    expect(api.commentOnIncident).toHaveBeenCalledWith("shop", 3, "rolling back", A);
    expect(api.editIncidentTitle).toHaveBeenCalledWith("shop", 3, "Checkout is down", A);
    expect((await commentOnIncident("shop", 3, "  ")).ok).toBe(false);
    expect((await editIncidentTitle("shop", 3, "")).ok).toBe(false);
  });
});
