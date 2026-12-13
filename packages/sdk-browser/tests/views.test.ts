import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defaultViewName } from "../src/index";
import { cleanup, resetPage, setReferrer, setUrl, start, UUID_V4 } from "./helpers";

beforeEach(resetPage);
afterEach(cleanup);

function stubNavigationType(type: string): void {
  vi.spyOn(performance, "getEntriesByType").mockImplementation((entryType: string) =>
    entryType === "navigation" ? ([{ type }] as unknown as PerformanceEntryList) : [],
  );
}

describe("defaultViewName", () => {
  it.each([
    ["/", "/"],
    ["/orders", "/orders"],
    ["/orders/42", "/orders/{id}"],
    ["/orders/42/items/7", "/orders/{id}/items/{id}"],
    ["/orders/42/", "/orders/{id}/"],
    ["/users/0b9f6a1e-6d0f-4c58-9c5e-3f2a1b7c9d10", "/users/{id}"],
    ["/users/0B9F6A1E-6D0F-4C58-9C5E-3F2A1B7C9D10/edit", "/users/{id}/edit"],
    ["/t/4bf92f3577b34da6a3ce929d0e0e4736", "/t/{id}"],
    ["/t/deadbeefdeadbeef", "/t/{id}"],
    ["/t/deadbeefdeadbee", "/t/deadbeefdeadbee"], // 15 characters: too short
    ["/s/dQw4w9WgXcQ_aB3-xYz12", "/s/{id}"],
    ["/c/ckv3x8q9z0000abcd1234", "/c/{id}"],
    ["/u/01HZX3K8E5Q2W7R9T4Y6V1B0NM", "/u/{id}"],
    ["/blog/how-we-cut-our-p99-in-half", "/blog/how-we-cut-our-p99-in-half"],
    ["/docs/getting-started-with-webhooks", "/docs/getting-started-with-webhooks"],
    ["/settings/notifications", "/settings/notifications"],
    ["/v2/orders", "/v2/orders"],
    ["/orders/42a", "/orders/42a"],
    ["/internationalization", "/internationalization"],
  ])("%s → %s", (path, name) => {
    expect(defaultViewName(path)).toBe(name);
  });
});

