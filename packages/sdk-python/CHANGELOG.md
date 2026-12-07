# Changelog

## Unreleased

- Dependency summary and slow traces (ADR 0012): every request record carries
  `deps`, the database statements and outbound HTTP calls the request made,
  counted per dependency (kind, system, database or host, operation) with
  calls, total and slowest time, and errors. It is never sampled, so time per
  dependency is exact at any `sample_rate`; at most 50 groups per request, the
  rest folded into one `other` group per kind. Statement text, URLs and
  parameters are not part of it. Spans now carry the request they ran in
  (`attribution: "request"`, `root_method`, `root_path`, `consumer_id`,
  `consumer_group`). A request slower than twice its endpoint's recent p95,
  and slower than 1 s, keeps its spans even when sampling dropped its detail
  (its headers and bodies stay dropped). New options `capture_dependencies`
  (`APILENS_CAPTURE_DEPENDENCIES`, default on) and `keep_slow_traces`
  (`APILENS_KEEP_SLOW_TRACES`, default on).
