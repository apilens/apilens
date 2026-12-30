import { describe, expect, it } from "vitest";
import { detectFormat, exceptionLog, exceptionLogs, exceptionTags, frameLocation, newestFirst, parseException, parseJava, parseNode, parsePython, splitHeader, frameRows, openFrameKey, type StackFrame } from "./stack-trace";

const PY_CHAIN = `Traceback (most recent call last):
  File "/app/shop/payments.py", line 6, in pay
    charge()
  File "/usr/lib/python3.12/site-packages/stripe/api.py", line 3, in charge
    raise ConnectionError("card gateway timed out")
ConnectionError: card gateway timed out

The above exception was the direct cause of the following exception:

Traceback (most recent call last):
  File "/app/shop/orders.py", line 11, in handler
    pay()
  File "/app/shop/payments.py", line 8, in pay
    raise RuntimeError("payment failed") from e
    ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
RuntimeError: payment failed

During handling of the above exception, another exception occurred:

Traceback (most recent call last):
  File "/app/shop/views.py", line 15, in create_order
    handler()
  File "/app/shop/orders.py", line 13, in handler
    raise ValueError("order 42 rejected")
ValueError: order 42 rejected
`;

const PY_GROUP = `  + Exception Group Traceback (most recent call last):
  |   File "/app/shop/views.py", line 22, in bulk
  |     g()
  |   File "/app/shop/bulk.py", line 20, in g
  |     raise ExceptionGroup("many failures", [ValueError("bad sku"), TypeError("bad qty")])
  | ExceptionGroup: many failures (2 sub-exceptions)
  +-+---------------- 1 ----------------
    | ValueError: bad sku
    +---------------- 2 ----------------
    | TypeError: bad qty
    +------------------------------------
`;

const NODE = `Error: load cart failed
    at load (/app/src/cart.js:2:54)
    at async Router.handle (/app/node_modules/express/lib/router/index.js:284:7)
    at node:internal/main/run_main_module:36:49
Caused by: RangeError: pool exhausted
    at query (/app/src/db.js:1:26)
    at new Pool (/app/node_modules/pg-pool/index.js:45:11)
Aggregated error 1 of 2: TypeError: bad sku
    at check (/app/src/sku.js:9:3)
Aggregated error 2 of 2: Error: bad qty`;

const JAVA = `java.lang.IllegalStateException: order 42 rejected
\tat com.shop.orders.OrderService.create(OrderService.java:42)
\tat org.springframework.web.servlet.FrameworkServlet.service(FrameworkServlet.java:897)
\tat java.base/java.lang.Thread.run(Thread.java:1583)
\tSuppressed: java.io.IOException: close failed
\t\tat com.shop.db.Conn.close(Conn.java:12)
\t\t... 3 more
Caused by: com.shop.payments.PaymentException: payment failed
\tat com.shop.payments.Gateway.charge(Gateway.java:88)
\t... 2 more
Caused by: java.net.SocketTimeoutException: Read timed out
\tat java.base/sun.nio.ch.NioSocketImpl.timedRead(Native Method)
\t... 5 more
`;

describe("splitHeader", () => {
  it("splits at the first colon and space", () => {
    expect(splitHeader("ValueError: a: b")).toEqual({ type: "ValueError", message: "a: b" });
    expect(splitHeader("KeyboardInterrupt")).toEqual({ type: "KeyboardInterrupt", message: "" });
  });
});

describe("parsePython", () => {
  it("shows the raised exception first, then its context and its cause", () => {
    const blocks = parsePython(PY_CHAIN);
    expect(blocks.map((b) => [b.label, b.type, b.message])).toEqual([
      ["Raised", "ValueError", "order 42 rejected"],
      ["While handling", "RuntimeError", "payment failed"],
      ["Caused by", "ConnectionError", "card gateway timed out"],
    ]);
    expect(blocks.map((b) => b.relation)).toEqual(["raised", "context", "cause"]);
    const [frame] = blocks[0].frames;
    expect(frame).toEqual({ fn: "create_order", file: "/app/shop/views.py", line: 15, code: "handler()", inApp: true });
    // The caret line is skipped, not a frame.
    expect(blocks[1].frames).toHaveLength(2);
    expect(blocks[2].frames.map((f) => f.inApp)).toEqual([true, false]);
  });

  it("parses ExceptionGroup members as their own blocks", () => {
    const blocks = parsePython(PY_GROUP);
    expect(blocks.map((b) => [b.label, b.type, b.message])).toEqual([
      ["Raised", "ExceptionGroup", "many failures (2 sub-exceptions)"],
      ["Sub-exception 1", "ValueError", "bad sku"],
      ["Sub-exception 2", "TypeError", "bad qty"],
    ]);
    expect(blocks[0].frames.map((f) => [f.file, f.line, f.code])).toEqual([
      ["/app/shop/views.py", 22, "g()"],
      ["/app/shop/bulk.py", 20, 'raise ExceptionGroup("many failures", [ValueError("bad sku"), TypeError("bad qty")])'],
    ]);
  });
});

