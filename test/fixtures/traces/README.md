# Trace fixtures

Fixtures for trace-first observability (ADR 0012,
`docs/adr/0012-trace-first-observability.md`). Ingest, the query layer, the UI
and the SDKs test against these files, so a change of shape shows up in one
place.

## Trace fixtures

One file per trace. A file holds the batches an SDK sends for it, in the wire
format of the JSON ingest API (`internal/ingest/legacy.go`):

```json
{
  "name": "n_plus_one",
  "description": "what happens in the trace",
  "requests":  [ ... ],
  "spans":     [ ... ],
  "logs":      [ ... ],
  "llm_calls": [ ... ]
}
```

| Member | Sent to | As |
|---|---|---|
| `requests` | `POST /v1/requests` | `{"requests": [...]}` |
| `spans` | `POST /v1/traces` | `{"spans": [...]}` |
| `logs` | `POST /v1/logs` | `{"logs": [...]}` |
| `llm_calls` | `POST /v1/llm-calls` | `{"llm_calls": [...]}` |

A member that is absent means the SDK sent nothing there. `name` is the file
name without `.json`. Records name their app in `app_id` (`storefront`,
`billing`); every timestamp is on 2026-10-22 just before 12:00 UTC, and a test
that needs recent data shifts them. Span and trace ids are W3C hex.

| File | What it is |
|---|---|
| `n_plus_one.json` | One list query, then one query per row: 26 `SELECT`s in one request, each a span, one `deps[]` group of 26 calls. |
| `slow_outbound.json` | A request that waits 2.2 s on an outbound HTTP call. Sampled out (`sampled: false`), its spans kept because it is slow. |
| `failed_request.json` | A 500: the failing `INSERT` span, the exception as an `ERROR` log on the same trace, one error in `deps[]`. |
| `sampled_out.json` | A request sampled out: `deps[]` on the request record, no spans, no logs. |
| `multi_service.json` | One trace over two apps; the second app's server span is the child of the first app's outbound call. |
| `llm_call.json` | A request with database calls and one LLM call. The LLM call is in `llm_calls` and has a span; it is not in `deps[]`. |

`internal/ingest/trace_fixtures_test.go` posts every file to the real handlers
and fails on a rejected record, on a field the wire format does not have, and
when a fixture loses the property it is named after.

## `deps_request_fixture.json`: the cross-SDK summary

The dependency calls of one request, and the `deps[]` every SDK must send for
them:

```json
{
  "cases": [
    {
      "name": "...",
      "calls": [ {"kind": "db", "system": "postgres", "target": "shop", "operation": "select", "duration_ms": 1.5, "error": false} ],
      "deps":  [ {"kind": "db", "system": "postgresql", "target": "shop", "operation": "SELECT", "calls": 1, "total_ms": 1.5, "max_ms": 1.5, "errors": 0} ]
    }
  ]
}
```

`calls` are in the order they happen, with the values an instrumentation
reports before any normalisation. `deps` is the exact expected output, in
order:

1. A call's group is its normalised `(kind, system, target, operation)`
   (`internal/ingest/deps.go`; the identity table is
   `internal/ingest/testdata/deps_golden.json`).
2. With 50 groups or fewer, groups are in the order of their first call.
3. With more than 50, the 45 groups with the largest `total_ms` come first,
   largest first; groups with the same total keep the order of their first
   call. The other groups fold into one `(kind, "other", "", "")` group per
   kind, and these come last, in the order their kinds first appear among
   the folded groups read in the same order (largest total first): calls,
   time and errors are summed, `max_ms` is the largest.
4. `total_ms` and `max_ms` are rounded to three decimals when sent. The fold
   orders by the totals before rounding.

The file here is the canonical copy. Each SDK keeps a byte-identical copy and
tests that it is one:

| SDK | Copy | Test |
|---|---|---|
| Python | `packages/sdk-python/tests/data/deps_request_fixture.json` | `tests/test_deps_cross_sdk.py` |
| TypeScript | `packages/sdk-typescript/tests/data/deps_request_fixture.json` | `tests/deps-cross-sdk.test.ts` |
| Java | `packages/sdk-java/src/test/resources/deps_request_fixture.json` | `DepsCrossSdkTest` |

Ingest checks the same file (`TestDepsRequestFixtureMatchesIngest`). To change
it, edit this copy and copy it over the three others.

### Kept out of the fixture

The three SDKs do not agree on these inputs today, so no case uses them. All
values in the file are ASCII, and no duration or sum lands on half a
thousandth.

| Input | Python | TypeScript | Java |
|---|---|---|---|
| A time on half a thousandth, e.g. one call of `0.0045` ms | `0.004` | `0.005` | `0.005` |
| No-break space (U+00A0) around `kind` or `system` | trimmed | trimmed | kept: `kind` becomes `other`, `system` `_postgres_` |
| Next line (U+0085) around `system` | trimmed | kept (`_postgres_`) | kept (`_postgres_`) |
| U+FEFF around `target` | kept | trimmed | kept |
| Characters outside the BMP in `system` (ten emoji) | 10 `_` | 20 `_` | 10 `_` |
| `target` longer than 255 characters outside the BMP | 255 characters | 255 UTF-16 units | 255 characters |

Ingest (Go) agrees with Python on all but the first row; it does not round.

An SDK and ingest also differ in three places. The first is visible in the
fold case and is asserted by `TestDepsRequestFixtureMatchesIngest`:

- An SDK's folded HTTP group is `("http", "other", "", "")`; ingest stores it
  as `("http", "http", "", "")`, because the system of an HTTP group is always
  `http`. Ingest's own fold of more than 50 groups keeps `other`.
- `operation` `straße`: the SDKs upper-case it to `STRASSE`, ingest reads
  `OTHER`.
- `system` `İngres` (U+0130): the SDKs send `i_ngres`, ingest reads `ingres`.

## Storage check

`storage_integration_test.go` (build tag `integration`, needs Docker) loads
the trace fixtures into ClickHouse and logs the bytes of the dependency
columns; the numbers in ADR 0012 come from it. It measures and asserts
nothing about size.

```sh
go test -tags=integration -count=1 -v -run TestDependencyStorage ./test/fixtures/traces/
```
