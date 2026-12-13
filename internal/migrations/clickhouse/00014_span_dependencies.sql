-- Spans as the one trace primitive (ADR 0012). Every span says which API
-- request it belongs to and, when it is a call to a dependency, which one:
--   root_method, root_path  the endpoint of the request the span ran in
--                           (route template), stamped by the SDK;
--   consumer_id, consumer_group  that request's consumer;
--   attribution     'request', 'job' or '' (not known);
--   dep_kind        'db', 'http', 'cache', 'queue' or '' (not a dependency
--                   call), whatever the span's own kind says ('db' from an
--                   SDK, 'client' from OpenTelemetry);
--   dep_system      what is called: 'postgresql', 'redis', 'http', ...;
--   dep_target      which one: the database name or the remote host;
--   dep_operation   the verb: SELECT, INSERT, GET, POST, ...
-- The dep_* columns are normalised at ingest (internal/ingest/deps.go) with
-- the same rules as a request's dependency summary, so a span and the exact
-- numbers in api_deps_* name a dependency the same way.
-- Defaults keep existing rows and spans from older SDKs meaning "not known".

-- ClickHouse DDL is not transactional; every statement is idempotent instead.
-- +goose NO TRANSACTION

-- +goose Up
ALTER TABLE api_spans ADD COLUMN IF NOT EXISTS root_method LowCardinality(String);
ALTER TABLE api_spans ADD COLUMN IF NOT EXISTS root_path String;
ALTER TABLE api_spans ADD COLUMN IF NOT EXISTS consumer_id String;
ALTER TABLE api_spans ADD COLUMN IF NOT EXISTS consumer_group LowCardinality(String);
ALTER TABLE api_spans ADD COLUMN IF NOT EXISTS attribution LowCardinality(String);
ALTER TABLE api_spans ADD COLUMN IF NOT EXISTS dep_kind LowCardinality(String);
ALTER TABLE api_spans ADD COLUMN IF NOT EXISTS dep_system LowCardinality(String);
ALTER TABLE api_spans ADD COLUMN IF NOT EXISTS dep_target String;
ALTER TABLE api_spans ADD COLUMN IF NOT EXISTS dep_operation LowCardinality(String);

-- +goose Down
ALTER TABLE api_spans DROP COLUMN IF EXISTS dep_operation;
ALTER TABLE api_spans DROP COLUMN IF EXISTS dep_target;
ALTER TABLE api_spans DROP COLUMN IF EXISTS dep_system;
ALTER TABLE api_spans DROP COLUMN IF EXISTS dep_kind;
ALTER TABLE api_spans DROP COLUMN IF EXISTS attribution;
ALTER TABLE api_spans DROP COLUMN IF EXISTS consumer_group;
ALTER TABLE api_spans DROP COLUMN IF EXISTS consumer_id;
ALTER TABLE api_spans DROP COLUMN IF EXISTS root_path;
ALTER TABLE api_spans DROP COLUMN IF EXISTS root_method;
