# Real user monitoring: phased plan

Design: [ADR 0019](../../adr/0019-real-user-monitoring.md).

## Wire contract (`POST /v1/rum?key=apl_pub_...`)

```json
{
  "sdk": "apilens-browser-sdk/0.1.0",
  "environment": "production",
  "release": "web@1.4.2",
  "session_id": "0b9f6a1e-6d0f-4c58-9c5e-3f2a1b7c9d10",
  "sample_rate": 1,
  "dropped": { "queue_full": 3, "send_failed": 12 },
  "events": [
    { "type": "view", "id": "…", "timestamp": "2026-12-08T10:00:00.000Z",
      "view_id": "…", "view_name": "/orders/{id}", "view_path": "/orders/42",
      "navigation_type": "navigate", "referrer_host": "www.google.com" },
    { "type": "vital", "id": "v5-1733652000000-123", "timestamp": "…",
      "view_id": "…", "view_name": "/orders/{id}", "view_path": "/orders/42",
      "name": "LCP", "value": 1830.5, "navigation_type": "navigate" },
    { "type": "resource", "id": "…", "timestamp": "…",
      "view_id": "…", "view_name": "/orders/{id}", "view_path": "/orders/42",
      "method": "GET", "url_host": "api.example.com", "url_path": "/v1/orders/42",
      "status_code": 200, "duration_ms": 84.2,
      "trace_id": "4bf92f3577b34da6a3ce929d0e0e4736", "span_id": "00f067aa0ba902b7" },
    { "type": "error", "id": "…", "timestamp": "…",
      "view_id": "…", "view_name": "/orders/{id}", "view_path": "/orders/42",
      "error_type": "TypeError", "message": "x is undefined", "stack": "…", "handled": false,
      "attributes": { "component": "cart" } }
  ]
}
```

Rules the edge enforces:

- `session_id` and every `view_id` are UUIDs. `id` is 1 to 64 characters.
- `type` is one of `view`, `vital`, `resource`, `error`.
- `timestamp` is within the window every ingest endpoint accepts.
- `vital`: `name` is one of `LCP`, `INP`, `CLS`, `FCP`, `TTFB`; `value` is finite and not negative. A value over the plausibility cap (60 s for the timings, 100 for CLS) is invalid.
- `resource`: `method` is set; `trace_id` and `span_id` are W3C hex or absent; `status_code` 0 means the call never got a response.
- `error`: `message` or `error_type` is set.
- `dropped` reasons are a closed set: `queue_full`, `send_failed`, `rejected`, `event_too_large`, `error_limit`. Anything else is counted as `other`; a count that is not a positive number is ignored.
- An event carries at most 20 attributes; more are cut.
- Answer: `200 {"accepted": n, "invalid": n, "errors": [{"index": i, "reason": "…"}]}`.

## Phases

| Phase | What | State |
|---|---|---|
| P0 | ADR, `rum` key scope with origins and `apl_pub_` prefix, `POST /v1/rum`, `rum_events`, retention and purge, `packages/sdk-browser` | this branch |
| P1 | Read API: web vitals per view (p75 and rating), views list, view detail with its resources and errors, resource → request/trace link. Section flag `rum` | next |
| P2 | UI, one component at a time: browser key creation in Project settings, then the RUM pages | after P1, component by component |
| P3 | Rollups (`rum_vitals_1h`, session index), browser errors grouped into issues on the Errors page | when P1 queries need them |
| P4 | Source map upload with debug ids, first-party proxy recipe, framework route helpers (React Router, Next.js, Vue Router) | later |
| P5 | Billing meter for browser events (pricing plan) | before Cloud ships it |

Session replay has its own design and plan: [ADR 0020](../../adr/0020-session-replay.md), [plan](2026-12-09-session-replay.md).

Not planned: heatmaps, click tracking, browser span trees.