describe("views", () => {
  it("sends a view for the document load, named by the template and without query or hash", async () => {
    const { ofType } = start();
    const views = await ofType("view");
    expect(views).toHaveLength(1);
    expect(views[0]).toEqual({
      type: "view",
      id: expect.stringMatching(UUID_V4),
      timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
      view_id: expect.stringMatching(UUID_V4),
      view_name: "/orders/{id}",
      view_path: "/orders/42",
      navigation_type: "navigate",
    });
    expect(JSON.stringify(views[0])).not.toContain("tab=items");
    expect(JSON.stringify(views[0])).not.toContain("top");
  });

  it.each([
    ["navigate", "navigate"],
    ["reload", "reload"],
    ["back_forward", "back_forward"],
    ["prerender", "navigate"],
  ])("maps navigation type %s to %s", async (browser, ours) => {
    stubNavigationType(browser);
    const { ofType } = start();
    expect((await ofType("view"))[0].navigation_type).toBe(ours);
  });

  it("reports the referrer host on the first view only, and only when it is another host", async () => {
    setReferrer("https://www.google.com/search?q=secret+words");
    const { ofType } = start();
    history.pushState({}, "", "/orders/43/items");
    const views = await ofType("view");
    expect(views).toHaveLength(2);
    expect(views[0].referrer_host).toBe("www.google.com");
    expect(views[1]).not.toHaveProperty("referrer_host");
    expect(JSON.stringify(views)).not.toContain("secret");
  });

  it("omits the referrer host when the referrer is this site", async () => {
    setReferrer("https://app.example.com/login");
    const { ofType } = start();
    expect((await ofType("view"))[0]).not.toHaveProperty("referrer_host");
  });

  it("starts a view when pushState changes the pathname", async () => {
    const { ofType } = start();
    history.pushState({ a: 1 }, "", "/customers/7?from=orders");
    expect(location.pathname).toBe("/customers/7");
    const views = await ofType("view");
    expect(views.map((v) => [v.navigation_type, v.view_name, v.view_path])).toEqual([
      ["navigate", "/orders/{id}", "/orders/42"],
      ["route_change", "/customers/{id}", "/customers/7"],
    ]);
    expect(views[1].view_id).toMatch(UUID_V4);
    expect(views[1].view_id).not.toBe(views[0].view_id);
  });

  it("does not start a view when only the query or the hash changes", async () => {
    const { ofType } = start();
    history.pushState({}, "", "/orders/42?tab=history");
    history.pushState({}, "", "/orders/42?tab=history#row-3");
    history.replaceState({}, "", "/orders/42");
    expect(await ofType("view")).toHaveLength(1);
  });

  it("follows replaceState and popstate too", async () => {
    const { ofType } = start();
    history.replaceState({}, "", "/login");
    setUrl("https://app.example.com/orders/9"); // what the browser does before it fires popstate
    window.dispatchEvent(new Event("popstate"));
    const views = await ofType("view");
    expect(views.map((v) => [v.navigation_type, v.view_path])).toEqual([
      ["navigate", "/orders/42"],
      ["route_change", "/login"],
      ["route_change", "/orders/9"],
    ]);
  });

  it("passes pushState's arguments and return value through", () => {
    const original = vi.spyOn(history, "pushState");
    start();
    const state = { a: 1 };
    expect(history.pushState(state, "title", "/x/1")).toBeUndefined();
    expect(original).toHaveBeenCalledWith(state, "title", "/x/1");
    expect(history.state).toEqual(state);
  });

  it("events after a route change belong to the new view", async () => {
    const { rum, events } = start();
    rum.captureError(new Error("on orders"));
    history.pushState({}, "", "/customers/7");
    rum.captureError(new Error("on customers"));
    const [firstView, firstError, secondView, secondError] = await events();
    expect(firstError).toMatchObject({ view_id: firstView.view_id, view_name: "/orders/{id}", view_path: "/orders/42" });
    expect(secondError).toMatchObject({ view_id: secondView.view_id, view_name: "/customers/{id}", view_path: "/customers/7" });
  });

  it("starts a `restore` view when the page comes back from the bfcache", async () => {
    const { ofType } = start();
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    const views = await ofType("view");
    expect(views.map((v) => v.navigation_type)).toEqual(["navigate", "restore"]);
    expect(views[1].view_id).not.toBe(views[0].view_id);
    expect(views[1].view_name).toBe("/orders/{id}");
  });

  it("uses viewName when it returns a string, the default templater otherwise", async () => {
    const viewName = vi.fn((url: URL) => {
      if (url.pathname.startsWith("/orders/")) return "/orders/:orderId";
      if (url.pathname === "/throws") throw new Error("bug in the hook");
      return undefined;
    });
    const { ofType } = start({ viewName });
    history.pushState({}, "", "/customers/7");
    history.pushState({}, "", "/throws");
    const views = await ofType("view");
    expect(viewName.mock.calls[0][0]).toBeInstanceOf(URL);
    expect(viewName.mock.calls[0][0].href).toBe("https://app.example.com/orders/42?tab=items#top");
    expect(views.map((v) => v.view_name)).toEqual(["/orders/:orderId", "/customers/{id}", "/throws"]);
    expect(views[0].view_path).toBe("/orders/42");
  });

  it("startView starts a named view", async () => {
    const { rum, events } = start();
    rum.startView("/checkout/[step]");
    rum.captureError(new Error("boom"));
    rum.startView();
    const sent = await events();
    expect(sent.map((e) => [e.type, e.view_name])).toEqual([
      ["view", "/orders/{id}"],
      ["view", "/checkout/[step]"],
      ["error", "/checkout/[step]"],
      ["view", "/orders/{id}"],
    ]);
    expect(sent[1]).toMatchObject({ navigation_type: "route_change", view_path: "/orders/42" });
    expect(sent[2].view_id).toBe(sent[1].view_id);
    expect(new Set(sent.map((e) => e.view_id)).size).toBe(3);
  });

  it("with trackViews off, sends no view until startView, which then reports the document load", async () => {
    stubNavigationType("reload");
    setReferrer("https://www.google.com/");
    const pushState = history.pushState;
    const { rum, events } = start({ trackViews: false });
    expect(history.pushState).toBe(pushState);
    history.pushState({}, "", "/orders/43");
    expect(await events()).toEqual([]);

    rum.startView("/orders/[id]");
    rum.startView("/orders/[id]/items");
    const views = await events();
    expect(views).toHaveLength(2);
    expect(views[0]).toMatchObject({
      type: "view",
      navigation_type: "reload",
      view_name: "/orders/[id]",
      view_path: "/orders/43",
      referrer_host: "www.google.com",
    });
    expect(views[1]).toMatchObject({ navigation_type: "route_change", view_name: "/orders/[id]/items" });
    expect(views[1].view_id).not.toBe(views[0].view_id);
  });
});
