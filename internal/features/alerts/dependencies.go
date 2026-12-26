package alerts

import "strings"

// Dependency metrics (ADR 0012, plan P10.1): rules over the dependency
// summary every request carries, the database and outbound HTTP calls the
// SDK counted before the sampling decision. They never read spans: spans are
// sampled, the summary is not.
//
// Without a consumer or group filter the values come from the minute rollup
// api_deps_1m, one row per endpoint, dependency and minute. The rollup has
// no consumer columns, so a rule with such a filter reads the same summary
// from the request rows it is built from (api_requests.dep_*, written in the
// same insert as the request); the two paths give the same numbers.

// depsRaw reports whether a rule's dependency reads need the request rows:
// the rollup has no consumer or group.
func depsRaw(s queryScope) bool { return forceRawDeps || s.filters.byConsumer() }

// forceRawDeps makes every dependency read use the request rows; tests
// compare the paths.
var forceRawDeps bool

// depsDigestP95 is the p95 of api_deps_1m.request_ms, a
// quantilesTDigest(0.5, 0.95, 0.99) state (1-based index 2).
const depsDigestP95 = "quantilesTDigestMerge(0.5, 0.95, 0.99)(request_ms)[2]"

// buildDependencyQuery builds the query of dependency metric m over s. It
// returns one row: what the value is over (UInt64) and the value (Float64;
// NaN when there is none). The count is the request and dependency pairs
// for dependency_p95, the dependency calls for dependency_error_rate and
// the requests of the scope for db_time_per_request.
func buildDependencyQuery(m Metric, s queryScope) evalQuery {
	raw := depsRaw(s)
	where, args := scopeWhere(s, raw)
	if raw {
		switch m {
		case MetricDependencyP95:
			// One value per request and dependency: the request's time in it.
			return evalQuery{
				sql: "SELECT count(), if(count() = 0, nan, toFloat64(quantileTDigest(0.95)(ms))) FROM (" +
					"SELECT arrayJoin(dep_total_ms) AS ms FROM api_requests WHERE " + where + ")",
				args: args,
			}
		case MetricDependencyErrorRate:
			return evalQuery{
				sql: "SELECT toUInt64(sum(arraySum(dep_calls))), if(sum(arraySum(dep_calls)) = 0, nan, " +
					"sum(arraySum(dep_errors)) / sum(arraySum(dep_calls))) FROM api_requests WHERE " + where,
				args: args,
			}
		default: // MetricDBTimePerRequest
			return evalQuery{
				sql: "SELECT count(), if(count() = 0 OR countIf(notEmpty(dep_kinds)) = 0, nan, " +
					"sum(arraySum(arrayFilter((ms, kind) -> kind = 'db', dep_total_ms, dep_kinds))) / count()) " +
					"FROM api_requests WHERE " + where,
				args: args,
			}
		}
	}
	switch m {
	case MetricDependencyP95:
		return evalQuery{
			sql:  "SELECT toUInt64(sum(requests)), toFloat64(" + depsDigestP95 + ") FROM api_deps_1m WHERE " + where,
			args: args,
		}
	case MetricDependencyErrorRate:
		return evalQuery{
			sql:  "SELECT toUInt64(sum(calls)), if(sum(calls) = 0, nan, sum(errors) / sum(calls)) FROM api_deps_1m WHERE " + where,
			args: args,
		}
	default: // MetricDBTimePerRequest
		// The rollup's requests are per dependency (a request that calls two
		// is in both), so the requests of the scope come from the request
		// rollup, which is filled by the same insert.
		return evalQuery{
			sql: "SELECT r.n, if(r.n = 0 OR d.n = 0, nan, d.db_ms / r.n) FROM " +
				"(SELECT toUInt64(sum(requests)) AS n FROM api_requests_1m WHERE " + where + ") AS r, " +
				"(SELECT count() AS n, sumIf(total_ms, kind = 'db') AS db_ms FROM api_deps_1m WHERE " + where + ") AS d",
			args: append(append([]any{}, args...), args...),
		}
	}
}

// scopeWhere is the WHERE of the rule's requests (or of their minute
// rollup when not raw): app, environment and window, narrowed by the
// endpoint, consumer and consumer group filters.
func scopeWhere(s queryScope, raw bool) (string, []any) {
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
