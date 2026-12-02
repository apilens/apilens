package alerts

import (
	"context"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"

	"github.com/apilens/apilens/internal/llmprice"
)

// AI metrics (ADR 0011, plan P9.3): rules over the LLM calls of an app and
// environment. Spend is priced in Go, per price group and day, by the same
// llmprice.Pricer the dashboard uses, so an alert and the AI view agree.
// Without a consumer or group filter, spend and the error rate read the
// minute rollup (api_llm_1m, which has no consumer columns). Calls per
// request needs the raw calls, one group per request, and so does TTFT: its
// count must be the streamed calls, which the rollup's digest cannot give,
// and a real 0 ms p95 is a value.

// aiQuerySettings bound every AI alert read as the dashboard's spend reads
// are bounded; every row counts toward a sum, so a read past the row cap
// fails rather than being cut short.
func aiQuerySettings() clickhouse.Settings {
	return clickhouse.Settings{
		"max_execution_time":   15,
		"max_result_rows":      100_000,
		"result_overflow_mode": "throw",
	}
}

func aiQueryCtx(ctx context.Context) context.Context {
	return clickhouse.Context(ctx, clickhouse.WithSettings(aiQuerySettings()))
}

// aiRaw reports whether a rule's AI reads need the raw calls: the rollups
// have no consumer or group.
func aiRaw(s queryScope) bool { return forceRawAI || s.filters.byConsumer() }

// forceRawAI makes every AI read use the raw calls; tests compare the paths.
var forceRawAI bool

// aiWhere is the WHERE clause of a rule's LLM calls (raw, or the minute
// rollup) and its arguments.
func aiWhere(s queryScope, raw bool) (string, []any) {
	ts := "bucket"
	if raw {
		ts = "timestamp"
	}
	where := []string{"project_id = ?", "app_id = ?", "environment = ?", ts + " >= ?", ts + " < ?"}
	args := []any{s.project, s.app, s.environment, s.window.Start, s.window.End}
	method, path := s.filters.endpoint()
	if method != "" {
		where, args = append(where, "method = ?"), append(args, method)
	}
	if path != "" {
		where, args = append(where, "path = ?"), append(args, path)
	}
	if s.filters.Consumer != "" {
		where, args = append(where, "consumer_id = ?"), append(args, s.filters.Consumer)
	}
	if s.filters.Group != "" {
		where, args = append(where, "consumer_group = ?"), append(args, s.filters.Group)
	}
	return strings.Join(where, " AND "), args
}

// aiCallKey keeps one copy of a call stored twice (two ingest replicas):
// the identity of an api_llm_calls row within its trace.
const aiCallKey = "app_id, timestamp, attempt, span_id, request_model, response_id"

// buildAIQuery builds the query of AI metric m over s (all but spend). It
// returns one row: the number of calls the value is over (UInt64) and the
// value (Float64; NaN when there is none).
func buildAIQuery(m Metric, s queryScope) evalQuery {
	if m == MetricAICallsPerRequest {
		where, args := aiWhere(s, true)
		// Calls attributed to a request, per request: its trace, endpoint and app.
		return evalQuery{
			sql: "SELECT toUInt64(sum(calls)), toFloat64(max(calls)) FROM (SELECT uniqExact(" + aiCallKey + ") AS calls " +
				"FROM api_llm_calls WHERE " + where + " AND attribution = 'request' AND trace_id != '' GROUP BY app_id, trace_id, method, path)",
			args: args,
		}
	}
	if m == MetricAITTFTP95 {
		where, args := aiWhere(s, true)
		return evalQuery{
			sql:  "SELECT count(ttft_ms), if(count(ttft_ms) = 0, nan, toFloat64(quantileTDigest(0.95)(ttft_ms))) FROM api_llm_calls WHERE " + where,
			args: args,
		}
	}
	raw := aiRaw(s)
	where, args := aiWhere(s, raw)
	switch {
	case raw: // MetricAIErrorRate
		return evalQuery{
			sql:  "SELECT count(), if(count() = 0, nan, countIf(status = 'error') / count()) FROM api_llm_calls WHERE " + where,
			args: args,
		}
	default:
		return evalQuery{
			sql:  "SELECT toUInt64(sum(calls)), if(sum(calls) = 0, nan, sum(errors) / sum(calls)) FROM api_llm_1m WHERE " + where,
			args: args,
		}
	}
}

