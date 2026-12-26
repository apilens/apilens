package alerts

import "strings"

// Log metrics (ADR 0025): rules over the application logs of the rule's app
// and environment, from api_logs. The rule's endpoint, consumer and group
// filters narrow them to the logs written while serving such requests (the
// request columns every in-request log carries). Logs are never sampled, so
// the counts are exact.

// logSeverity is a log's OTel severity: its own number, or for logs stored
// before severity numbers existed, the number of its level. The same
// expression as the logs read API's (internal/analytics/query).
const logSeverity = "if(severity_number = 0, transform(level, ['TRACE','DEBUG','INFO','WARNING','ERROR','CRITICAL'], [1,5,9,13,17,21], 9), severity_number)"

// logThreshold is the lowest severity each log metric counts.
var logThreshold = map[Metric]int{MetricLogErrors: 17, MetricLogWarnings: 13}

// buildLogQuery builds the query of log metric m over s. It returns one row:
// the logs of the scope (UInt64) and how many reach the metric's level
// (Float64).
func buildLogQuery(m Metric, s queryScope) evalQuery {
	where := []string{"project_id = ?", "app_id = ?", "environment = ?", "timestamp >= ?", "timestamp < ?"}
	args := []any{s.project, s.app, s.environment, s.window.Start, s.window.End}
	method, path := s.filters.endpoint()
	if method != "" {
		where, args = append(where, "endpoint_method = ?"), append(args, method)
	}
	if path != "" {
		where, args = append(where, "endpoint_path = ?"), append(args, path)
	}
	if s.filters.Consumer != "" {
		where, args = append(where, "consumer_id = ?"), append(args, s.filters.Consumer)
	}
	if s.filters.Group != "" {
		where, args = append(where, "consumer_group = ?"), append(args, s.filters.Group)
	}
	return evalQuery{
		sql:  "SELECT count(), toFloat64(countIf(" + logSeverity + " >= ?)) FROM api_logs WHERE " + strings.Join(where, " AND "),
		args: append([]any{logThreshold[m]}, args...),
	}
}
