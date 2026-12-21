package incidents

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/fingerprint"
)

// The Origin rule. From each failing request of the Incident, the
// walk follows failed outbound calls into the project's apps, joined through
// the trace, and stops at the deepest failing hop whose own outbound calls
// succeeded. The Incident's Origin is where at least OriginShare of its
// failing traces stop.
const (
	// OriginShare is the least share of the failing traces an Origin starts.
	OriginShare = 0.5
	// MaxOriginTraces caps the failing traces followed; they are a stable
	// pseudo-random sample so the shares are not biased towards the start.
	MaxOriginTraces = 1000
	// maxOriginDepth bounds a walk against a cyclic or absurdly deep trace.
	maxOriginDepth = 16
	// traceSlack is how far outside the Incident's window a trace's other
	// requests are looked for.
	traceSlack = 5 * time.Minute
)

// originRef is a place failures start in: an app of the project, or a
// Dependency named by its normalised host (App is then the zero value).
type originRef struct {
	App  uuid.UUID
	Host string
}

func (r originRef) dependency() bool { return r.Host != "" }

// walkSpan is a span of a trace, as the walk needs it.
type walkSpan struct {
	ID, Parent string
	App        uuid.UUID
	Kind       string
	Status     string
	StatusCode uint16
	DurationMs float64
	URL        string
}

// outbound is whether a span is a call to another service.
func (s walkSpan) outbound() bool { return s.Kind == "http" || s.Kind == "client" }

// dependencyFailed is whether a call to a Dependency failed on the
// Dependency's side: a 5xx, or an error with no HTTP answer at all, such as a
// timeout or a refused connection. A 4xx is the caller's mistake.
func (s walkSpan) dependencyFailed() bool {
	return s.StatusCode >= 500 || (s.Status == "error" && s.StatusCode < 400)
}

// walkRequest is the request a server span of an app answered.
type walkRequest struct {
	Span        string
	App         uuid.UUID
	Status      uint16
	Fingerprint string
	DurationMs  float64
}

// call is an outbound call of a request. Callee is the request of an app in
// the project that answered it, nil when the call reached no app of the
// project, for example a third-party API.
type call struct {
	Out    walkSpan
	Callee *walkRequest
}

// traceGraph is one trace: its spans by parent and the requests by span.
type traceGraph struct {
	children map[string][]walkSpan
	requests map[string]walkRequest
}

// appFailures says which responses of an app count as server failures: a 5xx,
// or a 4xx whose response Fingerprint the app's Issues mark server-caused
// (such as v1's 412).
type appFailures map[uuid.UUID]map[string]bool

func (a appFailures) fails(r walkRequest) bool {
	return r.Status >= 500 || (r.Status >= 400 && a[r.App][r.Fingerprint])
}

// failure is the same rule as a Scope's Failure for one app.
func (a appFailures) failure(app uuid.UUID) Failure {
	fps := make([]string, 0, len(a[app]))
	for fp := range a[app] {
		fps = append(fps, fp)
	}
	slices.Sort(fps)
	return Failure{StatusFrom: 500, ServerCaused: hexOnly(fps)}
}

// calls lists the outbound calls a request made, nested ones included. A call
// is answered by the request of another app whose server span is its child.
func (g traceGraph) calls(r walkRequest) []call {
	var out []call
	seen := map[string]bool{r.Span: true}
	var visit func(parent string, via *walkSpan)
	visit = func(parent string, via *walkSpan) {
		for _, ch := range g.children[parent] {
			if seen[ch.ID] {
				continue
			}
			seen[ch.ID] = true
			if req, ok := g.requests[ch.ID]; ok && req.App != r.App {
				outCall := ch
				if via != nil {
					outCall = *via
				}
				out = append(out, call{Out: outCall, Callee: &req})
				continue
			}
			if ch.outbound() {
				before := len(out)
				visit(ch.ID, &ch)
				if len(out) == before {
					out = append(out, call{Out: ch})
				}
				continue
			}
			visit(ch.ID, via)
		}
	}
	visit(r.Span, nil)
	return out
}

