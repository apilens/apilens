import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/identity";

const startRepositoryConnection = vi.fn();
const deleteRepositoryConnection = vi.fn();

vi.mock("@/lib/identity", async (orig) => ({
  ...(await orig<typeof import("@/lib/identity")>()),
  identity: () => ({ startRepositoryConnection, deleteRepositoryConnection }),
}));
vi.mock("@/lib/server-session", async (orig) => {
  const real = await orig<typeof import("@/lib/server-session")>();
  const session = { call: async <T,>(fn: (o: { accessToken: string }) => Promise<T>) => fn({ accessToken: "a" }) };
  return { ...real, withActionSession: async <T,>(fn: (s: typeof session) => Promise<T>) => fn(session) };
});

const { disconnectGitHub, startGitHubConnection } = await import("./github-actions");

beforeEach(() => {
  vi.clearAllMocks();
});

describe("startGitHubConnection", () => {
  it("answers the install link", async () => {
    startRepositoryConnection.mockResolvedValue({ install_url: "https://github.com/apps/apilens/installations/new?state=s" });
    await expect(startGitHubConnection("shop")).resolves.toEqual({ ok: true, url: "https://github.com/apps/apilens/installations/new?state=s" });
    expect(startRepositoryConnection).toHaveBeenCalledWith("shop", { accessToken: "a" });
  });
  it("never sends the browser anywhere but an install link", async () => {
    startRepositoryConnection.mockResolvedValue({ install_url: "https://evil.example.com/" });
    await expect(startGitHubConnection("shop")).resolves.toMatchObject({ ok: false });
  });
  it("explains a server without a GitHub App and refuses bad input", async () => {
    startRepositoryConnection.mockRejectedValue(new ApiError({ status: 409, code: "conflict" }));
    await expect(startGitHubConnection("shop")).resolves.toEqual({ ok: false, error: "GitHub isn’t set up on this server." });
    await expect(startGitHubConnection("Not A Slug")).resolves.toMatchObject({ ok: false });
    expect(startRepositoryConnection).toHaveBeenCalledTimes(1);
  });
});

describe("disconnectGitHub", () => {
  it("deletes the connection as the signed-in user", async () => {
    deleteRepositoryConnection.mockResolvedValue(undefined);
    await expect(disconnectGitHub("shop")).resolves.toEqual({ ok: true });
    expect(deleteRepositoryConnection).toHaveBeenCalledWith("shop", { accessToken: "a" });
  });
  it("explains a refusal", async () => {
    deleteRepositoryConnection.mockRejectedValue(new ApiError({ status: 403, code: "forbidden" }));
    await expect(disconnectGitHub("shop")).resolves.toEqual({ ok: false, error: "Only project admins can connect or disconnect GitHub." });
  });
});