// aiSpendQuery sums the rule's LLM calls by price group and UTC day (price
// overrides start on a day), each row: provider, the answering model (the
// requested one when none was reported; overrides match it and its undated
// alias on every path), an empty requested model, operation,
// pricing_tier, service_tier, unit_kind, whether a gateway reported its
// cost, the day, calls, failed calls the provider answered with an error
// (raw reads; the rollup keeps no error type, so there every failed call
// counts as answered, a known limit), the token buckets, units and the
// reported cost.
func aiSpendQuery(s queryScope) evalQuery {
	raw := aiRaw(s)
	where, args := aiWhere(s, raw)
	if raw {
		return evalQuery{
			sql: `SELECT provider, model, '' AS requested, operation, pricing_tier, service_tier, unit_kind,
					toUInt8(provider_cost_nusd IS NOT NULL) AS reported, toDate(timestamp) AS day, count(), countIf(status = 'error' AND ` + llmprice.ProviderAnsweredSQL("error_type") + `),
					sum(input_tokens), sum(cache_read_tokens), sum(cache_write_5m_tokens), sum(cache_write_1h_tokens),
					sum(output_tokens), sum(reasoning_tokens), sum(audio_in_tokens), sum(audio_out_tokens), sum(image_in_tokens),
					sum(units), sum(ifNull(provider_cost_nusd, 0))
				FROM api_llm_calls WHERE ` + where + `
				GROUP BY provider, model, operation, pricing_tier, service_tier, unit_kind, reported, day`,
			args: args,
		}
	}
	return evalQuery{
		sql: `SELECT provider, model, '' AS requested, operation, pricing_tier, service_tier, unit_kind,
				toUInt8(cost_source = 'provider') AS reported, toDate(bucket) AS day, sum(calls), sum(errors),
				sum(input_tokens), sum(cache_read_tokens), sum(cache_write_5m_tokens), sum(cache_write_1h_tokens),
				sum(output_tokens), sum(reasoning_tokens), sum(audio_in_tokens), sum(audio_out_tokens), sum(image_in_tokens),
				sum(units), sum(provider_cost_nusd)
			FROM api_llm_1m WHERE ` + where + `
			GROUP BY provider, model, operation, pricing_tier, service_tier, unit_kind, reported, day`,
		args: args,
	}
}

// spendValue is a spend alert's value in USD: calls with no known price add
// nothing, and a window whose calls are all unpriced has no value (an
// alert must not read $0 for spend it cannot see). A window without calls
// spent $0.
func spendValue(calls, nusd, unpriced uint64) (float64, bool) {
	if calls > 0 && unpriced >= calls {
		return 0, false
	}
	return float64(nusd) / 1e9, true
}

// aiSpend is the spend of the rule's calls: how many calls, the value in
// USD (NaN when every call is unpriced), how many calls are unpriced and
// whether an override row could not be read (skipped: pricing degraded).
func (e *Evaluator) aiSpend(ctx context.Context, s queryScope) (calls uint64, value float64, unpriced uint64, degraded bool, err error) {
	pr := &llmprice.Pricer{}
	if cat, err := llmprice.Default(); err == nil {
		pr.Catalog = cat
	} else {
		e.logger.WarnContext(ctx, "alerts: llm price catalog unavailable; list prices left out", "error", err)
	}
	rows, lerr := e.store.ListLlmPriceOverrides(ctx, s.project)
	err = lerr
	if err != nil {
		return 0, 0, 0, false, fmt.Errorf("alerts: price overrides: %w", err)
	}
	stored := make([]llmprice.StoredOverride, len(rows))
	for i, r := range rows {
		stored[i] = llmprice.StoredOverride{ID: r.ID.String(), Provider: r.Provider, Model: r.Model, Operation: r.Operation, Kind: r.Kind,
			DiscountPct: r.DiscountPct, Rates: r.Rates, EffectiveFrom: r.EffectiveFrom.Time, UpdatedAt: r.UpdatedAt}
	}
	// A row that cannot be read is skipped (logged once), as the dashboard skips it.
	list, bad := llmprice.LoadOverrides(stored)
	for _, b := range bad {
		if llmprice.FirstReport(b.ID) {
			e.logger.WarnContext(ctx, "alerts: llm price override cannot be read; skipped", "override_id", b.ID, "error", b.Err)
		}
	}
	pr.Overrides = list
	degraded = len(bad) > 0
	q := aiSpendQuery(s)
	res, err := e.ch.Query(aiQueryCtx(ctx), q.sql, q.args...)
	if err != nil {
		return 0, 0, 0, false, fmt.Errorf("alerts: evaluate %s: %w", MetricAISpendUSD, err)
	}
	defer func() { _ = res.Close() }()
	var nusd uint64
	for res.Next() {
		var (
			c                    llmprice.Call
			unitKind             string
			reported             uint8
			day                  time.Time
			n, failed, reportedN uint64
			units                float64
		)
		u := &c.Usage
		if err := res.Scan(&c.Provider, &c.ResponseModel, &c.RequestModel, &c.Operation, &c.PricingTier, &c.ServiceTier, &unitKind, &reported, &day,
			&n, &failed, &u.Input, &u.CacheRead, &u.CacheWrite5m, &u.CacheWrite1h, &u.Output, &u.Reasoning, &u.AudioIn, &u.AudioOut, &u.ImageIn,
			&units, &reportedN); err != nil {
			return 0, 0, 0, false, fmt.Errorf("alerts: evaluate %s: %w", MetricAISpendUSD, err)
		}
		calls += n
		if reported != 0 {
			nusd += reportedN
			continue
		}
		u.Units, u.UnitKind = units, unitKind
		c.At = time.Date(day.Year(), day.Month(), day.Day(), 0, 0, 0, 0, time.UTC)
		// As the dashboard's llmPriceGroup.spend: a group whose calls all
		// failed is failed (with no usage, $0); with no usage at all its
		// successful calls are unpriced and its failed ones $0.
		c.Failed = failed >= n
		q := pr.Quote(c)
		switch {
		case q.OK:
			nusd += q.NUSD
		case q.Reason == llmprice.ReasonNoUsage:
			unpriced += n - min(failed, n)
		default:
			unpriced += n
		}
	}
	if err := res.Err(); err != nil {
		return 0, 0, 0, false, fmt.Errorf("alerts: evaluate %s: %w", MetricAISpendUSD, err)
	}
	v, ok := spendValue(calls, nusd, unpriced)
	if !ok {
		v = math.NaN()
	}
	return calls, v, unpriced, degraded, nil
}