// origin is where the failures of a failing request start, and how many hops
// down that is.
func (g traceGraph) origin(r walkRequest, fails appFailures, depth int) (originRef, int) {
	best, bestDepth := originRef{App: r.App}, 0
	if depth >= maxOriginDepth {
		return best, 0
	}
	for _, c := range g.calls(r) {
		switch {
		case c.Callee != nil && fails.fails(*c.Callee):
			ref, d := g.origin(*c.Callee, fails, depth+1)
			if d+1 > bestDepth {
				best, bestDepth = ref, d+1
			}
		case c.Callee == nil && c.Out.dependencyFailed():
			if ref := dependencyOrigin(r, c); ref.dependency() && bestDepth == 0 {
				best, bestDepth = ref, 1
			}
		}
	}
	return best, bestDepth
}

// dependencyOrigin is the Origin of a failing call that reached no app of the
// project: the Dependency named by the call's host, or the caller when the
// call names none.
func dependencyOrigin(caller walkRequest, c call) originRef {
	if host := normalizeHost(c.Out.URL); host != "" {
		return originRef{Host: host}
	}
	return originRef{App: caller.App}
}

// normalizeHost names a Dependency: the host of a url, or a bare host[:port],
// in lowercase with no trailing dot and without the default port of its
// scheme (80 for http, 443 for https; both when there is no scheme).
func normalizeHost(raw string) string {
	raw = strings.TrimSpace(raw)
	scheme := ""
	if i := strings.Index(raw, "://"); i >= 0 {
		scheme, raw = strings.ToLower(raw[:i]), raw[i+3:]
	}
	if i := strings.IndexAny(raw, "/?#"); i >= 0 {
		raw = raw[:i]
	}
	if i := strings.LastIndex(raw, "@"); i >= 0 {
		raw = raw[i+1:]
	}
	host, port := strings.ToLower(raw), ""
	if i := strings.LastIndex(host, ":"); i >= 0 && !strings.HasSuffix(host, "]") {
		host, port = host[:i], host[i+1:]
	}
	host = strings.TrimSuffix(host, ".")
	if host == "" {
		return ""
	}
	switch {
	case port == "", scheme == "http" && port == "80", scheme == "https" && port == "443", scheme == "" && (port == "80" || port == "443"):
		return host
	}
	return host + ":" + port
}

// originVerdict is the shares of the failing traces and what they decide.
type originVerdict struct {
	Found  bool
	Ranked []originCount // most traces first
	Total  int
}

type originCount struct {
	Ref    originRef
	Traces int
}

func (v originVerdict) share(i int) float64 {
	if v.Total == 0 {
		return 0
	}
	return float64(v.Ranked[i].Traces) / float64(v.Total)
}

// decideOrigin ranks the places failing traces start in. With no traces the
// Origin is not known and the own app stands as the leading candidate.
// Otherwise the leader is the Origin when it holds at least OriginShare of the
// traces and is not tied with the runner-up.
func decideOrigin(counts map[originRef]int, own originRef) originVerdict {
	var v originVerdict
	for ref, n := range counts {
		v.Ranked = append(v.Ranked, originCount{ref, n})
		v.Total += n
	}
	if v.Total == 0 {
		v.Ranked = []originCount{{Ref: own}}
		return v
	}
	slices.SortFunc(v.Ranked, func(a, b originCount) int {
		return cmp.Or(cmp.Compare(b.Traces, a.Traces), strings.Compare(a.Ref.App.String(), b.Ref.App.String()), strings.Compare(a.Ref.Host, b.Ref.Host))
	})
	lead := float64(v.Ranked[0].Traces) / float64(v.Total)
	v.Found = lead >= OriginShare && (len(v.Ranked) == 1 || v.Ranked[0].Traces > v.Ranked[1].Traces)
	return v
}

