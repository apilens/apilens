import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ACTIONS, actionsFor, can, isAction } from "./capabilities";

const repoFile = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../../../${path}`, import.meta.url)), "utf8");

describe("capabilities vocabulary", () => {
  it("matches the table in docs/architecture/identity.md", () => {
    const doc = repoFile("docs/architecture/identity.md");
    const section = doc.slice(doc.indexOf("## Capabilities vocabulary"));
    const rows = [...section.matchAll(/^\| `([a-z_]+(?:\.[a-z_]+)+)` \| `[a-z]+#[a-z_]+` \|/gm)].map((m) => m[1]);
    expect(rows).toEqual([...ACTIONS]);
  });

  it("matches usercontext.Vocabulary", () => {
    const src = repoFile("internal/controlplane/usercontext/usercontext.go");
    const consts = Object.fromEntries([...src.matchAll(/(Action\w+)\s*=\s*"([^"]+)"/g)].map((m) => [m[1], m[2]]));
    const block = src.slice(src.indexOf("var Vocabulary"));
    const order = [...block.slice(0, block.indexOf("\n}")).matchAll(/\{(Action\w+),/g)].map((m) => consts[m[1]]);
    expect(order).toEqual([...ACTIONS]);
  });
});

describe("can", () => {
  const caps = { web: ["project.read"], checkout: [...ACTIONS], other: ["future.action"] };

  it("allows only listed actions", () => {
    expect(can(caps, "web", "project.read")).toBe(true);
    expect(can(caps, "web", "project.update")).toBe(false);
    expect(can(caps, "checkout", "billing.manage")).toBe(true);
  });

  it("fails closed for unknown projects and missing capabilities", () => {
    expect(can(caps, "missing", "project.read")).toBe(false);
    expect(can(caps, "toString", "project.read")).toBe(false);
    expect(can(null, "web", "project.read")).toBe(false);
    expect(can(undefined, "web", "project.read")).toBe(false);
  });

  it("lists known actions in vocabulary order", () => {
    expect(actionsFor({ web: ["api_keys.create", "project.read", "future.action"] }, "web")).toEqual([
      "project.read",
      "api_keys.create",
    ]);
    expect(actionsFor(caps, "other")).toEqual([]);
  });

  it("gates access management and the activity log on their own actions", () => {
    const projectCaps = { shop: ["project.read", "access.manage", "audit.read"], docs: ["project.read", "project.update"] };
    expect(can(projectCaps, "shop", "access.manage")).toBe(true);
    expect(can(projectCaps, "shop", "audit.read")).toBe(true);
    expect(can(projectCaps, "docs", "access.manage")).toBe(false);
    expect(can(projectCaps, "docs", "audit.read")).toBe(false);
    expect(actionsFor({ shop: ["audit.read", "access.manage", "alerts.manage"] }, "shop")).toEqual([
      "alerts.manage",
      "access.manage",
      "audit.read",
    ]);
  });

  it("gates incident responses on their own action, apart from alert management", () => {
    const projectCaps = { shop: ["project.read", "project.update", "incidents.respond"], docs: ["project.read"] };
    expect(can(projectCaps, "shop", "incidents.respond")).toBe(true);
    expect(can(projectCaps, "shop", "alerts.manage")).toBe(false);
    expect(can(projectCaps, "docs", "incidents.respond")).toBe(false);
    expect(actionsFor({ shop: ["access.manage", "incidents.respond", "alerts.manage"] }, "shop")).toEqual([
      "alerts.manage",
      "incidents.respond",
      "access.manage",
    ]);
  });

  it("recognizes vocabulary actions", () => {
    expect(isAction("access.manage")).toBe(true);
    expect(isAction("audit.read")).toBe(true);
    expect(isAction("members.invite")).toBe(true);
    expect(isAction("future.action")).toBe(false);
  });
});
