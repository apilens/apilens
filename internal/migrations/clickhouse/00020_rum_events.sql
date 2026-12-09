-- Browser events (ADR 0019, real user monitoring). The browser SDK sends what
-- a person's browser saw: page views, web vitals, fetch/XHR calls and
-- uncaught errors. One row is one event; `type` says which columns are set.
--
--   session_id  one person's visit in one tab (random, kept in sessionStorage)
--   view_id     one page as the user saw it: a document load or a route change
--   view_name   the route template ("/orders/{id}"); view_path is the path
--   event_id    the SDK's id of the event. A vital is sent again when its
--               value changes, under the same event_id: readers take the row
--               with the latest received_at per (view_id, event_id)
--
--   type = 'view'      navigation_type, referrer_host
--   type = 'vital'     vital_name (LCP, INP, CLS, FCP, TTFB), vital_value
--                      (milliseconds; CLS is a unitless score)
--   type = 'resource'  method, url_host, url_path, status_code (0: no
--                      response), duration_ms, trace_id, span_id. trace_id is
--                      the trace of the API request the call caused
--   type = 'error'     error_type, message, stack, handled
--
-- No client IP and no raw User-Agent is stored: the edge reduces the
-- User-Agent to browser_name, browser_version (major), os_name and
-- device_type. URLs are host and path only.
--
-- sampling_weight is 1 / the session's sample rate: sum it to estimate how
-- many events there were when sessions are sampled.

-- ClickHouse DDL is not transactional; every statement is idempotent instead.
-- +goose NO TRANSACTION

-- +goose Up
CREATE TABLE IF NOT EXISTS rum_events
(
    project_id      UUID,
    app_id          UUID,
    environment     LowCardinality(String),
    timestamp       DateTime64(3, 'UTC'),
    received_at     DateTime64(3, 'UTC') DEFAULT now64(3),
    type            LowCardinality(String),
    event_id        String,
    session_id      UUID,
    view_id         UUID,
    view_name       String,
    view_path       String,
    navigation_type LowCardinality(String),
    referrer_host   String,
    vital_name      LowCardinality(String),
    vital_value     Float64,
    method          LowCardinality(String),
    url_host        String,
    url_path        String,
    status_code     UInt16,
    duration_ms     Float64,
    trace_id        String,
    span_id         String,
    error_type      String,
    message         String,
    stack           String CODEC(ZSTD(3)),
    handled         UInt8,
    attributes      Map(String, String),
    release         LowCardinality(String),
    sdk_name        LowCardinality(String),
    origin          LowCardinality(String),
    browser_name    LowCardinality(String),
    browser_version LowCardinality(String),
    os_name         LowCardinality(String),
    device_type     LowCardinality(String),
    sampling_weight Float64 DEFAULT 1,
    INDEX idx_session session_id TYPE bloom_filter(0.01) GRANULARITY 1,
    INDEX idx_view view_id TYPE bloom_filter(0.01) GRANULARITY 1,
    INDEX idx_trace trace_id TYPE bloom_filter(0.01) GRANULARITY 1
)
ENGINE = MergeTree
PARTITION BY toDate(timestamp)
ORDER BY (project_id, app_id, type, timestamp)
TTL toDateTime(timestamp) + INTERVAL 30 DAY
SETTINGS ttl_only_drop_parts = 1;

-- +goose Down
DROP TABLE IF EXISTS rum_events;
