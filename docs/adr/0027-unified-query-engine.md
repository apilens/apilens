# 0027 — One query engine: a registry of datasets, one query document, a guarded printer, one executor

**Context.** ADR 0004 promised "one Go query compiler that accepts a typed DSL, injects the tenant predicate, refuses to run without one, and executes read-only with per-tenant limits". It was never built. `internal/query` grew instead to about 110 hand-written ClickHouse reads:

- **At least seven filter grammars** over the same `api_requests` columns: the Explore `field:op:value` conditions, the one-value request log parameters copied into the timeline and exports, Traffic's `RouteInput` with its own status parser, the endpoint pages' status ranges, the consumers page's parameters, and more in the UI.
- **Field knowledge in four Go maps plus a UI mirror**, kept in step by convention.
- **The tenant predicate written by hand in 18 files**, though `tenantFilter` claims to be "the only way" a WHERE starts.
- **Limits on 66 of 136 ClickHouse calls**, with `result_overflow_mode=break` truncating results silently, and no query tagged with its project.

Each new module added another grammar. And there is no surface an AI agent can query safely.

Research behind the decision (`reports/Unified query engine for apiLens.md`) looked at how observability query builders, semantic layers, ClickHouse-backed SQL dialects, data-source plugin SDKs and shipping MCP servers structure the path from a query to SQL. All of them follow the same backbone: a model of datasets and typed fields; a declarative spec; one resolution pass, where an unknown name cannot be printed; a plan; a dialect printer that emits SQL plus parameters; execution with limits; and a typed result. The research also found two warnings:

- A filter written as a condition array that cannot say OR forced one product into a rewrite that migrated every stored query.
- Every tenant leak in the metadata-driven framework studied came from a query path that skipped the one place permissions were applied.

**Decision.**

- **A registry of datasets** (`internal/query/schema`), declared in Go:
  - Each dataset declares its tenant column, its sources (one raw table and its rollups, with grain, retention and longest span), its fields and its named measures.
  - Each field has a type, a unit, its operators, a description and synonyms, and the fixed SQL it renders.
  - Datasets register at wiring time through the public facade `pkg/apilens/query`.
  - The core `requests` dataset (`internal/query/datasets/requests`) uses the same types. A module (logs, traces, RUM) registers its own dataset from its own package, so removing a module never touches core.
- **One versioned query document** (`internal/query/spec`). Its fields are `v, dataset, request_type (raw | timeseries | scalar | facet), time, filters, where, select, aggregations, group_by, order, limit, offset, cursor, step, search`. The names follow what models already expect.
  - Decoding is strict: an unknown key is an error naming the closest known one.
  - A stored document keeps its `v`, and `spec.Upgrade` brings an old one forward. No stored row is ever rewritten.
- **Two filter syntaxes, one AST** (`internal/query/filter`).
  - `filters` takes the Explore URL's `field:op:value` conditions with their exact grouping: one field's eq (or contains) values are alternatives, everything else is ANDed.
  - `where` takes an expression with AND, OR, NOT, parentheses, `= != > >= < <=`, CONTAINS, IN, BETWEEN, EXISTS, and bare terms that search the dataset's implicit field.
  - **`gt` and `lt` in the legacy syntax keep meaning "at least" and "at most"** and map to `>=` and `<=`. In `where`, `>` and `<` are strict.
  - Every existing URL and saved view has an exact AST equivalent.
- **Resolve is the only place a user string meets the registry** (`internal/query/resolve`). It binds keys, checks operators and values, and bounds the window (31 days, cut to what the data keeps), the limits and the condition count.
  - Errors carry a JSON path and a did-you-mean built from keys and synonyms.
  - The project comes from the caller's credentials, never from the document.
- **The planner** (`internal/query/plan`) generalises the old per-handler `sourceOf`. A rollup answers a query only when all of these hold:
  - it keeps every field the query filters or groups by;
  - every measure has a rollup form;
  - its retention and longest span cover the window;
  - its grain divides the step.

  Otherwise the query reads raw rows, which span at most 7 days. The chosen table and the reason go into the result.
- **The printer makes the tenant guard structural** (`internal/query/chsql`).
  - Every scan goes through one function that writes `project_id = ?` first and refuses to render without a project. That includes the top-N subquery of a grouped timeseries.
  - Identifiers come only from the registry.
  - Result aliases are positional (`m0`, `g0`), because ClickHouse resolves an alias before a same-named column (`sum(requests) AS requests` over a rollup would read itself).
  - Values are bound arguments. The renderer keeps clickhouse-go's client-side `?` binding, which the existing reads already use. Moving to server-side typed parameters, with a fuzzed per-type formatter, is follow-up work.
