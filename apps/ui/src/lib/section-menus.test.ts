import { describe, expect, it } from "vitest";
import { accessMenu, accountMenu, activeHref, orgSettingsMenu, projectSettingsMenu } from "./section-menus";

const shown = (spec: { groups: { title?: string; items: { label: string; hidden?: boolean }[] }[] }) =>
  spec.groups.map((g) => ({ title: g.title, items: g.items.filter((i) => !i.hidden).map((i) => i.label) }));

describe("activeHref", () => {
  const items = [{ href: "/project/shop/settings" }, { href: "/project/shop/settings/privacy" }, { href: "/project/shop/settings/sdk" }];

  it("picks the longest href the path is at or under", () => {
    expect(activeHref("/project/shop/settings", items)).toBe("/project/shop/settings");
    expect(activeHref("/project/shop/settings/privacy", items)).toBe("/project/shop/settings/privacy");
    expect(activeHref("/project/shop/settings/privacy/extra", items)).toBe("/project/shop/settings/privacy");
  });

  it("matches whole segments only, and nothing outside the section", () => {
    expect(activeHref("/project/shop/settings/sdkx", items)).toBe("/project/shop/settings");
    expect(activeHref("/project/shop/traffic", items)).toBeNull();
  });
});

describe("section menus", () => {
  it("groups Project settings", () => {
    const menu = projectSettingsMenu("shop");
    expect(menu.title).toBe("Project settings");
    expect(shown(menu)).toEqual([
      { title: "Project", items: ["General", "Environments", "SDK setup"] },
      { title: "Data", items: ["Capture", "Privacy", "Usage"] },
      { title: "Processing", items: ["Inbound filters"] },
    ]);
    expect(menu.groups[0].items[0].href).toBe("/project/shop/settings");
  });

  it("lists Access with Activity only for audit.read", () => {
    expect(shown(accessMenu("shop", { shop: ["audit.read"] }))[0].items).toEqual(["Members", "API keys", "Activity"]);
    expect(shown(accessMenu("shop", { shop: [] }))[0].items).toEqual(["Members", "API keys"]);
  });

  it("shows Audit log to owners and admins only", () => {
    expect(shown(orgSettingsMenu("acme", "owner"))[0].items).toEqual(["General", "SSO", "Audit log"]);
    expect(shown(orgSettingsMenu("acme", "member"))[0].items).toEqual(["General", "SSO"]);
    expect(orgSettingsMenu("acme", "owner").groups[0].items[0].href).toBe("/org/acme/general");
  });

  it("lists every account section, Danger zone in the danger tone", () => {
    const menu = accountMenu();
    expect(menu.title).toBe("Account settings");
    expect(menu.groups[0].items[0]).toMatchObject({ label: "Profile", href: "/settings" });
    expect(menu.groups[0].items.at(-1)).toMatchObject({ label: "Danger zone", tone: "danger" });
  });
});
