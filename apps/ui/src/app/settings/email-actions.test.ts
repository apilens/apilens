import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/identity";

const updateMe = vi.fn();
const revalidatePath = vi.fn();

vi.mock("next/cache", () => ({ revalidatePath: (...a: unknown[]) => revalidatePath(...a) }));
vi.mock("@/lib/identity", async (orig) => ({
  ...(await orig<typeof import("@/lib/identity")>()),
  identity: () => ({ updateMe }),
}));
vi.mock("@/lib/server-session", async (orig) => {
  const real = await orig<typeof import("@/lib/server-session")>();
  const session = { call: async <T,>(fn: (o: { accessToken: string }) => Promise<T>) => fn({ accessToken: "a" }) };
  return { ...real, withActionSession: async <T,>(fn: (s: typeof session) => Promise<T>) => fn(session) };
});

const { saveEmailPreferences } = await import("./email-actions");
const { emailPreferences } = await import("@/lib/email-preferences");

beforeEach(() => vi.clearAllMocks());

describe("emailPreferences", () => {
  it("treats a missing preference as on", () => {
    expect(emailPreferences(undefined)).toEqual({ security_emails: true, team_emails: true });
    expect(emailPreferences({ team_emails: false })).toEqual({ security_emails: true, team_emails: false });
  });
});

describe("saveEmailPreferences (Account settings → Emails)", () => {
  it("saves both preferences and answers the stored ones", async () => {
    updateMe.mockResolvedValue({ id: "u1", email: "you@example.com", preferences: { security_emails: false } });
    await expect(saveEmailPreferences({ security_emails: false, team_emails: true })).resolves.toEqual({
      ok: true,
      saved: { security_emails: false, team_emails: true },
    });
    expect(updateMe).toHaveBeenCalledWith({ preferences: { security_emails: false, team_emails: true } }, { accessToken: "a" });
    expect(revalidatePath).toHaveBeenCalledWith("/settings/preferences");
  });

  it("refuses anything but two booleans without calling the API", async () => {
    for (const bad of [null, {}, { security_emails: "no", team_emails: true }, { security_emails: true }]) {
      await expect(saveEmailPreferences(bad as never)).resolves.toMatchObject({ ok: false, code: "invalid_request" });
    }
    expect(updateMe).not.toHaveBeenCalled();
  });

  it("answers a sentence when the API refuses", async () => {
    updateMe.mockRejectedValue(new ApiError({ status: 400, code: "invalid_request" }));
    const result = await saveEmailPreferences({ security_emails: true, team_emails: false });
    expect(result).toMatchObject({ ok: false, code: "invalid_request" });
    if (!result.ok) expect(result.error.length).toBeGreaterThan(0);
  });
});
