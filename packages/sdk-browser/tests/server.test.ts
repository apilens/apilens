// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import { defaultViewName, init } from "../src/index";

describe("on the server", () => {
  it("there is no window or document here", () => {
    expect(typeof window).toBe("undefined");
    expect(typeof document).toBe("undefined");
  });

  it("init returns a client that does nothing and never throws", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
    const timers = vi.spyOn(globalThis, "setInterval");
    const rum = init({ key: "apl_pub_test", endpoint: "https://ingest.example.com" });

    expect(rum.sessionId).toBe("");
    expect(() => {
      rum.startView("/orders/{id}");
      rum.captureError(new Error("server side"));
      rum.setAttributes({ plan: "pro" });
      rum.shutdown();
    }).not.toThrow();
    await expect(rum.flush()).resolves.toBeUndefined();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(timers).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("init does not remember the server-side client or the options", () => {
    const a = init({ key: "apl_pub_test", endpoint: "https://ingest.example.com" });
    const b = init(undefined as never);
    expect(b).toBe(a);
    expect(Object.keys(a).sort()).toEqual(["captureError", "flush", "sessionId", "setAttributes", "shutdown", "startView"]);
  });

  it("the templater works without a DOM", () => {
    expect(defaultViewName("/orders/42")).toBe("/orders/{id}");
  });
});
