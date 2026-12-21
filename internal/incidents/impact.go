package incidents

import (
	"cmp"
	"context"
	"fmt"
	"math"
	"slices"
	"strings"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/alerts/detect"
	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// Impact is who and what an Incident hurt (ADR 0014). It is computed from the
// raw request rows bounded to the Incident's window and scope, because the
// rollups carry no Consumer columns.

// RuleCriteria is what one of an Incident's alert rules measures.
type RuleCriteria struct {
	Metric    string
	Threshold float64
}

// Failure says which responses hurt a Consumer: a status code in
// [StatusFrom, StatusTo] (StatusTo 0 is no upper bound, StatusFrom 0 no
// status test), or a response slower than SlowerThanMs (0 is no latency test).
//
// ServerCaused lists the response Fingerprints of 4xx Issues that count as
// server failures: they hurt although the status is below StatusFrom.
type Failure struct {
	StatusFrom, StatusTo uint16
	SlowerThanMs         float64
	ServerCaused         []string
	// BurstEndpoints are the endpoints of Client error burst Alerts, whose 4xx
	// responses count whatever the status test says.
	BurstEndpoints []Endpoint
}

// Endpoint is a method and a path.
type Endpoint struct{ Method, Path string }

var latencyMetrics = map[string]bool{"p50": true, "p75": true, "p95": true}

// FailureOf derives what a failed or degraded response is from the rules of
// an Incident's Alerts. A latency rule makes a response slower than its
// threshold degraded; the error rules choose the status codes; any other
// rule, or none, counts every 4xx and 5xx.
func FailureOf(rules []RuleCriteria) Failure {
	var f Failure
	statusRule := false
	for _, r := range rules {
		if latencyMetrics[r.Metric] {
			if f.SlowerThanMs == 0 || r.Threshold < f.SlowerThanMs {
				f.SlowerThanMs = r.Threshold
			}
			continue
		}
		from, to := uint16(400), uint16(0)
		switch {
		case strings.HasPrefix(r.Metric, "server_error"):
			from = 500
		case strings.HasPrefix(r.Metric, "client_error"):
			to = 499
		}
		if !statusRule {
			f.StatusFrom, f.StatusTo, statusRule = from, to, true
			continue
		}
		f.StatusFrom = min(f.StatusFrom, from)
		if f.StatusTo != 0 && (to == 0 || to > f.StatusTo) {
			f.StatusTo = to
		}
	}
	if !statusRule && f.SlowerThanMs == 0 {
		f.StatusFrom = 400
	}
	return f
}

// FailureStore is the control-plane subset FailureForIncident reads; a
// *db.Queries satisfies it.
type FailureStore interface {
	ListIncidentRuleCriteria(ctx context.Context, incidentID *uuid.UUID) ([]db.ListIncidentRuleCriteriaRow, error)
	ListIncidentAlerts(ctx context.Context, incidentID *uuid.UUID) ([]db.ListIncidentAlertsRow, error)
	ListServerCausedResponseFingerprints(ctx context.Context, arg db.ListServerCausedResponseFingerprintsParams) ([]string, error)
}

// FailureForIncident is what hurts a Consumer of an Incident, from what raised
// its Alerts: a rule's criteria (FailureOf), and for a Detector the failures
// it judges. Error burn, New Issue and Issue escalation are server failures,
// 5xx and server-caused 4xx; Client error burst is 4xx; Latency regression is
// a response slower than the Sensitivity-independent Medium ratio of the
// Baseline. Any other Alert counts every 4xx and 5xx.
func FailureForIncident(ctx context.Context, s FailureStore, id, project uuid.UUID, apps []uuid.UUID) (Failure, error) {
	alerts, err := s.ListIncidentAlerts(ctx, &id)
	if err != nil {
		return Failure{}, fmt.Errorf("incidents: alerts: %w", err)
	}
	var parts []Failure
	var rules bool
	var serverCaused []string
	for _, a := range alerts {
		kind, _ := SourceOf(a.Kind, a.RuleID, a.HealthCheckID, a.MonitorAppID)
		if kind == SourceRule {
			rules = true
			continue
		}
		key := ""
		if kind == SourceDetector && a.Detector != nil {
			key = *a.Detector
		}
		switch detect.Key(key) {
		case detect.ErrorBurn, detect.NewIssue, detect.IssueEscalation:
			if serverCaused == nil {
				if serverCaused, err = s.ListServerCausedResponseFingerprints(ctx, db.ListServerCausedResponseFingerprintsParams{ProjectID: project, AppIds: apps}); err != nil {
					return Failure{}, fmt.Errorf("incidents: server-caused fingerprints: %w", err)
				}
				serverCaused = hexOnly(serverCaused)
			}
			parts = append(parts, Failure{StatusFrom: 500, ServerCaused: serverCaused})
		case detect.ClientErrorBurst:
			method, path, found := strings.Cut(strings.TrimSpace(deref(a.Endpoint)), " ")
			if !found {
				parts = append(parts, Failure{StatusFrom: 400, StatusTo: 499})
				break
			}
			parts = append(parts, Failure{BurstEndpoints: []Endpoint{{method, path}}})
		case detect.LatencyRegression:
			if a.Baseline != nil && *a.Baseline > 0 {
				parts = append(parts, Failure{SlowerThanMs: *a.Baseline * detect.Medium.Ratio()})
			}
		default:
			parts = append(parts, Failure{StatusFrom: 400})
		}
	}
	if rules {
		criteria, err := s.ListIncidentRuleCriteria(ctx, &id)
		if err != nil {
			return Failure{}, fmt.Errorf("incidents: rule criteria: %w", err)
		}
		list := make([]RuleCriteria, len(criteria))
		for i, c := range criteria {
			list[i] = RuleCriteria{Metric: c.Metric, Threshold: c.Threshold}
		}
		parts = append(parts, FailureOf(list))
	}
	if len(parts) == 0 {
		return FailureOf(nil), nil
	}
	f := parts[0]
	for _, p := range parts[1:] {
		f = f.union(p)
	}
	return f, nil
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// hexOnly keeps the Fingerprints that are safe to write into a query as
// literals (Fingerprints are hexadecimal).
func hexOnly(fingerprints []string) []string {
	out := make([]string, 0, len(fingerprints))
	for _, fp := range fingerprints {
		if fp != "" && strings.Trim(fp, "0123456789abcdef") == "" {
			out = append(out, fp)
		}
	}
	return out
}

func compareEndpoints(a, b Endpoint) int {
	return cmp.Or(strings.Compare(a.Method, b.Method), strings.Compare(a.Path, b.Path))
}

// union is the Failure that counts what either counts.
func (f Failure) union(o Failure) Failure {
	switch {
	case f.StatusFrom == 0:
		f.StatusFrom, f.StatusTo = o.StatusFrom, o.StatusTo
	case o.StatusFrom > 0:
		f.StatusFrom = min(f.StatusFrom, o.StatusFrom)
		if f.StatusTo != 0 && (o.StatusTo == 0 || o.StatusTo > f.StatusTo) {
			f.StatusTo = o.StatusTo
		}
	}
	if o.SlowerThanMs > 0 && (f.SlowerThanMs == 0 || o.SlowerThanMs < f.SlowerThanMs) {
		f.SlowerThanMs = o.SlowerThanMs
	}
	f.ServerCaused = slices.Compact(slices.Sorted(slices.Values(append(slices.Clone(f.ServerCaused), o.ServerCaused...))))
	f.BurstEndpoints = slices.Compact(slices.SortedFunc(slices.Values(append(slices.Clone(f.BurstEndpoints), o.BurstEndpoints...)), compareEndpoints))
	return f
}

// quote writes s as a ClickHouse string literal.
func quote(s string) string {
	return "'" + strings.NewReplacer("\\", "\\\\", "'", "\\'").Replace(s) + "'"
}

// condition is the SQL test of a failed or degraded request row. The values
// are numbers, so formatting them in is safe.
func (f Failure) condition() string {
	var parts []string
	if f.StatusFrom > 0 {
		c := fmt.Sprintf("status_code >= %d", f.StatusFrom)
		if f.StatusTo > 0 {
			c += fmt.Sprintf(" AND status_code <= %d", f.StatusTo)
		}
		parts = append(parts, "("+c+")")
	}
	if f.StatusFrom > 400 && len(f.ServerCaused) > 0 {
		quoted := make([]string, len(f.ServerCaused))
		for i, fp := range f.ServerCaused {
			quoted[i] = "'" + fp + "'"
		}
		parts = append(parts, "(status_code >= 400 AND status_code < 500 AND fingerprint IN ("+strings.Join(quoted, ", ")+"))")
	}
	if len(f.BurstEndpoints) > 0 {
		pairs := make([]string, len(f.BurstEndpoints))
		for i, e := range f.BurstEndpoints {
			pairs[i] = "(" + quote(e.Method) + ", " + quote(e.Path) + ")"
		}
		parts = append(parts, "(status_code >= 400 AND status_code < 500 AND (method, path) IN ("+strings.Join(pairs, ", ")+"))")
	}
	if f.SlowerThanMs > 0 {
		parts = append(parts, fmt.Sprintf("response_time_ms > %s", fmt.Sprint(f.SlowerThanMs)))
	}
	if len(parts) == 0 {
		return "0"
	}
	return strings.Join(parts, " OR ")
}

// Scope bounds an Impact: the Incident's project, environment, apps and
// window, and what counts as a failure.
type Scope struct {
	ProjectID   uuid.UUID
	Environment string
	AppIDs      []uuid.UUID
	From, To    time.Time
	Failure     Failure
}

// AffectedConsumer is an identified Consumer that received at least one
// failed or degraded response.
type AffectedConsumer struct {
	ID       string    `json:"id"`
	Name     string    `json:"name"`
	Group    string    `json:"group"`
	Requests int64     `json:"requests"`
	Failures int64     `json:"failures"`
	FirstAt  time.Time `json:"first_at"`
	LastAt   time.Time `json:"last_at"`
}

// AnonymousTraffic is the one bucket of requests that carry no Consumer.
type AnonymousTraffic struct {
	Requests int64 `json:"requests"`
	Failures int64 `json:"failures"`
	// Share is the fraction, 0 to 1, of all failures that were anonymous.
	Share float64 `json:"share"`
}

// AffectedEndpoint is an endpoint that failed at least once.
type AffectedEndpoint struct {
	Method       string  `json:"method"`
	Path         string  `json:"path"`
	Requests     int64   `json:"requests"`
	Failures     int64   `json:"failures"`
	FailingShare float64 `json:"failing_share"`
	P95Ms        float64 `json:"p95_ms"`
}

// Impact is the full Impact of an Incident.
type Impact struct {
	Consumers []AffectedConsumer `json:"consumers"`
	Anonymous AnonymousTraffic   `json:"anonymous"`
	Endpoints []AffectedEndpoint `json:"endpoints"`
	// PeakFailingShare is the highest fraction, 0 to 1, of a minute's
	// requests that failed.
	PeakFailingShare float64 `json:"peak_failing_share"`
	// Failures is how many requests failed or were degraded in the scope.
	Failures int64 `json:"failures"`
	// Trend is Failures over the scope's window in at most TrendBuckets
	// equal steps, oldest first (see FailureTrend).
	Trend []int64 `json:"failure_trend"`
}

// ImpactSummary is what an Incident caches of its Impact.
type ImpactSummary struct {
	AffectedConsumers int
	AnonymousShare    float64
	EndpointCount     int
	PeakFailingShare  float64
	Failures          int64
	Trend             []int64
}

// Summary reduces the Impact to what is cached on the Incident.
func (i Impact) Summary() ImpactSummary {
	return ImpactSummary{
		AffectedConsumers: len(i.Consumers), AnonymousShare: i.Anonymous.Share,
		EndpointCount: len(i.Endpoints), PeakFailingShare: i.PeakFailingShare,
		Failures: i.Failures, Trend: i.Trend,
	}
}

// TrendBuckets is the most steps a failure trend has.
const TrendBuckets = 24

// MinuteTraffic is the requests of one minute and how many of them failed.
type MinuteTraffic struct {
	Minute   time.Time
	Failures int64
	Requests int64
}

// FailureTrend sums the failures of the minutes into at most TrendBuckets
// equal-width steps spanning from to to, oldest first. A window under
// TrendBuckets minutes has one step per minute.
func FailureTrend(minutes []MinuteTraffic, from, to time.Time) []int64 {
	start := from.Truncate(time.Minute)
	steps := int((to.Sub(start) + time.Minute - 1) / time.Minute)
	origin, width := start, time.Minute
	if steps > TrendBuckets {
		steps, origin, width = TrendBuckets, from, to.Sub(from)/TrendBuckets
	}
	trend := make([]int64, max(steps, 1))
	for _, m := range minutes {
		step := min(max(int(m.Minute.Sub(origin)/width), 0), len(trend)-1)
		trend[step] += m.Failures
	}
	return trend
}

// peakFailingShare is the highest fraction of a minute's requests that failed.
func peakFailingShare(minutes []MinuteTraffic) float64 {
	var peak float64
	for _, m := range minutes {
		if m.Requests > 0 {
			peak = max(peak, float64(m.Failures)/float64(m.Requests))
		}
	}
	return peak
}

// Line is the one line a notification shows, for example
// "38 consumers · 4 endpoints · 41% failing".
func (s ImpactSummary) Line() string {
	pct := math.Round(s.PeakFailingShare * 100)
	failing := fmt.Sprintf("%.0f%%", pct)
	if pct < 1 && s.PeakFailingShare > 0 {
		failing = "<1%"
	}
	return fmt.Sprintf("%s · %s · %s failing", plural(s.AffectedConsumers, "consumer"), plural(s.EndpointCount, "endpoint"), failing)
}

func plural(n int, noun string) string {
	if n == 1 {
		return "1 " + noun
	}
	return fmt.Sprintf("%d %ss", n, noun)
}

// Reader computes Impact from the raw requests in ClickHouse.
type Reader struct{ conn driver.Conn }

// NewReader returns a Reader over the ClickHouse connection.
func NewReader(conn driver.Conn) *Reader { return &Reader{conn: conn} }

// FingerprintBreakdown is the share of the scope's failures each Fingerprint
// is behind, largest first. A failure with no Fingerprint (a slow response, or
// one the ingest could not fingerprint) counts in the total but is not listed.
func (r *Reader) FingerprintBreakdown(ctx context.Context, s Scope) ([]FingerprintShare, error) {
	failed := s.Failure.condition()
	rows, err := r.conn.Query(ctx, `
		SELECT fingerprint, countIf(`+failed+`) AS failures, uniqExactIf((method, path), `+failed+`) AS endpoints,
		       sum(countIf(`+failed+`)) OVER () AS total
		FROM api_requests
		WHERE project_id = ? AND environment = ? AND app_id IN ? AND timestamp >= ? AND timestamp <= ?
		GROUP BY fingerprint HAVING failures > 0
		ORDER BY failures DESC, fingerprint`, s.ProjectID, s.Environment, s.AppIDs, s.From.UTC(), s.To.UTC())
	if err != nil {
		return nil, fmt.Errorf("incidents: fingerprint breakdown: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := []FingerprintShare{}
	for rows.Next() {
		var fp string
		var failures, endpoints, total uint64
		if err := rows.Scan(&fp, &failures, &endpoints, &total); err != nil {
			return nil, fmt.Errorf("incidents: scan fingerprint breakdown: %w", err)
		}
		if fp == "" {
			continue
		}
		out = append(out, FingerprintShare{Fingerprint: fp, Failures: int64(failures), Share: float64(failures) / float64(total), Endpoints: int(endpoints)})
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("incidents: fingerprint breakdown: %w", err)
	}
	return out, nil
}

// Compute reads the Impact of the scope.
func (r *Reader) Compute(ctx context.Context, s Scope) (Impact, error) {
	where := `project_id = ? AND environment = ? AND app_id IN ? AND timestamp >= ? AND timestamp <= ?`
	args := []any{s.ProjectID, s.Environment, s.AppIDs, s.From.UTC(), s.To.UTC()}
	failed := s.Failure.condition()
	out := Impact{Consumers: []AffectedConsumer{}, Endpoints: []AffectedEndpoint{}}

	rows, err := r.conn.Query(ctx, `
		SELECT consumer_id, argMax(consumer_name, timestamp), argMax(consumer_group, timestamp),
		       count(), countIf(`+failed+`), minIf(timestamp, `+failed+`), maxIf(timestamp, `+failed+`)
		FROM api_requests WHERE `+where+`
		GROUP BY consumer_id HAVING countIf(`+failed+`) > 0
		ORDER BY countIf(`+failed+`) DESC, consumer_id`, args...)
	if err != nil {
		return Impact{}, fmt.Errorf("incidents: consumer impact: %w", err)
	}
	var totalFailures int64
	for rows.Next() {
		var c AffectedConsumer
		var requests, failures uint64
		if err := rows.Scan(&c.ID, &c.Name, &c.Group, &requests, &failures, &c.FirstAt, &c.LastAt); err != nil {
			_ = rows.Close()
			return Impact{}, fmt.Errorf("incidents: scan consumer impact: %w", err)
		}
		c.Requests, c.Failures = int64(requests), int64(failures)
		c.FirstAt, c.LastAt = c.FirstAt.UTC(), c.LastAt.UTC()
		totalFailures += c.Failures
		if c.ID == "" {
			out.Anonymous = AnonymousTraffic{Requests: c.Requests, Failures: c.Failures}
			continue
		}
		out.Consumers = append(out.Consumers, c)
	}
	if err := rows.Err(); err != nil {
		return Impact{}, fmt.Errorf("incidents: consumer impact: %w", err)
	}
	if totalFailures > 0 {
		out.Anonymous.Share = float64(out.Anonymous.Failures) / float64(totalFailures)
	}

	rows, err = r.conn.Query(ctx, `
		SELECT method, path, count(), countIf(`+failed+`), quantile(0.95)(response_time_ms)
		FROM api_requests WHERE `+where+`
		GROUP BY method, path HAVING countIf(`+failed+`) > 0
		ORDER BY countIf(`+failed+`) DESC, path, method`, args...)
	if err != nil {
		return Impact{}, fmt.Errorf("incidents: endpoint impact: %w", err)
	}
	for rows.Next() {
		var e AffectedEndpoint
		var requests, failures uint64
		if err := rows.Scan(&e.Method, &e.Path, &requests, &failures, &e.P95Ms); err != nil {
			_ = rows.Close()
			return Impact{}, fmt.Errorf("incidents: scan endpoint impact: %w", err)
		}
		e.Requests, e.Failures = int64(requests), int64(failures)
		e.FailingShare = float64(failures) / float64(requests)
		out.Endpoints = append(out.Endpoints, e)
	}
	if err := rows.Err(); err != nil {
		return Impact{}, fmt.Errorf("incidents: endpoint impact: %w", err)
	}

	rows, err = r.conn.Query(ctx, `
		SELECT toStartOfMinute(timestamp) AS minute, countIf(`+failed+`), count()
		FROM api_requests WHERE `+where+`
		GROUP BY minute ORDER BY minute`, args...)
	if err != nil {
		return Impact{}, fmt.Errorf("incidents: minute traffic: %w", err)
	}
	var minutes []MinuteTraffic
	for rows.Next() {
		var m MinuteTraffic
		var failures, requests uint64
		if err := rows.Scan(&m.Minute, &failures, &requests); err != nil {
			_ = rows.Close()
			return Impact{}, fmt.Errorf("incidents: scan minute traffic: %w", err)
		}
		m.Minute, m.Failures, m.Requests = m.Minute.UTC(), int64(failures), int64(requests)
		minutes = append(minutes, m)
	}
	if err := rows.Err(); err != nil {
		return Impact{}, fmt.Errorf("incidents: minute traffic: %w", err)
	}
	out.PeakFailingShare = peakFailingShare(minutes)
	out.Failures = totalFailures
	out.Trend = FailureTrend(minutes, s.From, s.To)
	return out, nil
}
