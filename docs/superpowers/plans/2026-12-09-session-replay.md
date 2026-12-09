# Session replay: phased plan

Design: [ADR 0020](../../adr/0020-session-replay.md). Builds on real user monitoring ([ADR 0019](../../adr/0019-real-user-monitoring.md), [plan](2026-12-08-real-user-monitoring.md)).

## How a recording travels

```
browser page
  apilens-browser-sdk          session id, views, fetch calls, errors  ->  POST /v1/rum
  apilens-browser-sdk/replay   rrweb recorder -> 5 s segments, gzip     ->  POST /v1/rum/replay
                                                                              |
ingest role     browser key + origin check, quota, size and inflate caps     |
                pipeline batcher (flushed by bytes)                           v
ClickHouse      rum_replay_segments (one row per segment, payload ZSTD)   rum_events
                                                                              |
query role      GET /api/v1/rum/replays                 list, from segment metadata + rum_events
                GET /api/v1/rum/replays/{id}            summary, segment index, session events
                GET /api/v1/rum/replays/{id}/segments   recorder events, paged by bytes
                                                                              |
console         /project/{p}/replays            list
                /project/{p}/replays/{id}       player (rrweb replayer, sandboxed) + event timeline
```

## Wire contract (`POST /v1/rum/replay?key=apl_pub_...`)

`Content-Type: text/plain`. One JSON header line, `\n`, then the payload.

| Header field | Rule |
|---|---|
| `session_id` | UUID: the RUM session the recording belongs to |
| `segment_id` | 0 to 3999, counted per session with no gaps |
| `replay_type` | `session` (recorded from the start) or `buffer` (kept after an error) |
| `encoding` | `gzip` or `identity`: how the payload after the newline is encoded |
| `started_at`, `ended_at` | Time span of the segment's events, within the window every ingest endpoint accepts |
| `events` | Recorder events in the payload, 1 or more |
| `full_snapshot` | Whether the segment holds a full DOM snapshot |
| `sdk`, `environment`, `release` | As on `POST /v1/rum` |

The payload, inflated, is a JSON array of recorder events. Limits: 2 MiB per request, 16 MiB inflated. Answer `200 {"accepted": 1}`. Errors use the ingest error body: 401 `invalid_key`, 403 `origin_not_allowed`, 413 `payload_too_large`, 422 `validation_error`, 429 with `Retry-After`.

## Phases

| Phase | What | State |
|---|---|---|
| R0 | ADR and this plan | done |
| R1 | `rum_replay_segments`, retention key `rum_replays`, purge | done |
| R2 | `POST /v1/rum/replay` on the ingest role | done |
| R3 | `apilens-browser-sdk/replay`: recorder, sampling modes, masking, segment transport | done |
| R4 | Read API: list, one recording with its events, segments | done |
| R5 | Console: Session replay list | done |
| R6 | Console: player with the session's event timeline, live follow | done |
| R7 | Replay link from an error and from a request's trace; filter the list by view, error and user agent | next |
| R8 | Object store backend for payloads behind the segment read | when an install needs it |
| R9 | Billing meter for recorded sessions (pricing plan) | before Cloud ships it |

Not planned: canvas and WebGL recording, cross-origin iframes, console and network body capture, heatmaps, click analytics.

## Checks per phase

- Go: `go build ./...`, `go vet -tags integration ./...`, unit tests of `internal/ingest`, integration tests of `internal/pipeline` and `internal/query` for the new table and endpoints.
- OpenAPI: `go run ./cmd/apilens openapi` matches `api/openapi/apilens.v1.json`.
- SDK: `pnpm test`, `pnpm check`, `pnpm build` in `packages/sdk-browser`; the main bundle must not grow.
- Console: `tsc --noEmit`, `vitest run`, and a recording played end to end against a local stack.