describe("parseNode", () => {
  it("parses the stack, every Caused by and every aggregated member", () => {
    const blocks = parseNode(NODE);
    expect(blocks.map((b) => [b.relation, b.label, b.type, b.message])).toEqual([
      ["raised", "Raised", "Error", "load cart failed"],
      ["cause", "Caused by", "RangeError", "pool exhausted"],
      ["member", "Aggregated error 1 of 2", "TypeError", "bad sku"],
      ["member", "Aggregated error 2 of 2", "Error", "bad qty"],
    ]);
    expect(blocks[0].frames).toEqual([
      { fn: "load", file: "/app/src/cart.js", line: 2, code: "", inApp: true },
      { fn: "Router.handle", file: "/app/node_modules/express/lib/router/index.js", line: 284, code: "", inApp: false },
      { fn: "", file: "node:internal/main/run_main_module", line: 36, code: "", inApp: false },
    ]);
    expect(blocks[1].frames.map((f) => f.fn)).toEqual(["query", "Pool"]);
  });
});

describe("parseJava", () => {
  it("parses the throwable, Suppressed and every Caused by", () => {
    const blocks = parseJava(JAVA);
    expect(blocks.map((b) => [b.relation, b.type, b.message])).toEqual([
      ["raised", "java.lang.IllegalStateException", "order 42 rejected"],
      ["suppressed", "java.io.IOException", "close failed"],
      ["cause", "com.shop.payments.PaymentException", "payment failed"],
      ["cause", "java.net.SocketTimeoutException", "Read timed out"],
    ]);
    expect(blocks[0].frames).toEqual([
      { fn: "com.shop.orders.OrderService.create", file: "OrderService.java", line: 42, code: "", inApp: true },
      { fn: "org.springframework.web.servlet.FrameworkServlet.service", file: "FrameworkServlet.java", line: 897, code: "", inApp: false },
      { fn: "java.lang.Thread.run", file: "Thread.java", line: 1583, code: "", inApp: false },
    ]);
    expect(blocks[1].frames.map((f) => f.note ?? f.fn)).toEqual(["com.shop.db.Conn.close", "... 3 more"]);
    expect(blocks[3].frames[0]).toMatchObject({ fn: "sun.nio.ch.NioSocketImpl.timedRead", file: "Native Method", line: null, inApp: false });
  });
});

