-- Inbound filters: per-project rules the ingest edge applies to request
-- records before anything is stored or counted. Matching records are dropped
-- and counted by reason (filtered_health_check, filtered_bot,
-- filtered_localhost, filtered_path, filtered_ip) in the per-app ingest
-- counters. One row per project; a project without a row uses the defaults
-- (health checks and bots on, localhost off, no custom rules).
--
--   health_checks  drop requests to /health, /healthz, /ready, /ping and the like
--   bots           drop requests whose user agent is a crawler or uptime monitor
--   localhost      drop requests from a loopback client IP (127.0.0.0/8, ::1)
--   paths          glob patterns ('*' within a segment, '**' across)
--   ips            IP addresses or CIDR ranges of the client
--
-- updated_by is the user who last saved the row.

-- +goose Up
CREATE TABLE IF NOT EXISTS inbound_filters (
    project_id    uuid        PRIMARY KEY REFERENCES projects (id),
    health_checks boolean     NOT NULL DEFAULT true,
    bots          boolean     NOT NULL DEFAULT true,
    localhost     boolean     NOT NULL DEFAULT false,
    paths         text[]      NOT NULL DEFAULT '{}',
    ips           text[]      NOT NULL DEFAULT '{}',
    updated_at    timestamptz NOT NULL DEFAULT now(),
    updated_by    uuid        REFERENCES users (id) ON DELETE SET NULL
);

-- +goose Down
DROP TABLE IF EXISTS inbound_filters;
