import { describe, expect, it } from "vitest";
import { VIEWS } from "./data";
import type { UserContext } from "./identity";
import { released } from "./scope";
import { navGroups, viewLabel, viewOffered } from "./nav-sections";

describe("navGroups", () => {
  it("puts every page under Monitor, Catalog or Configure, in that order", () => {
    expect(navGroups().map((g) => [g.section, g.views.map((v) => v.label)])).toEqual([
      ["Monitor", ["Incidents", "Explore", "Traffic", "Errors", "Performance", "Traces", "Logs", "Consumers", "Real users"]],
      ["Catalog", ["Apps", "Releases"]],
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
    // Every Real users page (the overview, Session replay, a recording) is the section's view.
    expect(viewLabel("rum", project)).toBe("Real users");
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
  it("always offers the views without a data gate", () => {
    expect(viewOffered("traffic", { rum: false }, "consumers")).toBe(true);
  });

  it("offers Real users only once the install released it, or while it is open", () => {
    expect(viewOffered("rum", { rum: false }, "traffic")).toBe(false);
    expect(viewOffered("rum", { rum: true }, "traffic")).toBe(true);
    expect(viewOffered("rum", { rum: false }, "rum")).toBe(true);
    // Logs (ADR 0025) waits for sections.logs too.
    expect(viewOffered("logs", { rum: false }, "traffic")).toBe(false);
    expect(viewOffered("logs", { rum: false, logs: true }, "traffic")).toBe(true);
    expect(viewOffered("logs", { rum: false }, "logs")).toBe(true);
  });

  it("offers Logs by default: the server releases it with no other section", () => {
    const sections = { incidents: false, errors: false, notification_channels: false, detectors: false, logs: true };
    const data = { rum: released({ sections } as UserContext, "rum"), logs: released({ sections } as UserContext, "logs") };
    expect(viewOffered("logs", data, "traffic")).toBe(true);
    expect(viewOffered("rum", data, "traffic")).toBe(false);
  });
});