// serverCaused reads the response Fingerprints each app's Issues mark
// server-caused, a 4xx that counts as a failure of that app.
func (c *Capturer) serverCaused(ctx context.Context, project uuid.UUID) (appFailures, error) {
	rows, err := c.pool.Query(ctx, `SELECT app_id, fingerprint FROM issues
		WHERE project_id = $1 AND source = 'response' AND status_code < 500 AND server_caused IN ('suggested', 'confirmed')`, project)
	if err != nil {
		return nil, fmt.Errorf("incidents: origin server-caused: %w", err)
	}
	defer rows.Close()
	out := appFailures{}
	for rows.Next() {
		var app uuid.UUID
		var fp string
		if err := rows.Scan(&app, &fp); err != nil {
			return nil, fmt.Errorf("incidents: scan origin server-caused: %w", err)
		}
		if out[app] == nil {
			out[app] = map[string]bool{}
		}
		out[app][fp] = true
	}
	return out, rows.Err()
}

// OriginLookback is the least window the Origin walk reads: while an Incident
// is younger, the walk also reads the failures before it started, the ones
// that opened it, so the answer at open has traces to follow.
const OriginLookback = 5 * time.Minute

func originScope(s Scope) Scope {
	if from := s.To.Add(-OriginLookback); from.Before(s.From) {
		s.From = from
	}
	return s
}

// originWalk is the result of walking the Incident's failing traces.
type originWalk struct {
	Verdict originVerdict
	Failure appFailures
}

// App is the Origin app, or the leading candidate when the answer is Not known.
func (w originWalk) App() uuid.UUID { return w.Verdict.Ranked[0].Ref.App }

// Ref is the Origin, or the leading candidate when the answer is Not known.
func (w originWalk) Ref() originRef { return w.Verdict.Ranked[0].Ref }

// walkOrigin follows the Incident's failing requests down through the
// project's apps. Failing requests with no trace have nothing to follow and
// count for their own app.
func (c *Capturer) walkOrigin(ctx context.Context, inc dueEvidence, scope Scope) (originWalk, error) {
	scope = originScope(scope)
	fails, err := c.serverCaused(ctx, inc.ProjectID)
	if err != nil {
		return originWalk{}, err
	}
	counts := map[originRef]int{}
	roots, err := c.reader.failingRoots(ctx, scope, counts)
	if err != nil {
		return originWalk{}, err
	}
	graphs, err := c.reader.traceGraphs(ctx, scope, roots)
	if err != nil {
		return originWalk{}, err
	}
	for _, root := range roots {
		var ref originRef
		if scope.Failure.latencyOnly() {
			ref = graphs[root.Trace].slowOrigin(root.walkRequest, 0)
		} else {
			ref, _ = graphs[root.Trace].origin(root.walkRequest, fails, 0)
		}
		counts[ref]++
	}
	return originWalk{Verdict: decideOrigin(counts, originRef{App: inc.AppIDs[0]}), Failure: fails}, nil
}

type failingRoot struct {
	walkRequest
	Trace string
}

// failingRoots lists one failing request per failing trace, and adds the
// failing requests that carry no trace to counts, for their own apps.
func (r *Reader) failingRoots(ctx context.Context, s Scope, counts map[originRef]int) ([]failingRoot, error) {
	where, args := s.evidenceWhere()
	failed := "(" + s.Failure.condition() + ")"
	rows, err := r.conn.Query(ctx, `SELECT trace_id, argMin(span_id, timestamp), argMin(app_id, timestamp), argMin(status_code, timestamp), argMin(fingerprint, timestamp), argMin(response_time_ms, timestamp)
		FROM api_requests WHERE `+where+` AND `+failed+` AND trace_id != ''
		GROUP BY trace_id ORDER BY cityHash64(trace_id) LIMIT ?`, append(args, MaxOriginTraces)...)
	if err != nil {
		return nil, fmt.Errorf("incidents: failing traces: %w", err)
	}
	var roots []failingRoot
	for rows.Next() {
		var root failingRoot
		if err := rows.Scan(&root.Trace, &root.Span, &root.App, &root.Status, &root.Fingerprint, &root.DurationMs); err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("incidents: scan failing trace: %w", err)
		}
		roots = append(roots, root)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	_ = rows.Close()

	untraced, err := r.conn.Query(ctx, `SELECT app_id, count() FROM api_requests WHERE `+where+` AND `+failed+` AND trace_id = '' GROUP BY app_id`, args...)
	if err != nil {
		return nil, fmt.Errorf("incidents: failing requests without a trace: %w", err)
	}
	defer func() { _ = untraced.Close() }()
	for untraced.Next() {
		var app uuid.UUID
		var n uint64
		if err := untraced.Scan(&app, &n); err != nil {
			return nil, fmt.Errorf("incidents: scan untraced failures: %w", err)
		}
		counts[originRef{App: app}] += int(n)
	}
	return roots, untraced.Err()
}

