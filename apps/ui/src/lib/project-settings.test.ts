import { describe, expect, it } from "vitest";
import { PROJECT_SECTIONS, movedSection, projectSection, projectSectionHref, projectSectionTitle } from "./project-settings";

describe("PROJECT_SECTIONS", () => {
  it("lists the sections in order and grouped", () => {
    expect(PROJECT_SECTIONS.map((s) => `${s.group}: ${s.label}`)).toEqual([
      "Project: General",
      "Project: Apps",
      "Project: Environments",
      "Project: SDK setup",
      "Project: Stats",
      "Processing: Capture",
      "Processing: Inbound filters",
      "Processing: Security & Privacy",
    ]);
  });

  it("has unique slugs and no API keys (they move to Access)", () => {
    const slugs = PROJECT_SECTIONS.map((s) => s.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    expect(slugs).not.toContain("keys");
  });

  it("never lists a section that moved", () => {
    for (const s of PROJECT_SECTIONS) expect(movedSection([s.slug])).toBeUndefined();
  });
});

describe("projectSection", () => {
  it("opens General at /settings", () => {
    expect(projectSection(undefined)?.label).toBe("General");
    expect(projectSection([])?.label).toBe("General");
  });

  it("resolves sections by slug", () => {
    expect(projectSection(["stats"])?.label).toBe("Stats");
    expect(projectSection(["privacy"])?.label).toBe("Security & Privacy");
  });

  it("is undefined (404) for unknown or nested sections", () => {
    expect(projectSection(["keys"])).toBeUndefined();
    expect(projectSection(["danger"])).toBeUndefined();
    expect(projectSection(["general"])).toBeUndefined();
    expect(projectSection([""])).toBeUndefined();
    expect(projectSection(["capture", "x"])).toBeUndefined();
  });
});

describe("projectSectionHref", () => {
  it("links under /project/<project>/settings and round-trips", () => {
    expect(projectSectionHref("shop", PROJECT_SECTIONS[0])).toBe("/project/shop/settings");
    expect(projectSectionHref("shop", { slug: "privacy" })).toBe("/project/shop/settings/privacy");
    for (const s of PROJECT_SECTIONS) {
      const rest = projectSectionHref("shop", s).split("/").slice(4);
      expect(projectSection(rest)).toBe(s);
    }
  });
});

describe("movedSection", () => {
  it("sends the folded sections to where they went", () => {
    expect(movedSection(["danger"])).toEqual({ slug: "", hash: "danger" });
    expect(movedSection(["integrations"])).toEqual({ slug: "" });
    expect(movedSection(["ingest"])).toEqual({ slug: "stats", hash: "apps" });
    expect(movedSection(["retention"])).toEqual({ slug: "stats", hash: "retention" });
    expect(movedSection(["usage"])).toEqual({ slug: "stats" });
  });

  it("is undefined for the rest", () => {
    expect(movedSection(undefined)).toBeUndefined();
    expect(movedSection(["privacy"])).toBeUndefined();
    expect(movedSection(["danger", "x"])).toBeUndefined();
  });
});

describe("projectSectionTitle", () => {
  it("is <Section> · Project settings", () => {
    expect(projectSectionTitle({ label: "Privacy" })).toBe("Privacy · Project settings");
  });
});