describe("parseException", () => {
  it("detects each runtime", () => {
    expect(detectFormat(PY_CHAIN)).toBe("python");
    expect(detectFormat(PY_GROUP)).toBe("python");
    expect(detectFormat(NODE)).toBe("node");
    expect(detectFormat(JAVA)).toBe("java");
    expect(detectFormat("boom")).toBe("raw");
  });

  it("lifts out the truncation marker and still parses head and tail", () => {
    const cut = PY_CHAIN.replace("During handling", "Dur\n…[123456 chars truncated]…\nduring handling");
    const parsed = parseException(cut);
    expect(parsed.truncated).toBe(123456);
    expect(parsed.format).toBe("python");
    expect(parsed.blocks[0].type).toBe("ValueError");
    expect(parsed.blocks.at(-1)?.type).toBe("ConnectionError");
  });

  it("falls back to raw text when nothing parses as frames", () => {
    expect(parseException("panic: something odd\ngoroutine 1 [running]:")).toEqual({ format: "raw", blocks: [], truncated: null });
    expect(parseException("x\n…[9 chars truncated]…\ny").truncated).toBe(9);
  });

  it("picks the apilens.exception log with a payload", () => {
    const logs = [
      { logger_name: "app", payload: "x" },
      { logger_name: "apilens.exception", payload: "" },
      { logger_name: "apilens.exception", payload: "Traceback" },
    ];
    expect(exceptionLog(logs)).toBe(logs[2]);
    expect(exceptionLog([logs[1]])).toBe(logs[1]);
    expect(exceptionLog([logs[0]])).toBeNull();
  });

  it("lists every exception of the trace once, oldest first", () => {
    const logs = [
      { logger_name: "apilens.exception", message: "IllegalStateException: query failed", payload: "B", timestamp: "2026-11-25T10:00:02Z" },
      { logger_name: "app", message: "retrying", timestamp: "2026-11-25T10:00:00Z" },
      { logger_name: "apilens.exception", message: "IOException: cache miss", payload: "A", timestamp: "2026-11-25T10:00:01Z" },
      { logger_name: "apilens.exception", message: "IOException: cache miss", payload: "A", timestamp: "2026-11-25T10:00:01Z" },
    ];
    expect(exceptionLogs(logs).map((l) => l.payload)).toEqual(["A", "B"]);
    expect(exceptionLogs([logs[1]])).toEqual([]);
  });

  it("formats a frame location", () => {
    expect(frameLocation({ fn: "pay", file: "a.py", line: 3, code: "", inApp: true })).toBe("a.py:3 in pay");
    expect(frameLocation({ fn: "", file: "node:x", line: null, code: "", inApp: false })).toBe("node:x");
  });
});

describe("newestFirst", () => {
  const lib = (fn: string) => ({ fn, file: "/site-packages/x.py", line: 1, code: "x", inApp: false });
  const app = (fn: string) => ({ fn, file: "main.py", line: 9, code: "y", inApp: true });
  it("puts Python's last frame first and leaves Node and Java alone", () => {
    const frames = [lib("a"), app("b"), lib("c")];
    expect(newestFirst(frames, "python").map((f) => f.fn)).toEqual(["c", "b", "a"]);
    expect(newestFirst(frames, "java").map((f) => f.fn)).toEqual(["a", "b", "c"]);
  });
});

describe("Python 3.13 statements over several lines", () => {
  const PY313 = `Traceback (most recent call last):
  File "/usr/local/lib/python3.13/site-packages/fastapi/routing.py", line 212, in run_endpoint_function
    return await dependant.call(
    ...<3 lines>...
    )
  File "/usr/local/lib/python3.13/site-packages/anyio/to_thread.py", line 56, in run_sync
    return await get_async_backend().run_sync_in_worker_thread(
           ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
        func, args, abandon_on_cancel=abandon_on_cancel, limiter=limiter
        ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
    )
    ^
  File "/usr/local/lib/python3.13/site-packages/anyio/_backends/_asyncio.py", line 2779, in run_sync_in_worker_thread
    return await future
           ^^^^^^^^^^^^
  File "/app/main.py", line 144, in flaky_checkout
    raise PaymentGatewayError("payment gateway timed out after 3 retries")
main.PaymentGatewayError: payment gateway timed out after 3 retries
`;
  it("keeps each frame's lines as its code, drops the carets, and reports no stray rows", () => {
    const [b] = parseException(PY313).blocks;
    expect(b.frames.map((f) => f.note ?? null)).toEqual([null, null, null, null]);
    expect(b.frames[0].code).toBe("return await dependant.call(\n...<3 lines>...\n)");
    expect(b.frames[1].code).toBe("return await get_async_backend().run_sync_in_worker_thread(\n    func, args, abandon_on_cancel=abandon_on_cancel, limiter=limiter\n)");
    expect(b.frames[2].code).toBe("return await future");
    expect(b.frames[3]).toMatchObject({ fn: "flaky_checkout", line: 144, inApp: true });
    expect(b.type).toBe("main.PaymentGatewayError");
  });
});

