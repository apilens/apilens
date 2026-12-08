# apilens-browser-sdk

Browser SDK for API Lens real user monitoring. It records page views, web
vitals, the `fetch` and `XMLHttpRequest` calls a page makes, and JavaScript
errors, and links each call to the backend trace it started.

- About 7 KB gzipped, including `web-vitals`. No other dependency.
- Works in any browser that supports ES2019. Does nothing when imported on a
  server.
- Does not set cookies and does not record anything a user typed or saw.

## Install

With a bundler:

```sh
npm install apilens-browser-sdk
```

```ts
import { init } from "apilens-browser-sdk";

const rum = init({
  key: "apl_pub_...",
  endpoint: "https://ingest.example.com",
  environment: "production",
  release: "web@1.4.2",
});
```

With a script tag (the global is `ApiLensRum`):

```html
<script src="https://cdn.jsdelivr.net/npm/apilens-browser-sdk@0.1.0/dist/index.global.js"></script>
<script>
  ApiLensRum.init({ key: "apl_pub_...", endpoint: "https://ingest.example.com" });
</script>
```

Call `init` as early as you can: errors and calls that happen before it are
not seen. The key is a browser key (`apl_pub_...`). It is public by design. It
can only write browser events for one app, and only from the origins allowed
for it in the app's settings.

`init` returns the same client when it is called twice. It never throws. On a
server (no `window`) it returns a client whose methods do nothing, so it is
safe to call from code that also runs during server rendering.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `key` | required | Browser key, `apl_pub_...`. |
| `endpoint` | required | Base URL of the ingest endpoint. Events are posted to `${endpoint}/v1/rum?key=...`. A URL that already ends in `/v1/rum` is used as given. May be a path such as `/apilens` when you proxy the endpoint on your own origin. |
| `environment` | none | For example `production`. At most 128 characters. |
| `release` | none | Version of the front end, for example `web@1.4.2`. At most 128 characters. |
| `sessionSampleRate` | `1` | Share of sessions to record, from 0 to 1. The decision is made once per session, so a session is recorded whole or not at all. |
| `traceTargets` | `[]` | Where the `traceparent` header is added, besides the page's own origin. A string matches an origin (`https://api.example.com`) or a URL prefix that ends on a path boundary (`https://api.example.com/v2`). A `RegExp` is tested against the full URL. |
| `viewName` | built in | `(url: URL) => string`. Names a view from its URL. Return nothing to use the default name. |
| `beforeSend` | none | `(event) => event or null`. Runs last on every event. Return the event, changed or not, to send it. Return `null` to discard it. |
| `trackViews` | `true` | Send a view on page load and on History API navigation. With `false`, no view is sent until you call `startView()`. |
| `trackVitals` | `true` | Send LCP, INP, CLS, FCP and TTFB. |
| `trackResources` | `true` | Record `fetch` and `XMLHttpRequest` calls. With `false`, `fetch` and `XMLHttpRequest` are not patched and no `traceparent` header is added. |
| `trackErrors` | `true` | Record uncaught errors and unhandled promise rejections. `captureError()` works either way. |
| `flushIntervalMs` | `5000` | How often queued events are sent. At least 100. |
| `maxBatchEvents` | `50` | Send as soon as this many events are queued. At most 200. |
| `debug` | `false` | Log to `console.debug` what the SDK does and why the endpoint refused a batch. |

## Client

```ts
rum.startView("/orders/{id}");              // start a view by hand
rum.captureError(err, { attributes: { step: "pay" } }); // report a caught error
rum.setAttributes({ plan: "pro" });         // added to every later event
await rum.flush();                          // send what is queued now
rum.shutdown();                             // send, remove listeners, restore patched globals
rum.sessionId;                              // current session id
```

- `startView(name?)` starts a new view. Use it when the History API does not
  describe your navigation, or with `trackViews: false` to name every view
  yourself. If your router calls `pushState` and you also call `startView`,
  two views are recorded for one navigation. In that case use the `viewName`
  option or `trackViews: false`.
- `captureError(error, { attributes, handled })` records an error you caught.
  `handled` defaults to `true`.
- `setAttributes(values)` merges into the attributes sent with every event. A
  `null` or `undefined` value removes a key. At most 20 keys. Values are
  converted to strings and cut to 256 characters.
- `flush()` never rejects.
- `shutdown()` puts `fetch`, `XMLHttpRequest` and `history` back exactly as
  they were. After it, `init` starts a new client.

## What is collected

Sessions. A random id kept in `sessionStorage` under `apilens_rum_session`. A
session ends after 15 minutes without activity or after 4 hours. It is per
tab and is gone when the tab closes. No cookie is set and nothing identifies
the person.

Views. One on page load, one on each History API navigation that changes the
path, one when the page comes back from the back/forward cache, and one for
each `startView()`. A view has the pathname, a name and how it was reached
(`navigate`, `reload`, `back_forward`, `route_change`, `restore`). The first
view of a page also has the host of the referrer when it is another site.

