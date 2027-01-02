# 0003 — Ingest: v1 wire compatibility, OTLP, pluggable sink

**Context.** Existing SDKs (apilenss ≤ 0.4, JS, Java) post JSON to `/v1/{requests,logs,traces,deploys}` with `X-API-Key`. Teams already instrumented with OpenTelemetry should not need our SDK. v1 wrote synchronously to ClickHouse with no buffer.

**Decision.**
- The edge keeps the v1 JSON contract byte-for-byte, including normalisation and limits, so SDK users notice nothing.
- It adds OTLP/HTTP at `/otlp/v1/{traces,logs}` (protobuf and JSON), with app selection by resource attribute and partial-success rejection for unknown apps.
- Rows go through a `Sink`. `direct` (M1) group-commits batches with native columnar inserts and returns 503 + Retry-After under backpressure. `kafka` (M3) publishes protobuf batches (`proto/apilens/event/v1`) for writer roles, the same split Grafana Tempo and Mimir 3 use.
- API keys and apps resolve from in-process caches; there are no per-request calls to other services.

**Revisit if** a self-hosted install needs durability across process crashes before Kafka is configured; then add the local disk spool planned for M3.

**Update 2027-01-02.** The `direct` sink now has the disk spool (`sink.spool_dir`, `sink.spool_max_bytes`, 1 GiB by default; 0 turns it off). A batch whose insert still fails after `sink.retry_window` is written to a local file (fsynced) and answered as stored; a replayer inserts the files, oldest first, once ClickHouse is back. While files wait, new batches spool after one failed attempt instead of holding their callers for the whole window. Every batch carries an `insert_deduplication_token` that its retries and its replay reuse, and the telemetry tables and the rollups their materialized views fill have `non_replicated_deduplication_window` set (ClickHouse migration 00028), so a repeat is stored once. Batch keys (`Idempotency-Key`) make SDK retries idempotent at the edge, and `ingest_outcomes` (migration 00027) keeps what the edge did with every record for 400 days. The spool covers a ClickHouse outage and a restart with a persistent volume; with `sink.ack=enqueue`, batches still queued in memory are lost if the process dies, and Kafka remains the answer for many ingest nodes.
