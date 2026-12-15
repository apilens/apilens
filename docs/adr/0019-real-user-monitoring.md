# 0019 — Real user monitoring: sessions, views and browser events on a public write-only key

**Context.** APILens sees an API from the server: requests, spans, logs, runtime. It does not see what the person in front of the browser got. A request that took 80 ms on the server says nothing about a page that took six seconds to paint, a fetch that never reached the edge, or a script error after the response arrived. ADR 0012 left browser traces out ("not a general APM") and the trace plan repeated it (T8). This ADR reverses that one line, for one reason: the browser is the caller of the API, and the page view is the context an API request ran in. Everything here is tied back to the API request through the trace id.

Research behind the decision: the browser SDK and ingestion of a widely used error-tracking platform (envelopes, a relay tier, the transaction and span-streaming models, web vitals, replay), Datadog RUM, Grafana Faro, PostHog, the OpenTelemetry browser SDK and the `web-vitals` library.

What that platform gets right, and is adopted:
- A public key in the page is a write-only identifier, not a secret. The allowed-origins list is hygiene, not authentication: `Origin` is trivially forged outside a browser.
- Requests are "simple" in the CORS sense (`text/plain`, no custom headers, key in the URL), so the browser sends no preflight.
- Data is flushed when the page becomes hidden. `unload` and `beforeunload` are unreliable and break the back/forward cache.
- The SDK reports what it dropped and why, so a gap is explained, not silent.
- Web vitals are finalised late (on hidden, on the next navigation) and capped for plausibility.
- Trace context is handed to the backend in a header sent only to an allow list of targets, same origin by default.

What it does that is not copied:
- The transaction model: one root span that must end, or everything under it is lost. The platform itself is moving to span streaming.
- Three stacked sampling layers (SDK, Relay dynamic sampling, replay) and a 100% tracing default in the setup wizard.
- Capturing full query strings and client IPs by default.
- A monolithic SDK where tracing, replay and feedback ride in one bundle.
- Its own proprietary trace header (plus `baggage`) next to the W3C one.
- Session replay. It is the largest cost in bundle size, main-thread time, storage and privacy review, and it is not about the API.

The shape that is adopted is the one Datadog, Faro and PostHog converge on: session > view > events. OpenTelemetry's browser SDK is still experimental and its browser conventions are in development, so it is not the foundation; its names are used where they exist.

**Decision.**

*Data model.*
- A **session** is one person's visit: a random UUID kept in `sessionStorage`, ended by 15 minutes without activity or after 4 hours. It is per tab. No cookie and no cross-session identifier is set.
- A **view** is one page as the user saw it: a document load or a client-side route change. It has a random id, a name (the route template, `/orders/{id}`, never the raw URL) and a path.
- Four event types hang off a view, each one row in `rum_events`:
  - `view`: the view started, with how it was reached (`navigate`, `reload`, `back_forward`, `route_change`, `restore`).
  - `vital`: one Core Web Vital for the view: `LCP`, `INP`, `CLS`, `FCP`, `TTFB`. LCP, FCP and TTFB belong to a document load; INP and CLS to every view. A vital is re-reported when its value changes, with the same event id, and readers take the last value per id.
  - `resource`: one `fetch` or `XMLHttpRequest` call: method, host, path, status, duration and the trace id it was sent with.
  - `error`: an uncaught error or unhandled rejection: type, message, stack, and whether it was handled.
- There is no transaction and no browser span tree. The link to the backend is the `trace_id` on a `resource` event, which is the trace id of the API request it caused.
- Session replay, long tasks, user actions (clicks) and static asset timing are out of scope for this ADR. Session replay was added later as an opt-in module: [ADR 0020](0020-session-replay.md).

*Trace link.*
- The SDK adds a W3C `traceparent` header to fetch and XHR calls whose URL is same-origin or matches `traceTargets`. It never adds it anywhere else: a custom header on a cross-origin call forces a preflight and needs the API to allow the header.
- The flag is `01`. Per ADR 0018 the backend does not follow the browser's flag: the API owner's rate decides what detail is kept. The request row is never sampled and carries the trace id, so a `resource` event always finds its request; it finds the stored trace when the backend kept one.
- No APILens-specific header is sent.