The default name replaces path segments that look like ids with `{id}`:
numbers, UUIDs, long hex strings and long tokens. `/orders/42` becomes
`/orders/{id}`. Pass `viewName` to use your router's own templates.

Web vitals. LCP, INP, CLS, FCP and TTFB, measured by the `web-vitals`
library. Final values only. LCP, FCP and TTFB belong to the view of the page
load. CLS and INP belong to the view that is current when they are reported.

Resources. For each `fetch` and `XMLHttpRequest` call: method, host, path,
status code (0 when there was no response), duration, and the trace id when
the call went to a trace target. Calls to the ingest endpoint itself are not
recorded.

Errors. Uncaught errors, unhandled promise rejections and whatever you pass
to `captureError()`: type, message (cut to 1024 characters) and stack (cut to
8192). The same error within one second is sent once. At most 50 errors are
sent per view.

## What is not collected

- Query strings and fragments. Only the pathname of a page or a call leaves
  the browser.
- Request and response bodies, and headers.
- Cookies, `localStorage`, form values, clicks, key presses, the DOM, screen
  recordings.
- IP-based identity, user ids or email addresses. Nothing is attached unless
  you add it with `setAttributes()`.
- The opaque `Script error.` that browsers report for cross-origin scripts,
  and errors whose stack comes from a browser extension.

Error messages and stacks are text your code produced, so they can contain
personal data. Use `beforeSend` to change or discard events:

```ts
init({
  key: "apl_pub_...",
  endpoint: "https://ingest.example.com",
  beforeSend(event) {
    if (event.type === "error") {
      event.message = event.message.replace(/\d{13,19}/g, "[number]");
      if (event.stack) event.stack = event.stack.replace(/\d{13,19}/g, "[number]");
    }
    if (event.type === "resource" && event.url_path.startsWith("/internal/")) return null;
    return event;
  },
});
```

If `beforeSend` throws, the event is sent unchanged.

## Linking calls to backend traces

For calls to the page's own origin and to `traceTargets`, the SDK adds a W3C
`traceparent` header and records the same trace id on the resource event. A
backend that runs an API Lens server SDK continues that trace, so a slow call
seen in the browser opens the server-side trace.

- The header is never added to other origins. Sending an unexpected header
  to a third party can make its CORS preflight fail.
- A cross-origin target must allow the header. Its preflight response needs
  `Access-Control-Allow-Headers: traceparent`. Without it the browser blocks
  the call, so add the origin to `traceTargets` only after the API allows the
  header.
- A `traceparent` header your code already set is left as it is, and its ids
  are recorded.

```ts
init({
  key: "apl_pub_...",
  endpoint: "https://ingest.example.com",
  traceTargets: ["https://api.example.com", /^https:\/\/[a-z]+\.internal\.example\.com\//],
});
```

## How events are sent

Events are queued (at most 500) and sent every `flushIntervalMs`, when
`maxBatchEvents` are queued, or when the queue nears 48 KiB. A request body
stays under 48 KiB. When the page is hidden or unloaded, the queue is sent
with `navigator.sendBeacon`. Otherwise `fetch` with `keepalive` is used. The
body is JSON sent as `text/plain`, with no credentials, so the browser makes
no CORS preflight.

A batch that fails with a network error, a 429 or a 5xx is tried once more at
the next interval. A 4xx batch is dropped. After a 401 or 403 (wrong key or
origin not allowed) the SDK stops for the rest of the page. Events that could
not be sent are counted by reason (`queue_full`, `send_failed`, `rejected`,
`event_too_large`, `error_limit`) and the counts are sent with the next
batch.

## Content Security Policy

If the page sets a Content Security Policy, allow the ingest origin in
`connect-src`:

```
Content-Security-Policy: connect-src 'self' https://ingest.example.com
```

If you load the script build from a CDN, also allow that origin in
`script-src`. The SDK does not use `eval`, inline scripts, workers or
images.

## Sending through your own origin

Some browser extensions and network filters block requests to monitoring
hosts. To avoid that, and to keep `connect-src 'self'`, forward a path on your
own origin to the ingest endpoint and pass that path as `endpoint`:

```ts
init({ key: "apl_pub_...", endpoint: "/apilens" });
```

```nginx
location /apilens/v1/rum {
  proxy_pass https://ingest.example.com/v1/rum;
  proxy_set_header Origin $http_origin;
}
```

The proxy must pass the `Origin` header through unchanged, because the
endpoint checks it against the origins allowed for the key. Forward only
`POST /v1/rum`.

## Development

```sh
pnpm --filter apilens-browser-sdk check   # typecheck
pnpm --filter apilens-browser-sdk test    # unit tests (vitest, happy-dom)
pnpm --filter apilens-browser-sdk build   # ESM, CJS and the script build in dist/
pnpm --filter apilens-browser-sdk size    # gzip size of the ESM and script builds
```

## License

MIT
