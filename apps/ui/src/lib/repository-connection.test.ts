import { describe, expect, it } from "vitest";
import { canManageRepositories, checkGitHubBaseUrl, checkGitLabBaseUrl, parseGitLabAuthorized, parseInstalled, repositoryError } from "./repository-connection";

describe("parseInstalled", () => {
  it("splits the organization slug off the state and keeps the user authorization code", () => {
    expect(parseInstalled("77", "c0de", "acme.AbC_-123")).toEqual({ org: "acme", installationId: 77, code: "c0de", state: "acme.AbC_-123" });
  });

  it.each([
    ["no installation", undefined, "c", "acme.x"],
    ["zero installation", "0", "c", "acme.x"],
    ["non-numeric installation", "7x", "c", "acme.x"],
    ["no code", "1", undefined, "acme.x"],
    ["empty code", "1", "", "acme.x"],
    ["overlong code", "1", "c".repeat(257), "acme.x"],
    ["no separator", "1", "c", "acmex"],
    ["empty slug", "1", "c", ".x"],
    ["empty sealed part", "1", "c", "acme."],
    ["bad slug", "1", "c", "Acme.x"],
    ["repeated installation", ["1", "2"], "c", "acme.x"],
  ])("refuses %s", (_, id, code, state) => {
    expect(parseInstalled(id, code, state)).toBeNull();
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
  it("says what the error catalogue's UI copy says", () => {
    expect(repositoryError("github_app_not_created")).toBe("This install has no GitHub App yet. An instance admin creates it first.");
    expect(repositoryError("installation_not_found")).toBe("GitHub doesn’t recognise that installation of this install’s GitHub App, or your GitHub account can’t access it.");
    expect(repositoryError("repository_connection_not_found")).toBe("This organization hasn’t connected its repositories yet.");
    expect(repositoryError("repository_connection_broken")).toBe("GitHub or GitLab no longer honours this organization’s connection. Connect again.");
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