describe("Python frame locals", () => {
  it("reads the SDK's Locals section under a frame", () => {
    const text = [
      "Traceback (most recent call last):",
      '  File "/app/main.py", line 144, in flaky_checkout',
      '    raise PaymentGatewayError("payment gateway timed out")',
      "    Locals:",
      "      attempts = 3",
      "      order_id = 'ord_42'",
      "main.PaymentGatewayError: payment gateway timed out",
    ].join("\n");
    const [block] = parsePython(text);
    expect(block.frames[0].code).toBe('raise PaymentGatewayError("payment gateway timed out")');
    expect(block.frames[0].locals).toEqual([
      ["attempts", "3"],
      ["order_id", "'ord_42'"],
    ]);
  });

  it("leaves locals out when there are none", () => {
    const [block] = parsePython(['Traceback (most recent call last):', '  File "/app/main.py", line 1, in f', "    x()", "ValueError: no"].join("\n"));
    expect(block.frames[0].locals).toBeUndefined();
  });
});

describe("Python source context", () => {
  it("reads the SDK's Context section, before Locals, with the line that ran marked", () => {
    const text = [
      "Traceback (most recent call last):",
      '  File "/app/main.py", line 144, in flaky_checkout',
      '    raise PaymentGatewayError("payment gateway timed out")',
      "    Context:",
      "      142 |     if attempts >= 3:",
      "      143 | ",
      '    > 144 |         raise PaymentGatewayError("payment gateway timed out")',
      "      145 |     return charge",
      "    Locals:",
      "      attempts = 3",
      "main.PaymentGatewayError: payment gateway timed out",
    ].join("\n");
    const [block] = parsePython(text);
    const f = block.frames[0];
    expect(f.code).toBe('raise PaymentGatewayError("payment gateway timed out")');
    expect(f.context).toEqual([
      { line: 142, code: "    if attempts >= 3:", current: false },
      { line: 143, code: "", current: false },
      { line: 144, code: '        raise PaymentGatewayError("payment gateway timed out")', current: true },
      { line: 145, code: "    return charge", current: false },
    ]);
    expect(f.locals).toEqual([["attempts", "3"]]);
  });

  it("leaves context out for older payloads", () => {
    const [block] = parsePython(['Traceback (most recent call last):', '  File "/app/main.py", line 1, in f', "    x()", "ValueError: no"].join("\n"));
    expect(block.frames[0].context).toBeUndefined();
  });
});

describe("exceptionTags", () => {
  it("shows only what the SDK sent", () => {
    expect(exceptionTags(null)).toEqual([]);
    expect(exceptionTags({ "exception.mechanism": "flask" })).toEqual([{ key: "mechanism", value: "flask", bad: false }]);
  });
  it("marks an unhandled exception, from handled or from escaped", () => {
    expect(exceptionTags({ "exception.handled": "false" })).toEqual([{ key: "handled", value: "false", bad: true }]);
    expect(exceptionTags({ "exception.escaped": "true" })).toEqual([{ key: "handled", value: "false", bad: true }]);
    expect(exceptionTags({ "exception.escaped": "false" })).toEqual([{ key: "handled", value: "true", bad: false }]);
  });
});

describe("frameRows", () => {
  const app = (fn: string): StackFrame => ({ fn, file: "/app/main.py", line: 1, code: "", inApp: true });
  const lib = (fn: string): StackFrame => ({ fn, file: "/usr/lib/python3.13/site-packages/x.py", line: 1, code: "", inApp: false });

  it("keeps app frames as rows and folds each run of library frames into one", () => {
    const rows = frameRows([app("raiser"), lib("a"), lib("b"), lib("c"), app("handler"), lib("d")]);
    expect(rows.map((r) => (r.kind === "frame" ? r.frame.fn : r.frames.map((f) => f.fn).join("+")))).toEqual(["raiser", "a+b+c", "handler", "d"]);
    expect(openFrameKey(rows)).toBe(rows[0].key);
  });

  it("keeps the newest frame as a row when none is the app's own", () => {
    const rows = frameRows([lib("a"), lib("b"), lib("c")]);
    expect(rows[0]).toMatchObject({ kind: "frame" });
    expect(rows[1]).toMatchObject({ kind: "library" });
    expect(openFrameKey(rows)).toBe(rows[0].key);
  });

  it("leaves notes out", () => {
    const rows = frameRows([app("x"), { fn: "", file: "", line: null, code: "", inApp: false, note: "... 3 more" }]);
    expect(rows).toHaveLength(1);
  });
});
