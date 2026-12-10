import { describe, expect, it } from "vitest";
import type { ContextOrg } from "@/lib/identity";
import { matchOrgs } from "./organizations";

const org = (slug: string, name: string): ContextOrg => ({ id: slug, slug, name, role: "owner", projects: [] });
const ORGS = [org("acme", "Acme Inc"), org("globex", "Globex"), org("initech", "Initech")];

describe("matchOrgs", () => {
  it("returns every organization for an empty or blank query", () => {
    expect(matchOrgs(ORGS, "")).toEqual(ORGS);
    expect(matchOrgs(ORGS, "   ")).toEqual(ORGS);
  });

  it("matches the name, ignoring case and surrounding spaces", () => {
    expect(matchOrgs(ORGS, " ACME inc ").map((o) => o.slug)).toEqual(["acme"]);
  });

  it("matches the slug", () => {
    expect(matchOrgs([org("umbrella-labs", "Umbrella")], "labs").map((o) => o.slug)).toEqual(["umbrella-labs"]);
  });

  it("returns nothing when no organization matches", () => {
    expect(matchOrgs(ORGS, "zenith")).toEqual([]);
  });
});
