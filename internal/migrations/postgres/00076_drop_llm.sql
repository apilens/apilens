-- AI call observability (ADR 0011) is removed, to be designed again from
-- scratch. This drops what migrations 00052, 00053 and 00072 added for it:
--
--   organizations.store_llm_content, projects.store_llm_content and
--   projects.llm_content_epoch    the content capture switches
--   llm_price_overrides           a project's own LLM prices
--   alert_rule_state.unpriced_calls, .pricing_degraded
--                                 ai_spend_usd evaluation state
--   the ai_* alert metrics        rules that watch them are deleted first
--                                 (their state goes with them through the
--                                 existing foreign keys)

-- +goose Up
DELETE FROM alert_rules
    WHERE metric IN ('ai_spend_usd', 'ai_calls_per_request', 'ai_error_rate', 'ai_ttft_p95');
ALTER TABLE alert_rules
    DROP CONSTRAINT IF EXISTS alert_rules_metric_check,
    ADD CONSTRAINT alert_rules_metric_check CHECK (metric IN (
        'traffic', 'errors', 'error_rate',
        'server_errors', 'server_error_rate', 'client_errors', 'client_error_rate',
        'p50', 'p75', 'p95', 'apdex', 'unique_consumers',
        'cpu_pct_of_limit', 'memory_pct_of_limit', 'cpu_throttled_ratio',
        'event_loop_p99_ms', 'gc_pause_pct', 'oom_kills', 'restarts',
        'dependency_p95', 'dependency_error_rate', 'db_time_per_request'));
ALTER TABLE alert_rule_state
    DROP COLUMN IF EXISTS unpriced_calls,
    DROP COLUMN IF EXISTS pricing_degraded;
DROP TABLE IF EXISTS llm_price_overrides;
ALTER TABLE projects
    DROP COLUMN IF EXISTS llm_content_epoch,
    DROP COLUMN IF EXISTS store_llm_content;
ALTER TABLE organizations
    DROP COLUMN IF EXISTS store_llm_content;

-- +goose Down
-- The schema comes back empty: overrides, switches and AI alert rules
-- deleted on the way up are not restored.
ALTER TABLE organizations
    ADD COLUMN IF NOT EXISTS store_llm_content boolean NOT NULL DEFAULT true;
ALTER TABLE projects
    ADD COLUMN IF NOT EXISTS store_llm_content boolean NOT NULL DEFAULT true,
    ADD COLUMN IF NOT EXISTS llm_content_epoch bigint NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS llm_price_overrides (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id     uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    provider       text NOT NULL CHECK (provider <> '' AND provider = lower(provider) AND length(provider) <= 64),
    model          text NOT NULL DEFAULT '' CHECK (model = lower(model) AND length(model) <= 256),
    operation      text NOT NULL DEFAULT '' CHECK (operation = lower(operation) AND length(operation) <= 64),
    kind           text NOT NULL CHECK (kind IN ('discount', 'price')),
    discount_pct   double precision,
    rates          jsonb,
    effective_from date NOT NULL DEFAULT DATE '1970-01-01',
    note           text NOT NULL DEFAULT '' CHECK (length(note) <= 200),
    created_by     uuid REFERENCES users (id) ON DELETE SET NULL,
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT llm_price_overrides_shape_check CHECK (
        (kind = 'discount' AND discount_pct > 0 AND discount_pct <= 100 AND rates IS NULL)
        OR (kind = 'price' AND discount_pct IS NULL AND rates IS NOT NULL AND model <> '')),
    CONSTRAINT llm_price_overrides_key UNIQUE (project_id, provider, model, operation, effective_from)
);
ALTER TABLE alert_rule_state
    ADD COLUMN IF NOT EXISTS unpriced_calls bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS pricing_degraded boolean NOT NULL DEFAULT false;
ALTER TABLE alert_rules
    DROP CONSTRAINT IF EXISTS alert_rules_metric_check,
    ADD CONSTRAINT alert_rules_metric_check CHECK (metric IN (
        'traffic', 'errors', 'error_rate',
        'server_errors', 'server_error_rate', 'client_errors', 'client_error_rate',
        'p50', 'p75', 'p95', 'apdex', 'unique_consumers',
        'cpu_pct_of_limit', 'memory_pct_of_limit', 'cpu_throttled_ratio',
        'event_loop_p99_ms', 'gc_pause_pct', 'oom_kills', 'restarts',
        'ai_spend_usd', 'ai_calls_per_request', 'ai_error_rate', 'ai_ttft_p95',
        'dependency_p95', 'dependency_error_rate', 'db_time_per_request'));