// traceGraphs reads the spans and requests of the traces of the roots.
func (r *Reader) traceGraphs(ctx context.Context, s Scope, roots []failingRoot) (map[string]traceGraph, error) {
	graphs := map[string]traceGraph{}
	if len(roots) == 0 {
		return graphs, nil
	}
	traces := make([]string, len(roots))
	for i, root := range roots {
		traces[i] = root.Trace
		graphs[root.Trace] = traceGraph{children: map[string][]walkSpan{}, requests: map[string]walkRequest{}}
	}
	spans, err := r.conn.Query(ctx, `SELECT trace_id, span_id, parent_span_id, app_id, kind, status, status_code, duration_ms, attributes['http.url'] FROM api_spans
		WHERE project_id = ? AND environment = ? AND trace_id IN ? ORDER BY timestamp, span_id`, s.ProjectID, s.Environment, traces)
	if err != nil {
		return nil, fmt.Errorf("incidents: origin spans: %w", err)
	}
	for spans.Next() {
		var trace string
		var sp walkSpan
		if err := spans.Scan(&trace, &sp.ID, &sp.Parent, &sp.App, &sp.Kind, &sp.Status, &sp.StatusCode, &sp.DurationMs, &sp.URL); err != nil {
			_ = spans.Close()
			return nil, fmt.Errorf("incidents: scan origin span: %w", err)
		}
		graphs[trace].children[sp.Parent] = append(graphs[trace].children[sp.Parent], sp)
	}
	if err := spans.Err(); err != nil {
		return nil, err
	}
	_ = spans.Close()

	requests, err := r.conn.Query(ctx, `SELECT trace_id, span_id, app_id, status_code, fingerprint, response_time_ms FROM api_requests
		WHERE project_id = ? AND environment = ? AND trace_id IN ? AND timestamp >= ? AND timestamp <= ?`,
		s.ProjectID, s.Environment, traces, s.From.Add(-traceSlack).UTC(), s.To.Add(traceSlack).UTC())
	if err != nil {
		return nil, fmt.Errorf("incidents: origin requests: %w", err)
	}
	defer func() { _ = requests.Close() }()
	for requests.Next() {
		var trace string
		var req walkRequest
		if err := requests.Scan(&trace, &req.Span, &req.App, &req.Status, &req.Fingerprint, &req.DurationMs); err != nil {
			return nil, fmt.Errorf("incidents: scan origin request: %w", err)
		}
		graphs[trace].requests[req.Span] = req
	}
	return graphs, requests.Err()
}

// topIssueFingerprints lists the Fingerprints failing most in an app within a
// scope, most first.
func (r *Reader) topIssueFingerprints(ctx context.Context, s Scope, limit int) ([]string, error) {
	where, args := s.evidenceWhere()
	rows, err := r.conn.Query(ctx, `SELECT fingerprint FROM api_requests
		WHERE `+where+` AND (`+s.Failure.condition()+`) AND fingerprint != '' AND fingerprint_version = ?
		GROUP BY fingerprint ORDER BY count() DESC, fingerprint LIMIT ?`, append(args, uint8(fingerprint.Version), limit)...)
	if err != nil {
		return nil, fmt.Errorf("incidents: top issues: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []string
	for rows.Next() {
		var fp string
		if err := rows.Scan(&fp); err != nil {
			return nil, fmt.Errorf("incidents: scan top issue: %w", err)
		}
		out = append(out, fp)
	}
	return out, rows.Err()
}