*Browser keys.*
- A new key scope, `rum`. It is exclusive: a key with `rum` carries no other scope, so it cannot read data and cannot send server telemetry, and a server key cannot send browser events.
- A browser key has the prefix `apl_pub_`, is limited to exactly one app and has a list of allowed origins (at least one). Origins are exact (`https://app.example.com`) or a wildcard for sub-domains (`https://*.example.com`). It never creates apps.
- The key is meant to be public. What limits abuse is the scope, the one app, the origin list, the per-key rate limit, the project quota and the size caps; revoking and replacing it is cheap.

*Endpoint.*
- `POST /v1/rum?key=<browser key>` on the ingest role.
- The body is one JSON document sent as `text/plain` (or `application/json`): batch fields (`sdk`, `environment`, `release`, `session_id`, `sample_rate`, `dropped`) and `events`. It is not compressed: `Content-Encoding` is not a CORS-safelisted header.
- Caps: 256 KiB per body and 200 events per body. The SDK keeps a batch under 48 KiB so it fits `sendBeacon` and `fetch` with `keepalive`.
- The `Origin` header must match the key's list; a request without it, or from another origin, is answered 403 `origin_not_allowed`. An allowed origin is echoed in `Access-Control-Allow-Origin`, without credentials. `OPTIONS /v1/rum` answers a preflight for callers that do send one.
- Events are validated one by one, like every batch endpoint: valid ones are stored, the answer lists the invalid ones.
- The project quota and the key's rate limit apply as for any signal. A paused project refuses the key.
- Privacy: the client IP is not stored and not recorded as the key's last use. The `User-Agent` is reduced at the edge to browser family and major version, operating system and device class, and then dropped. URLs are stored as host and path; the query string and fragment are removed in the SDK and again at the edge.

*Storage.*
- One ClickHouse table, `rum_events`, ordered `(project_id, app_id, type, timestamp)`, partitioned by day, with bloom filters on `session_id`, `view_id` and `trace_id`.
- Retention key `rum_events`, 30 days by default (1 to 3650).
- `sampling_weight` is stored per event, `1 / sample_rate` of the session, as ADR 0018 does for spans, so counts can be extrapolated when sessions are sampled.
- Rollups (web vitals per view and hour, a session index) come with the first pages that read them, not before.

*SDK.*
- A new package, `packages/sdk-browser` (`apilens-browser-sdk`). It is separate from the Node SDK: no Node APIs, no shared runtime code, its own bundle budget.
- It embeds `web-vitals` and nothing else. No framework adapters in the first version; a single-page app that uses the History API is followed automatically, and `startView(name)` names a route.
- Sampling is per session (`sessionSampleRate`, default 1): a session is in or out as a whole, so a view is never half recorded.
- Transport: a queue flushed every 5 seconds, at 50 events or 48 KiB, and when the page becomes hidden (`visibilitychange`, and `pagehide` for Safari). On hidden it uses `sendBeacon`, otherwise `fetch` with `keepalive`. It never registers `unload` or `beforeunload`.
- A failed send is retried once on the next flush, then counted as dropped. Drop counts ride on the next batch.
- Errors from browser extensions and the opaque `Script error.` are not sent.
- `beforeSend(event)` lets the application change or discard any event.

**Consequences.**
- A page view shows which API requests it made and how long the person waited for each; an API request shows which page asked for it.
- A browser key can be abused to write junk into one app's browser data up to its rate limit. It cannot read anything, touch server data or other apps. That is the same exposure every RUM product accepts.
- Ad blockers and privacy extensions block third-party telemetry hosts. A first-party path (the customer proxies `/v1/rum` on their own domain) is the known fix; the SDK takes any `endpoint`, the proxy recipe is documentation.
- CLS is Chromium-only and INP needs an interaction, so vitals are sparser than views. Numbers are per browser family where that matters.
- Vitals are judged at the 75th percentile against the standard thresholds (LCP 2.5 s / 4 s, INP 200 ms / 500 ms, CLS 0.1 / 0.25, FCP 1.8 s / 3 s, TTFB 0.8 s / 1.8 s). That is a query-side decision and can change without new data.
- Without source maps a production stack is minified. Source map upload is a later phase.
- ADR 0012's "no browser traces" stands in the narrow sense: the browser sends no spans. The trace plan's T8 line "no browser traces" is superseded by this ADR for page views, vitals, fetch calls and errors.
- Billing has no meter for browser events yet; the pricing plan needs one before Cloud ships this.

**Phases.** See `docs/superpowers/plans/2026-12-08-real-user-monitoring.md`.
