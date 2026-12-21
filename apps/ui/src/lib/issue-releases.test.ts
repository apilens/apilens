import { describe, expect, it } from "vitest";
import { commitSha, regressionText, releaseHref, releaseLink, releaseOrderNote, resolutionShort, resolutionText, resolveChoiceError, resolveOptions } from "./issue-releases";

const base = { status: "resolved" as const, regressed: false, first_release: "v2.41.0", last_release: "v2.41.1", resolved_in_release: null, resolved_in_commit: null, regressed_in_release: null };

describe("commitSha", () => {
  it("takes 4 to 64 hex digits, any case, trimmed", () => {
    expect(commitSha(" A41C9E2 ")).toBe("a41c9e2");
    expect(commitSha("abc")).toBeNull();
    expect(commitSha("a41c9z2")).toBeNull();
    expect(commitSha("a".repeat(65))).toBeNull();
  });
});

describe("releaseLink", () => {
  it("links a version that is still a release of the app", () => {
    expect(releaseLink("shop", { release_ids: { "v2.41.1": "r1" } }, "v2.41.1")).toEqual({ version: "v2.41.1", href: releaseHref("shop", "r1") });
    expect(releaseHref("shop", "r1")).toBe("/project/shop/releases/r1");
  });
  it("names a version without a release row, and nothing without a version", () => {
    expect(releaseLink("shop", { release_ids: {} }, "v1")).toEqual({ version: "v1", href: null });
    expect(releaseLink("shop", {}, null)).toBeNull();
  });
});

describe("resolveOptions and releaseOrderNote", () => {
  it("offers the four resolutions, current release only when there is one", () => {
    expect(resolveOptions("v2.41.1").map((o) => o.label)).toEqual(["Resolve now", "In next release", "In current release v2.41.1", "In a commit…"]);
    expect(resolveOptions(null)[2]).toEqual({ resolution: "in_release", label: "In current release", disabled: true });
  });
  it("says what next release means in the project's order", () => {
    expect(releaseOrderNote("time", "v2.41.1")).toBe('"Next release" is the one after v2.41.1 by time. Change the order in Project settings › Releases.');
    expect(releaseOrderNote("semver", "v2.41.1")).toContain("by version number");
    expect(releaseOrderNote(undefined, null)).toContain("no releases yet");
  });
});

describe("resolutionText", () => {
  it("says how a resolved issue was resolved", () => {
    expect(resolutionText({ ...base, resolution: "next_release", resolved_in_release: "v2.41.1" })).toBe("Resolved in next release (after v2.41.1)");
    expect(resolutionText({ ...base, resolution: "next_release" })).toBe("Resolved in next release");
    expect(resolutionText({ ...base, resolution: "in_release", resolved_in_release: "v2.41.1" })).toBe("Resolved in v2.41.1");
    expect(resolutionText({ ...base, resolution: "in_commit", resolved_in_commit: "a41c9e2d0c", resolved_in_release: "v2.42.0" })).toBe("Resolved in commit a41c9e2 (shipped in v2.42.0)");
    expect(resolutionText({ ...base, resolution: "in_commit", resolved_in_commit: "a41c9e2" })).toBe("Resolved in commit a41c9e2, waiting for a release with it");
  });
  it("says nothing for a plain or no resolution", () => {
    expect(resolutionText({ ...base, resolution: "now" })).toBeNull();
    expect(resolutionText({ ...base, resolution: undefined })).toBeNull();
    expect(resolutionText({ ...base, status: "unresolved", resolution: "in_release", resolved_in_release: "v1" })).toBeNull();
  });
  it("shortens it for the list", () => {
    expect(resolutionShort({ ...base, resolution: "in_release", resolved_in_release: "v2.41.1" })).toBe("In v2.41.1");
    expect(resolutionShort({ ...base, resolution: "next_release", resolved_in_release: "v2.41.1" })).toBe("Next release after v2.41.1");
    expect(resolutionShort({ ...base, resolution: "in_commit", resolved_in_commit: "a41c9e2d0c" })).toBe("In commit a41c9e2");
    expect(resolutionShort({ ...base, resolution: "now" })).toBeNull();
  });
});

describe("regressionText", () => {
  it("names the release that brought an issue back", () => {
    expect(regressionText({ ...base, status: "unresolved", regressed: true, regressed_in_release: "v2.42.0" })).toBe("Regressed in v2.42.0");
    expect(regressionText({ ...base, status: "unresolved", regressed: true })).toBeNull();
    expect(regressionText({ ...base, status: "unresolved", regressed: false, regressed_in_release: "v2.42.0" })).toBeNull();
  });
});

describe("resolveChoiceError", () => {
  it("checks a choice before it is sent", () => {
    expect(resolveChoiceError({ resolution: "now" })).toBeNull();
    expect(resolveChoiceError({ resolution: "in_release", release: "v2.41.1" })).toBeNull();
    expect(resolveChoiceError({ resolution: "in_commit", commit: "a41c9e2" })).toBeNull();
    expect(resolveChoiceError({ resolution: "in_commit", commit: "nope" })).toBe("Enter a commit sha: 4 to 64 hex digits.");
    expect(resolveChoiceError({ resolution: "now", release: "v1" })).toBe("Pick a release of this app.");
    expect(resolveChoiceError({ resolution: "later" as "now" })).toBe("Pick how to resolve the issue.");
  });
});
