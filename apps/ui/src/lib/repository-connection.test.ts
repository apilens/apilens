import { describe, expect, it } from "vitest";
import { canManageRepositories, checkGitHubBaseUrl, checkGitLabBaseUrl, parseGitLabAuthorized, parseInstalled, repositoryError } from "./repository-connection";

describe("parseInstalled", () => {
  it("splits the organization slug off the state", () => {
    expect(parseInstalled("77", "acme.AbC_-123")).toEqual({ org: "acme", installationId: 77, state: "acme.AbC_-123" });
  });

  it.each([
    ["no installation", undefined, "acme.x"],
    ["zero installation", "0", "acme.x"],
    ["non-numeric installation", "7x", "acme.x"],
    ["no separator", "1", "acmex"],
    ["empty slug", "1", ".x"],
    ["empty sealed part", "1", "acme."],
    ["bad slug", "1", "Acme.x"],
    ["repeated installation", ["1", "2"], "acme.x"],
  ])("refuses %s", (_, id, state) => {
    expect(parseInstalled(id, state)).toBeNull();
  });
});

describe("checkGitHubBaseUrl", () => {
  it("accepts github.com and an Enterprise Server origin", () => {
    expect(checkGitHubBaseUrl("https://github.com/")).toEqual({ ok: true, url: "https://github.com" });
    expect(checkGitHubBaseUrl(" https://git.corp.example:8443 ")).toEqual({ ok: true, url: "https://git.corp.example:8443" });
  });

  it("accepts plain http only on a loopback host", () => {
    expect(checkGitHubBaseUrl("http://localhost:3000")).toEqual({ ok: true, url: "http://localhost:3000" });
    expect(checkGitHubBaseUrl("http://git.corp.example").ok).toBe(false);
  });

  it.each(["github.com", "https://github.com/acme", "https://github.com?x=1", "https://user@github.com", "ftp://github.com"])("refuses %s", (raw) => {
    expect(checkGitHubBaseUrl(raw).ok).toBe(false);
  });
});

describe("repositoryError", () => {
  it("names the setup gap in the sentence the spec gives", () => {
    expect(repositoryError("github_app_not_created")).toMatch(/GitHub App not created/);
  });

  it("falls back for unknown codes", () => {
    expect(repositoryError("nope")).toBe("Something went wrong. Try again in a moment.");
  });
});

describe("canManageRepositories", () => {
  it("is for owners and admins", () => {
    expect(["owner", "admin", "member", "viewer"].map((r) => canManageRepositories(r as never))).toEqual([true, true, false, false]);
  });
});

describe("parseGitLabAuthorized", () => {
  it("splits the organization slug off the state", () => {
    expect(parseGitLabAuthorized("c0de", "acme.AbC_-123")).toEqual({ org: "acme", code: "c0de", state: "acme.AbC_-123" });
  });

  it.each([
    ["no code", undefined, "acme.x"],
    ["empty code", "", "acme.x"],
    ["repeated code", ["a", "b"], "acme.x"],
    ["no separator", "c", "acmex"],
    ["bad slug", "c", "Acme.x"],
    ["empty sealed part", "c", "acme."],
  ])("refuses %s", (_, code, state) => {
    expect(parseGitLabAuthorized(code, state)).toBeNull();
  });
});

describe("checkGitLabBaseUrl", () => {
  it("accepts gitlab.com and a self-managed origin", () => {
    expect(checkGitLabBaseUrl("https://gitlab.com/")).toEqual({ ok: true, url: "https://gitlab.com" });
    expect(checkGitLabBaseUrl("https://git.corp.example")).toEqual({ ok: true, url: "https://git.corp.example" });
  });

  it("refuses a path or plain http", () => {
    expect(checkGitLabBaseUrl("https://gitlab.com/acme").ok).toBe(false);
    expect(checkGitLabBaseUrl("http://gitlab.corp.example").ok).toBe(false);
  });
});
