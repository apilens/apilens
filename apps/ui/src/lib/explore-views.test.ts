import { describe, expect, it } from "vitest";
import type { ExploreQuery } from "./explore-query";
import { sameView, viewGroups, viewHref, viewQuery, viewState } from "./explore-views";
import type { SavedView } from "./identity";

const q = (over: Partial<ExploreQuery> = {}): ExploreQuery => ({ range: "24h", conds: [], ...over });
const view = (over: Partial<SavedView> = {}): SavedView => ({
  id: "v1",
  name: "Failed checkout calls",
  surface: "explore",
  filter: null,
  shared: false,
  created_by: "u1",
  created_at: "2026-12-10T00:00:00Z",
  updated_at: "2026-12-10T00:00:00Z",
  ...over,
});

describe("viewQuery and viewState", () => {
  it("keep the range and the conditions, never the open request", () => {
    const state = q({ range: "1h", conds: [{ field: "status", op: "eq", value: "5xx" }], id: "r1" });
    const kept = viewQuery(state);
    expect(kept).not.toContain("id=");
    expect(viewState({ query: kept })).toEqual({ range: "1h", conds: [{ field: "status", op: "eq", value: "5xx" }] });
  });

  it("read a missing or foreign filter as the default page", () => {
    expect(viewState(null)).toEqual(viewState({ query: "" }));
    expect(viewState({ query: 42 })).toEqual(viewState({}));
  });
});

describe("viewHref and sameView", () => {
  it("open the page as the view keeps it", () => {
    const v = view({ filter: { query: viewQuery(q({ conds: [{ field: "method", op: "eq", value: "POST" }] })) } });
    expect(viewHref("shop", v)).toContain("/project/shop/explore?");
    expect(sameView(v, q({ conds: [{ field: "method", op: "eq", value: "POST" }] }))).toBe(true);
    expect(sameView(v, q())).toBe(false);
  });
});

describe("viewGroups", () => {
  const views = [
    view({ id: "a", name: "Slow p95", created_by: "u1" }),
    view({ id: "b", name: "Failed checkout calls", created_by: "u1" }),
    view({ id: "c", name: "Webhook retries", created_by: "u2", shared: true }),
    view({ id: "d", name: "Private of someone else", created_by: "u2", shared: false }),
  ];

  it("lists the user's own views, then the shared ones, each by name", () => {
    const g = viewGroups(views, "u1");
    expect(g.mine.map((v) => v.id)).toEqual(["b", "a"]);
    expect(g.shared.map((v) => v.id)).toEqual(["c"]);
  });

  it("narrows both groups by name", () => {
    const g = viewGroups(views, "u1", "  WEB ");
    expect(g.mine).toEqual([]);
    expect(g.shared.map((v) => v.id)).toEqual(["c"]);
  });
});
