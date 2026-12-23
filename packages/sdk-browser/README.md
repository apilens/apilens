# apilens-browser-sdk

Browser SDK for API Lens real user monitoring. It records page views, web
vitals, the `fetch` and `XMLHttpRequest` calls a page makes, and JavaScript
errors, and links each call to the backend trace it started.

- About 7 KB gzipped, including `web-vitals`. No other dependency.
- Session replay is a separate entry (`apilens-browser-sdk/replay`, about
  29 KB gzipped). It is off unless you import it and turn it on.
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
<script src="https://cdn.jsdelivr.net/npm/apilens-browser-sdk@0.2.0/dist/index.global.js"></script>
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
| `release` | none | Version of the front end, for example `web@1.4.2`. At most 128 characters. Set it at build time; see [Releases](#releases). |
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
| `replay` | none | Session replay: `replay({...})` from `apilens-browser-sdk/replay`. See [Session replay](#session-replay). |
| `debug` | `false` | Log to `console.debug` what the SDK does and why the endpoint refused a batch. |

## Releases

A browser has no environment variables, so the SDK cannot find the release by
itself. Pass `release` in, filled in by your bundler at build time. Use the
same value your back end reports, and the front end and API show up under one
release.

Next.js on Vercel exposes the commit to client code as
`NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA`:

```ts
init({
  key: "apl_pub_...",
  endpoint: "https://ingest.apilens.ai",
  release: process.env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA,
});
```

Vite only exposes `VITE_*` variables, so copy the CI value into one in the
build step (`VITE_RELEASE=$GITHUB_SHA vite build`) and read it:

```ts
init({ key: "apl_pub_...", endpoint: "https://ingest.apilens.ai", release: import.meta.env.VITE_RELEASE });
```

With webpack or esbuild, `define` a constant such as `__RELEASE__` from the
same variable.

The server SDKs read these variables, in this order, when `release` is not
set. In a browser build, read the one your CI sets and pass it in:

| Order | Variable | Set by | Used for |
|---|---|---|---|
| 1 | `APILENS_RELEASE` | you | release |
| 2 | `APILENS_COMMIT` | you | commit, release |
| 3 | `GIT_COMMIT` | Jenkins, generic | commit, release |
| 4 | `SOURCE_VERSION` | Heroku buildpacks, AWS CodeBuild | commit, release |
| 5 | `RENDER_GIT_COMMIT` | Render | commit, release |
| 6 | `VERCEL_GIT_COMMIT_SHA` | Vercel | commit, release |
| 7 | `HEROKU_BUILD_COMMIT` | Heroku | commit, release |
| 8 | `HEROKU_SLUG_COMMIT` | Heroku (dyno metadata) | commit, release |
| 9 | `GITHUB_SHA` | GitHub Actions | commit, release |
| 10 | `RAILWAY_GIT_COMMIT_SHA` | Railway | commit, release |
| 11 | `CODEBUILD_RESOLVED_SOURCE_VERSION` | AWS CodeBuild | commit, release |
| 12 | `CIRCLE_SHA1` | CircleCI | commit, release |
| 13 | `CI_COMMIT_SHA` | GitLab CI | commit, release |
| 14 | `BITBUCKET_COMMIT` | Bitbucket Pipelines | commit, release |
| 15 | `COMMIT_REF` | Netlify | commit, release |
| 16 | `GAE_DEPLOYMENT_ID` | Google App Engine | release only |
| 17 | `K_REVISION` | Cloud Run, Knative | release only |
| 18 | `FLY_IMAGE_REF` | Fly.io | release only |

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
  recordings. Session replay, when you turn it on, records the DOM and what
  the pointer did, masked as described under [Session replay](#session-replay).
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

## Session replay

Session replay records what the page showed and what the person did on it, so
that a failed call or an error can be watched instead of guessed at. It
records the DOM and its changes, not video. It is opt-in twice: the recorder
lives in its own entry that you have to import, and both sample rates default
to 0.

```ts
import { init } from "apilens-browser-sdk";
import { replay } from "apilens-browser-sdk/replay";

init({
  key: "apl_pub_...",
  endpoint: "https://ingest.example.com",
  replay: replay({ sessionSampleRate: 0, onErrorSampleRate: 1 }),
});
```

With script tags (the global is `ApiLensReplay`):

```html
<script src="https://cdn.jsdelivr.net/npm/apilens-browser-sdk@0.2.0/dist/index.global.js"></script>
<script src="https://cdn.jsdelivr.net/npm/apilens-browser-sdk@0.2.0/dist/replay.global.js"></script>
<script>
  ApiLensRum.init({
    key: "apl_pub_...",
    endpoint: "https://ingest.example.com",
    replay: ApiLensReplay.replay({ onErrorSampleRate: 1 }),
  });
</script>
```

| Option | Default | Meaning |
| --- | --- | --- |
| `sessionSampleRate` | `0` | Share of sessions recorded from their start, from 0 to 1. |
| `onErrorSampleRate` | `0` | Share of the other sessions that keep the last one to two minutes in memory and send nothing. When an error is recorded, what led to it is sent and the recording continues. |
| `maskAllText` | `true` | Every text on the page is recorded as asterisks of the same length. So are the attributes that carry text (`placeholder`, `title`, `aria-label`) and the label of an `input` button. |
| `maskAllInputs` | `true` | Every input value is recorded as asterisks. Password inputs are masked whatever this says. |
| `blockAllMedia` | `true` | `img`, `video`, `audio`, `picture`, `svg`, `canvas`, `object`, `embed`, `iframe`, `map` and icon links are recorded as empty boxes of the same size. Images named in CSS are left out too, in an inline `style`, in a stylesheet and in rules added from script: every `url()` is recorded as `none`, except fonts, imported stylesheets and references into the page such as `url(#clip)`. |
| `mask` | none | CSS selector of elements whose text is masked when `maskAllText` is off, or inside an `unmask` element. |
| `block` | none | CSS selector of more elements to record as empty boxes. |
| `unmask` | none | CSS selector of elements whose text, labels and input values stay readable while the rest is masked, for example `.menu, .btn`. The closest mark wins: what `mask` or `apilens-mask` marks inside such an element stays masked. Passwords are masked whatever this says. |
| `maskPatterns` | none | RegExps, for example `[/EMP-\d+/]`. What they match is recorded as asterisks in text that is otherwise readable: page text, labels, input values, clicks, console lines, and the headers and bodies of listed calls. |
| `unblock` | none | CSS selector of media elements that are recorded while the rest is blocked, for example `.logo`. |
| `recordCanvas` | `false` | Record what the page draws on `<canvas>` elements, as two pictures a second, also while media is blocked. A canvas cannot be masked, so turn this on only where the drawings show nothing private, and keep single ones out with `block`. A WebGL canvas is read between frames and may record as blank. |
| `flushIntervalMs` | `5000` | How often a segment of the recording is sent. At least 100. |
| `compressionWorker` | `true` | Compress segments in a worker, off the main thread. Falls back to the main thread where a worker cannot start. |
| `clicks` | `true` | Each click is recorded with the element it landed on: tag, id, classes, `role`, `data-testid`. Its text and label are added only where the recording shows text. |
| `console` | `false` | `true` records `log`, `info`, `warn`, `error` and `debug`; a list picks levels. One line per call, cut at 1000 characters, at most 100 lines in 5 seconds. |
| `networkDetailUrls` | none | Calls to these URLs are recorded with headers and bodies. Matched like `traceTargets`; the page's own origin is not included unless you list it. |
| `networkBodies` | `true` | Text bodies of those calls (JSON, text, XML, form). Off: headers only. |
| `networkRequestHeaders` | none | More request headers to record besides `content-type`, `content-length` and `accept`. |
| `networkResponseHeaders` | none | The same for response headers. |
| `redactBodyFields` | none | More body field names (strings or RegExps) whose values are replaced by `[redacted]`. |

Classes on your own elements work whatever the options say:
`apilens-block` records the element as an empty box, `apilens-mask` masks its
text, and `apilens-ignore` on an input records no typing in it.

What to know before you turn it on:

- The decision is made once per session and kept in `sessionStorage`
  (`apilens_rum_replay`), so a session that spans several pages is one
  recording. A session that is not sampled for RUM (`sessionSampleRate` of
  `init`) is never recorded.
- Masking happens in the browser. Unmasked text never leaves the page, so the
  first recording you watch is rows of asterisks and empty boxes, and does
  not look like your page. The recording says how it was made, so the player
  tells whoever watches it why. To show only the parts that are safe, such
  as menus and buttons, name them in `unmask` and mark what is private inside
  them with `apilens-mask`. To record the page as people see it, set
  `maskAllText: false` and `blockAllMedia: false`, after you have marked what
  is sensitive with `apilens-mask`, `apilens-block`, `mask` or `block`.
- `maskPatterns` is a second line of defence for text with a fixed shape,
  such as an ID or an email address. It cannot recognise a name, so it does
  not replace masking. It sees one piece of text at a time: a match that the
  page splits over two elements, and the first characters of a value while
  it is being typed, are recorded. URLs, link targets, element ids and class
  names are not searched. The patterns run on the page's main thread, so
  keep them simple.
- Stylesheets and fonts the page loads are recorded with it, so the replay
  is drawn with the page's own styles and typefaces.
- The page URL in the recording has no query string and no fragment. Link
  targets and other attributes inside the DOM are recorded as they are.
- Canvas content and cross-origin frames are never recorded. No option
  turns them on. Neither are a `<base>` element, a frame written inline
  (`srcdoc`), and the name of a file chosen in a file input.
- The recorder stops when nobody has done anything on the page for five
  minutes, and starts over with a new snapshot at the next click, key,
  scroll or touch. It does the same after a single change to the page that
  touches more than 10,000 elements, which is left out; a page that does
  this four times is not recorded further. The recording says where it
  paused.
- Console output and the headers and bodies of calls are recorded only when
  you turn them on (`console`, `networkDetailUrls`), and show up in the
  Console and Network tabs next to the recording. Console output is your
  app's own text and is not masked: leave it off if the app logs personal
  data. For a listed call, the query string is never recorded, a header
  whose name looks like a credential (`authorization`, `cookie`,
  `set-cookie`, or anything containing `token`, `secret`, `password`, `key`,
  `auth`, `session` or `csrf`) is never recorded even when listed, and in
  JSON and form bodies the value of every field whose name looks like a
  secret (`password`, `secret`, `token`, `authorization`, `api_key`, `card`,
  `cvv`, `ssn`, `credential`) is replaced by `[redacted]` before the body is
  cut at 10 KB. Binary and streamed bodies are not read.
- The recording is sent to `POST ${endpoint}/v1/rum/replay` every five
  seconds, when it reaches 512 KB, and when the page is hidden, loses focus
  or is left, compressed with gzip where the browser has
  `CompressionStream`. While the page is hidden, everything that waits is
  sent, one segment after the other. The last seconds before a tab is
  closed can still be lost when they do not fit a request the browser
  finishes after the page is gone (60 KB). The first snapshot of a page carries
  all of its styles and is sent whole, as one segment of up to 18 MB before
  compression and 4 MB after; a page heavier than that is not recorded.
- Compression runs in a worker, so it takes no time from the page's main
  thread. The worker is part of the bundle and starts from a `blob:` URL
  with the first segment. Where it cannot start or does not answer,
  segments are compressed on the main thread instead, and none is lost.
  `compressionWorker: false` never starts one.
- A recording stops after 60 minutes, when the endpoint refuses it (401, 403,
  413, 422, 429), or when a segment still fails after three more tries, 5,
  10 and 30 seconds apart. A recording with a hole cannot be played, so the
  recorder stops instead of skipping a segment.
- Recording costs time on the main thread: one pass over the DOM for every
  snapshot (at the start and once a minute) and a mutation observer.
  `onErrorSampleRate` pays that cost for sessions that are then thrown away.

## Content Security Policy

If the page sets a Content Security Policy, allow the ingest origin in
`connect-src`:

```
Content-Security-Policy: connect-src 'self' https://ingest.example.com
```

If you load the script build from a CDN, also allow that origin in
`script-src`. The SDK does not use `eval`, inline scripts or images.

Session replay compresses in a worker started from a `blob:` URL. A policy
with `worker-src`, or without it a `script-src` or `default-src`, that does
not list `blob:` blocks the worker: the browser reports one violation and
the recorder compresses on the main thread from then on. Either allow it:

```
Content-Security-Policy: worker-src 'self' blob:
```

or pass `replay({ compressionWorker: false })` and no worker is started.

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
`POST /v1/rum` and, for session replay, `POST /v1/rum/replay`. A replay
request can be 2 MB: raise the proxy's body limit for that path
(`client_max_body_size 2m;` in nginx).

## Development

```sh
pnpm --filter apilens-browser-sdk check   # typecheck
pnpm --filter apilens-browser-sdk test    # unit tests (vitest, happy-dom)
pnpm --filter apilens-browser-sdk build   # ESM, CJS and the script build in dist/
pnpm --filter apilens-browser-sdk size    # gzip size of the ESM and script builds, with and without replay
```

## License

MIT
