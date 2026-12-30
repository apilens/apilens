import { describe, expect, it } from "vitest";
import { VIEWS } from "./data";
import { areaOf, navGroups, navTree, viewLabel, viewOffered } from "./nav-sections";

describe("navGroups", () => {
  it("puts every page under Monitor, Catalog or Configure, in that order", () => {
    expect(navGroups().map((g) => [g.section, g.views.map((v) => v.label)])).toEqual([
      ["Monitor", ["Explore", "Traffic", "Traces", "Spans", "Dependencies"]],
      ["Catalog", []],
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
});

describe("navTree", () => {
  const all = [
    { slug: "incidents", label: "Incidents" }, { slug: "releases", label: "Releases" }, { slug: "apps", label: "Apps" },
    { slug: "explore", label: "Explore" }, { slug: "traffic", label: "Traffic" }, { slug: "performance", label: "Performance" }, { slug: "errors", label: "Errors" }, { slug: "consumers", label: "Consumers" },
    { slug: "logs", label: "Logs" }, { slug: "traces", label: "Traces" }, { slug: "spans", label: "Spans" }, { slug: "rum", label: "Real users" }, { slug: "access", label: "Access" },
  ];
  const data = { rum: true, logs: true };
  it("shows only what this build has: API and Traces with their pages, then Access and Project settings", () => {
    const t = navTree({ rum: false }, "traffic");
    expect(t.main).toEqual([
      { kind: "area", id: "api", label: "API", icon: "api", pages: [{ slug: "explore", label: "Explore" }, { slug: "traffic", label: "Traffic" }] },
      // Dependencies is only a title so far: Traces lists its Explorer and the Spans view.
      { kind: "area", id: "traces", label: "Traces", icon: "traces", pages: [{ slug: "traces", label: "Explorer" }, { slug: "spans", label: "Spans" }] },
    ]);
    expect(t.foot.map((f) => f.label)).toEqual(["Access", "Project settings"]);
  });
  it("lists Dependencies while it is the page shown, under Traces' Explorer", () => {
    const t = navTree({ rum: false }, "dependencies");
    expect(t.main[1]).toEqual({ kind: "area", id: "traces", label: "Traces", icon: "traces", pages: [{ slug: "traces", label: "Explorer" }, { slug: "spans", label: "Spans" }, { slug: "dependencies", label: "Dependencies" }] });
  });
  it("orders plain rows, areas and Real users as the design does", () => {
    const t = navTree(data, "traffic", all);
    expect(t.main.map((e) => e.label)).toEqual(["Incidents", "Releases", "Apps", "API", "Logs", "Traces", "Real users"]);
  });
  it("keeps an area with one page an area, as the design draws every area", () => {
    const logs = navTree(data, "traffic", all).main.find((e) => e.label === "Logs");
    expect(logs).toEqual({ kind: "area", id: "logs", label: "Logs", icon: "logs", pages: [{ slug: "logs", label: "Explorer" }] });
  });
  it("opens Traces with its Explorer current on the trace list and on a trace (both are view traces)", () => {
    const t = navTree({ rum: false }, "traces");
    expect(areaOf(t, "traces")).toBe("traces");
  });
  it("keeps a view it does not place yet, as a plain row at the end", () => {
    const t = navTree(data, "traffic", [...all, { slug: "uptime", label: "Uptime" }]);
    expect(t.main.at(-1)).toEqual({ kind: "item", slug: "uptime", label: "Uptime", icon: "uptime" });
  });
  it("drops gated views until released, but keeps the open one", () => {
    expect(navTree({ rum: false, logs: false }, "traffic", all).main.map((e) => e.label)).not.toContain("Real users");
    expect(navTree({ rum: false, logs: false }, "rum", all).main.map((e) => e.label)).toContain("Real users");
  });
  it("finds the area that holds the page", () => {
    const t = navTree(data, "spans", all);
    expect(areaOf(t, "spans")).toBe("traces");
    expect(areaOf(t, "incidents")).toBeNull();
  });
});
