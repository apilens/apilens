import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cleanup, resetPage, start, UUID_V4 } from "./helpers";

beforeEach(resetPage);
afterEach(cleanup);

function uncaught(error: unknown, message = "Uncaught", filename = "https://app.example.com/assets/app.js"): void {
  window.dispatchEvent(new ErrorEvent("error", { error, message, filename }));
}

function rejection(reason: unknown): void {
  window.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason }));
}

function errorWithStack(name: string, message: string, stack: string): Error {
  const error = new Error(message);
  error.name = name;
  error.stack = stack;
  return error;
}

describe("errors", () => {
  it("records an uncaught error", async () => {
    const { ofType } = start();
    const error = new TypeError("x is undefined");
    uncaught(error, "Uncaught TypeError: x is undefined");
    const [event] = await ofType("error");
    expect(event).toEqual({
      type: "error",
      id: expect.stringMatching(UUID_V4),
      timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
      view_id: expect.stringMatching(UUID_V4),
      view_name: "/orders/{id}",
      view_path: "/orders/42",
      error_type: "TypeError",
      message: "x is undefined",
      stack: error.stack,
      handled: false,
    });
  });

  it("records an unhandled rejection with an Error reason", async () => {
    const { ofType } = start();
    rejection(new RangeError("out of range"));
    expect((await ofType("error"))[0]).toMatchObject({ error_type: "RangeError", message: "out of range", handled: false });
  });

  it.each([
    ["a string", "payment declined", "payment declined"],
    ["an object", { code: 402, reason: "declined" }, '{"code":402,"reason":"declined"}'],
    ["a number", 404, "404"],
    ["undefined", undefined, "undefined"],
  ])("records an unhandled rejection whose reason is %s", async (_label, reason, message) => {
    const { ofType } = start();
    rejection(reason);
    const [event] = await ofType("error");
    expect(event).toMatchObject({ error_type: "UnhandledRejection", message, handled: false });
    expect(event).not.toHaveProperty("stack");
  });

  it("survives a rejection reason that cannot be turned into a string", async () => {
    const { ofType } = start();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    rejection(cyclic);
    expect((await ofType("error"))[0]).toMatchObject({ error_type: "UnhandledRejection", message: "[unserializable]" });
  });

  it("records a thrown value that is not an Error from the event's message", async () => {
    const { ofType } = start();
    uncaught("just a string", "Uncaught just a string");
    expect((await ofType("error"))[0]).toMatchObject({ error_type: "Error", message: "Uncaught just a string", handled: false });
  });

  it("drops the opaque cross-origin `Script error.`", async () => {
    const { ofType } = start();
    uncaught(null, "Script error.", "");
    uncaught(undefined, "Script error", "");
    expect(await ofType("error")).toEqual([]);
  });

  it("keeps an error that only happens to be called `Script error.` but has a stack", async () => {
    const { ofType } = start();
    uncaught(errorWithStack("Error", "Script error.", "Error: Script error.\n    at run (https://app.example.com/a.js:1:1)"));
    expect(await ofType("error")).toHaveLength(1);
  });

  it.each([
    "chrome-extension://abcdefghijklmnop/content.js:10:5",
    "moz-extension://0b9f6a1e-6d0f/content.js:10:5",
    "safari-extension://com.example.ext/content.js:10:5",
    "safari-web-extension://0B9F6A1E/content.js:10:5",
  ])("drops an error whose stack comes from an extension (%s)", async (frame) => {
    const { ofType } = start();
    uncaught(errorWithStack("TypeError", "ext broke", `TypeError: ext broke\n    at inject (${frame})`));
    rejection(errorWithStack("TypeError", "ext promise", `inject@${frame}`));
    expect(await ofType("error")).toEqual([]);
  });

  it("drops an error reported from an extension file even without a stack", async () => {
    const { ofType } = start();
    uncaught(null, "Uncaught ReferenceError: foo is not defined", "chrome-extension://abcdefghijklmnop/content.js");
    expect(await ofType("error")).toEqual([]);
  });

  it("truncates the message to 1024 and the stack to 8192 characters", async () => {
    const { ofType } = start();
    uncaught(errorWithStack("Error", "m".repeat(5000), `Error: big\n    at f (https://app.example.com/a.js:1:1)\n${"s".repeat(20000)}`));
    const [event] = await ofType("error");
    expect(event.message).toBe("m".repeat(1024));
    expect(event.stack).toHaveLength(8192);
    expect(event.stack!.startsWith("Error: big\n    at f (")).toBe(true);
  });

  it("sends the same error once within a second, and again after it", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-08T10:00:00.000Z"), toFake: ["Date"] });
    const { ofType } = start();
    const loop = () => errorWithStack("TypeError", "x is undefined", "TypeError: x is undefined\n    at render (https://app.example.com/a.js:3:9)");
    uncaught(loop());
    uncaught(loop());
    vi.setSystemTime(Date.now() + 999);
    rejection(loop());
    vi.setSystemTime(Date.now() + 1001);
    uncaught(loop());
    const events = await ofType("error");
    expect(events).toHaveLength(2);
    expect(events.map((e) => e.timestamp)).toEqual(["2026-12-08T10:00:00.000Z", "2026-12-08T10:00:02.000Z"]);
  });

  it("does not treat a different type, message or first frame as the same error", async () => {
    const { ofType } = start();
    const frame = "    at render (https://app.example.com/a.js:3:9)";
    uncaught(errorWithStack("TypeError", "x is undefined", `TypeError: x is undefined\n${frame}`));
    uncaught(errorWithStack("RangeError", "x is undefined", `RangeError: x is undefined\n${frame}`));
    uncaught(errorWithStack("TypeError", "y is undefined", `TypeError: y is undefined\n${frame}`));
    uncaught(errorWithStack("TypeError", "x is undefined", "TypeError: x is undefined\n    at other (https://app.example.com/b.js:1:1)"));
    expect(await ofType("error")).toHaveLength(4);
  });

  it("caps errors at 50 per view and counts the rest as error_limit", async () => {
    const { rum, batches, ofType } = start({ maxBatchEvents: 200 });
    for (let i = 0; i < 60; i++) uncaught(new Error(`failure ${i}`));
    let errors = await ofType("error");
    expect(errors).toHaveLength(50);
    expect(errors[49].message).toBe("failure 49");
    expect(batches()[0].dropped).toEqual({ error_limit: 10 });

    // A new view has its own allowance.
    history.pushState({}, "", "/customers/7");
    for (let i = 0; i < 3; i++) rum.captureError(new Error(`next ${i}`));
    errors = await ofType("error");
    expect(errors).toHaveLength(53);
    expect(batches()[1]).not.toHaveProperty("dropped");
  });

  it("captureError records a handled error with its attributes", async () => {
    const { rum, ofType } = start();
    rum.captureError(new SyntaxError("bad json"), { attributes: { component: "cart", attempt: 3 } });
    rum.captureError(new Error("fatal"), { handled: false });
    rum.captureError("not an error object");
    rum.captureError({ code: 7 });
    const events = await ofType("error");
    expect(events[0]).toMatchObject({
      error_type: "SyntaxError",
      message: "bad json",
      handled: true,
      attributes: { component: "cart", attempt: "3" },
    });
    expect(events[0].stack).toContain("bad json");
    expect(events[1]).toMatchObject({ message: "fatal", handled: false });
    expect(events[1]).not.toHaveProperty("attributes");
    expect(events[2]).toMatchObject({ error_type: "Error", message: "not an error object", handled: true });
    expect(events[3]).toMatchObject({ error_type: "Error", message: '{"code":7}', handled: true });
  });

  it("with trackErrors off, only captureError records", async () => {
    const { rum, ofType } = start({ trackErrors: false });
    uncaught(new Error("uncaught"));
    rejection(new Error("rejected"));
    rum.captureError(new Error("by hand"));
    expect((await ofType("error")).map((e) => e.message)).toEqual(["by hand"]);
  });
});
