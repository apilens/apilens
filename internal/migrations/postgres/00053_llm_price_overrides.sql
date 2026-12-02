-- AI pricing overrides (ADR 0011, plan P9.1, spec C1, C5, C6): a project's
-- own prices for LLM calls, applied at read time ahead of the vendored price
-- catalog, so every surface agrees and past calls reprice when an override
-- changes. Cost is never stored.
--
--   kind discount  discount_pct (0 < pct <= 100) off the list price; model
--                  '' means every model of the provider. An unpriced model
--                  stays unpriced.
--   kind price     the project's own rates (jsonb, USD per million tokens by
--                  bucket: input, cache_read, cache_write_5m, cache_write_1h,
--                  output, reasoning, audio_in, audio_out, image_in, plus
--                  units {kind: USD per unit}); prices custom and self-hosted
--                  models the catalog does not know. Needs a model.
--
-- operation '' means any operation. effective_from is the first UTC day the
-- override applies to; 1970-01-01 means all history.
--
-- The same migration lets alert rules watch LLM calls (plan P9.3):
--
--   ai_spend_usd          USD the window's LLM calls cost (priced at read
--                         time, overrides applied), 0 without calls
--   ai_calls_per_request  most LLM calls one request made in the window
--                         (runaway agent loops, spec D1), 0 without calls
--   ai_error_rate         failed calls / calls, 0 to 1
--   ai_ttft_p95           p95 time to first token of streamed calls, ms
--
-- alert_rule_state.unpriced_calls is how many of the window's calls an
-- ai_spend_usd evaluation left out of the spend for want of a price (0 for
-- the other metrics); a window whose calls are all unpriced has no value.
-- alert_rule_state.pricing_degraded says an ai_spend_usd evaluation skipped
-- a price override it could not read.

-- +goose Up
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

ALTER TABLE alert_rules
    DROP CONSTRAINT IF EXISTS alert_rules_metric_check,
    ADD CONSTRAINT alert_rules_metric_check CHECK (metric IN (
        'traffic', 'errors', 'error_rate',
        'server_errors', 'server_error_rate', 'client_errors', 'client_error_rate',
        'p50', 'p75', 'p95', 'apdex', 'unique_consumers',
        'cpu_pct_of_limit', 'memory_pct_of_limit', 'cpu_throttled_ratio',
        'event_loop_p99_ms', 'gc_pause_pct', 'oom_kills', 'restarts',
        'ai_spend_usd', 'ai_calls_per_request', 'ai_error_rate', 'ai_ttft_p95'));

ALTER TABLE alert_rule_state
    ADD COLUMN IF NOT EXISTS unpriced_calls bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS pricing_degraded boolean NOT NULL DEFAULT false;

-- +goose Down
ALTER TABLE alert_rule_state DROP COLUMN IF EXISTS unpriced_calls, DROP COLUMN IF EXISTS pricing_degraded;
DELETE FROM alert_rules
    WHERE metric IN ('ai_spend_usd', 'ai_calls_per_request', 'ai_error_rate', 'ai_ttft_p95');
ALTER TABLE alert_rules
    DROP CONSTRAINT IF EXISTS alert_rules_metric_check,
    ADD CONSTRAINT alert_rules_metric_check CHECK (metric IN (
        'traffic', 'errors', 'error_rate',
        'server_errors', 'server_error_rate', 'client_errors', 'client_error_rate',
        'p50', 'p75', 'p95', 'apdex', 'unique_consumers',
        'cpu_pct_of_limit', 'memory_pct_of_limit', 'cpu_throttled_ratio',
        'event_loop_p99_ms', 'gc_pause_pct', 'oom_kills', 'restarts'));
DROP TABLE IF EXISTS llm_price_overrides;
