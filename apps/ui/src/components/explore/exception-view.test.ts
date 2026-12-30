import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ExceptionView } from "./exception-view";

const PAYLOAD = [
  "Traceback (most recent call last):",
  '  File "/usr/local/lib/python3.13/site-packages/starlette/routing.py", line 73, in app',
  "    response = await f(request)",
  '  File "/usr/local/lib/python3.13/site-packages/anyio/_backends/_asyncio.py", line 1124, in run',
  "    result = context.run(func, *args)",
  '  File "/app/main.py", line 144, in flaky_checkout',
  '    raise PaymentGatewayError("payment gateway timed out")',
  "    Context:",
  "      142 |     if attempts >= 3:",
  '    > 144 |         raise PaymentGatewayError("payment gateway timed out")',
  "      145 |     return charge",
  "    Locals:",
  "      attempts = 3",
  "main.PaymentGatewayError: payment gateway timed out",
].join("\n");

describe("ExceptionView", () => {
  const html = renderToStaticMarkup(createElement(ExceptionView, { payload: PAYLOAD }));

  it("opens the app's own frame on its source, the line that ran marked, locals under it", () => {
    expect(html).toContain("main.py:144");
    expect(html).toContain(">142<");
    expect(html).toContain(">145<");
    expect(html).toMatch(/xv-code__row is-current/);
    expect(html).toContain("attempts");
  });

  it("folds the library frames into one row with the rest behind Show more", () => {
    expect(html).toContain("Called from");
    expect(html).toContain("Show 1 more frame");
    // The folded frame's code is not on the page until opened.
    expect(html).not.toContain("response = await f(request)");
  });
});
