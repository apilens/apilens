import { describe, expect, it } from "vitest";
import { callbackNotice, connectionError, connectionSummary, isInstallUrl } from "./github-connection";

describe("connectionSummary", () => {
  it("says the server has no GitHub App", () => {
    expect(connectionSummary({ configured: false, connection: null })).toMatch(/isn’t set up on this server/);
  });
  it("says who it is connected as", () => {
    const connection = { provider: "github" as const, owner: "acme", repo: "shop", installation_id: 7, connected_at: "2026-12-14T00:00:00Z", connected_by: "Ada" };
    expect(connectionSummary({ configured: true, connection })).toMatch(/^Connected as acme · acme\/shop\./);
  });
  it("offers it when not connected", () => {
    expect(connectionSummary({ configured: true, connection: null })).toMatch(/^Optional\./);
  });
});

describe("callbackNotice", () => {
  it("maps each callback result", () => {
    expect(callbackNotice("connected")).toEqual({ tone: "ok", text: "GitHub connected." });
    for (const r of ["not_allowed", "no_repository", "invalid_state", "failed", "not_configured"]) {
      expect(callbackNotice(r)?.tone).toBe("err");
    }
    expect(callbackNotice(["connected", "x"])?.tone).toBe("ok");
  });
  it("ignores anything else", () => {
    expect(callbackNotice(undefined)).toBeNull();
    expect(callbackNotice("<script>")).toBeNull();
  });
});

describe("connectionError", () => {
  it("explains refusals", () => {
    expect(connectionError("forbidden")).toMatch(/project admins/);
    expect(connectionError("conflict")).toMatch(/isn’t set up/);
    expect(connectionError(undefined)).toMatch(/Try again/);
  });
});

describe("isInstallUrl", () => {
  it("accepts only an App install link", () => {
    expect(isInstallUrl("https://github.com/apps/apilens/installations/new?state=abc")).toBe(true);
    expect(isInstallUrl("https://evil.example.com/login")).toBe(false);
    expect(isInstallUrl("javascript:alert(1)")).toBe(false);
    expect(isInstallUrl(42)).toBe(false);
  });
});