- **One executor** (`internal/query/exec`). Every engine read runs with:
  - hard limits in one settings map, each of which throws instead of truncating: `max_execution_time`, `max_rows_to_read`, `max_result_rows`, and `readonly=2`;
  - a `query_id`;
  - a JSON `log_comment` with the project, principal, surface, workload and spec fingerprint;
  - a per-project concurrency cap;
  - a `KILL QUERY … ASYNC` backstop when the caller gives up.

  Workloads (interactive, ai, export) have their own limits. The hand-written reads not yet moved keep their `queryCtx` limits, and now carry the same query id and `log_comment` tags.
- **One result shape** (`internal/query/frame`): typed columns of equal length, plus metadata that reports the source, the window, the step, truncation, clamping, the next cursor and the query id.
- **Surfaces are adapters**:
  - `POST /api/v1/query`, `POST /api/v1/query/validate` (with `EXPLAIN ESTIMATE`), `GET /api/v1/datasets`, `GET /api/v1/datasets/{dataset}/fields`, `GET /api/v1/datasets/{dataset}/fields/{field}/values`.
  - The request log, its timeline, facets and exports render their `filter` conditions through the engine. Their SQL is unchanged, which the existing tests prove.
  - Saved views are validated on save: an Explore view's conditions, and a query document under `filter.spec` on any surface.
- **MCP** (`POST /api/v1/mcp`, package `internal/query/mcp`) serves AI agents over the same engine.
  - It is streamable HTTP with JSON responses and no sessions, authenticated by the read key or session.
  - Tools: `list_datasets`, `describe_fields`, `get_field_values`, `run_query` and `validate_query`, all read-only, under the `ai` workload.
  - `run_query` takes the same document as the query API. It answers the frame as structured content, with a text summary and an Explore link a person can open.
  - A bad call comes back as a tool error with the did-you-mean text.
  - A query guide is served as a resource.
- **No raw SQL envelope.** Guarding user SQL would need a dialect parser and printer of its own. An agent that needs SQL can get a bounded export and query it locally.
- **Postgres stays on sqlc.** The engine renders ClickHouse only. Per-project settings held in Postgres (endpoint exclusions, expected status codes, Apdex thresholds) become scope modifiers of the resolved query, applied the same way on every surface. That step is follow-up work: until it lands, the request log, like the engine, does not apply them.
- **A ratchet instead of a ban.** `tenant_guard_test.go` lists the files that still write `project_id = ?` by hand. A new file that does fails the test. A file that stops must leave the list.

**Layout.** The engine lands as sub-packages of `internal/query`. The layout plan moves `internal/query` to `internal/analytics/query` later, as a pure `git mv`. Module datasets go to `internal/features/<module>/dataset.go`, and the MCP server can become its own role.

**Order of what is left.**

1. Port Traffic, the endpoint pages and consumers onto the engine, with old-versus-new tests against seeded ClickHouse. Traffic's `m=` metric conditions become `having`.
2. Scope modifiers from Postgres.
3. Server-side typed parameters.
4. Exports through the `export` workload.
5. Routing every remaining ClickHouse call through `exec`, enforced by a lint.
6. ~~The module datasets as modules return.~~ Done for logs, spans and RUM: `logs` (api_logs), `spans` (api_spans) and `rum` (rum_events) live beside `requests` in `internal/analytics/query/datasets/`, since those signals ship in core; a module outside core still registers through `pkg/apilens/query`. All four read attributes one way, `attr.<key>`, because every signal table now follows one attribute convention (ClickHouse migration 00029): `attributes Map(LowCardinality(String), String)` with every attribute as text, and `attr_number Map(LowCardinality(String), Float64)` with those sent as numbers. Spans and RUM are sampled, so their counts, sums and facets weigh by `sampling_weight` with the trace pages' estimators (`spans.Count`, `spans.Quantiles`, which `span_estimates.go` reads). Left: `api_traces` is not a rollup the planner can use (its rows are traces, not spans, and it counts stored spans unweighted), so trace-level questions still read raw spans; RUM has no vital percentile (a vital is re-sent under one event id, and only the overview's last-value read dedupes it); `run_query`'s Explore link is for requests only.
7. An evaluation set of real Explore questions before the AI surface is promoted.

**Revisit if** a single query must join datasets beyond a `trace_id` link, or agents need free-form SQL often enough to justify a dialect parser.
