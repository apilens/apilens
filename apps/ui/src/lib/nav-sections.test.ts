import { describe, expect, it } from "vitest";
import { VIEWS } from "./data";
import { navGroups, viewLabel, viewOffered } from "./nav-sections";

describe("navGroups", () => {
  it("puts every page under Monitor, Catalog or Configure, in that order", () => {
    expect(navGroups().map((g) => [g.section, g.views.map((v) => v.label)])).toEqual([
      ["Monitor", ["Incidents", "Explore", "Traffic", "Errors", "Performance", "Traces", "Logs", "Consumers", "Session replay", "AI"]],
      ["Catalog", ["Apps", "Deploys"]],
      ["Configure", ["Access"]],
    ]);
  });

  it("lists each view exactly once", () => {
    expect(navGroups().flatMap((g) => g.views)).toHaveLength(VIEWS.length);
  });
});

describe("viewLabel", () => {
  const project = { orgScope: false, account: false };
  it("is the nav label of a project page", () => {
    expect(viewLabel("traffic", project)).toBe("Traffic");
    expect(viewLabel("settings", project)).toBe("Project settings");
  });

  it("names the account scope, and nothing after the org crumb in org scope", () => {
    expect(viewLabel("general", { orgScope: true, account: false })).toBe("");
    expect(viewLabel("projects", { orgScope: true, account: false })).toBe("");
    expect(viewLabel("settings", { orgScope: true, account: true })).toBe("Account settings");
  });

  it("is empty for an unknown page", () => {
    expect(viewLabel("nope", project)).toBe("");
  });
});

describe("viewOffered", () => {
  it("offers AI only once the project has an LLM call, or while it is open", () => {
    expect(viewOffered("ai", { ai: false, rum: false }, "traffic")).toBe(false);
    expect(viewOffered("ai", { ai: true, rum: false }, "traffic")).toBe(true);
    expect(viewOffered("ai", { ai: false, rum: false }, "ai")).toBe(true);
    expect(viewOffered("traffic", { ai: false, rum: false }, "consumers")).toBe(true);
  });

  it("offers Session replay only once the install released it, or while it is open", () => {
    expect(viewOffered("replays", { ai: false, rum: false }, "traffic")).toBe(false);
    expect(viewOffered("replays", { ai: false, rum: true }, "traffic")).toBe(true);
    expect(viewOffered("replays", { ai: false, rum: false }, "replays")).toBe(true);
    // Logs (ADR 0025) waits for sections.logs too.
    expect(viewOffered("logs", { ai: false, rum: false }, "traffic")).toBe(false);
    expect(viewOffered("logs", { ai: false, rum: false, logs: true }, "traffic")).toBe(true);
    expect(viewOffered("logs", { ai: false, rum: false }, "logs")).toBe(true);
  });
});
