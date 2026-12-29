import { describe, expect, it } from "vitest";
import { githubCommitUrl, githubReleaseUrl, githubRepo, githubUrlOf, looksLikeSha } from "./github-links";

const acme = { owner: "acme", repo: "shop" };

describe("githubRepo", () => {
  it("reads https links, with or without .git or a trailing slash", () => {
    expect(githubRepo("https://github.com/acme/shop")).toEqual(acme);
    expect(githubRepo("https://github.com/acme/shop.git")).toEqual(acme);
    expect(githubRepo("https://github.com/acme/shop/")).toEqual(acme);
    expect(githubRepo("  https://www.github.com/acme/shop.git  ")).toEqual(acme);
    expect(githubRepo("https://GitHub.com/Acme/Shop")).toEqual({ owner: "Acme", repo: "Shop" });
    expect(githubRepo("https://github.com/acme/shop.github.io")).toEqual({ owner: "acme", repo: "shop.github.io" });
  });

  it("reads ssh links", () => {
    expect(githubRepo("git@github.com:acme/shop.git")).toEqual(acme);
    expect(githubRepo("git@github.com:acme/shop")).toEqual(acme);
    expect(githubRepo("ssh://git@github.com/acme/shop.git")).toEqual(acme);
  });

  it("is null for other hosts, deeper paths and nothing", () => {
    expect(githubRepo("https://gitlab.com/acme/shop")).toBeNull();
    expect(githubRepo("https://bitbucket.org/acme/shop")).toBeNull();
    expect(githubRepo("https://github.example.com/acme/shop")).toBeNull();
    expect(githubRepo("https://notgithub.com/acme/shop")).toBeNull();
    expect(githubRepo("https://github.com/acme")).toBeNull();
    expect(githubRepo("https://github.com/acme/shop/tree/main")).toBeNull();
    expect(githubRepo("https://github.com/acme/shop?tab=readme")).toBeNull();
    expect(githubRepo("https://github.com/acme/..")).toBeNull();
    expect(githubRepo("")).toBeNull();
    expect(githubRepo(null)).toBeNull();
    expect(githubRepo(undefined)).toBeNull();
  });
});

describe("looksLikeSha", () => {
  it("is 7 to 40 hex digits", () => {
    expect(looksLikeSha("4bf92f3")).toBe(true);
    expect(looksLikeSha("4BF92F3A")).toBe(true);
    expect(looksLikeSha("a".repeat(40))).toBe(true);
    expect(looksLikeSha("4bf92f")).toBe(false);
    expect(looksLikeSha("a".repeat(41))).toBe(false);
    expect(looksLikeSha("v2.3.1")).toBe(false);
    expect(looksLikeSha("deadbeefz")).toBe(false);
    expect(looksLikeSha("")).toBe(false);
    expect(looksLikeSha(undefined)).toBe(false);
  });
});

describe("GitHub links", () => {
  it("links a commit", () => {
    expect(githubCommitUrl(acme, "4bf92f3")).toBe("https://github.com/acme/shop/commit/4bf92f3");
    expect(githubUrlOf(acme, "commit", "4bf92f3a1")).toBe("https://github.com/acme/shop/commit/4bf92f3a1");
  });

  it("links a release to its tag, or to the commit when it is a sha", () => {
    expect(githubReleaseUrl(acme, "v2.3.1")).toBe("https://github.com/acme/shop/releases/tag/v2.3.1");
    expect(githubReleaseUrl(acme, "4bf92f3")).toBe("https://github.com/acme/shop/commit/4bf92f3");
    expect(githubReleaseUrl(acme, "api@1.0.0+build 7")).toBe("https://github.com/acme/shop/releases/tag/api%401.0.0%2Bbuild%207");
    expect(githubReleaseUrl(acme, "release/2026-12")).toBe("https://github.com/acme/shop/releases/tag/release%2F2026-12");
    expect(githubUrlOf(acme, "release", "v1")).toBe("https://github.com/acme/shop/releases/tag/v1");
  });

  it("is null without a GitHub repository or a value", () => {
    const none = githubRepo("https://gitlab.com/acme/shop");
    expect(githubCommitUrl(none, "4bf92f3")).toBeNull();
    expect(githubReleaseUrl(none, "v2.3.1")).toBeNull();
    expect(githubCommitUrl(acme, "")).toBeNull();
    expect(githubReleaseUrl(acme, "  ")).toBeNull();
    expect(githubReleaseUrl(acme, undefined)).toBeNull();
  });
});
