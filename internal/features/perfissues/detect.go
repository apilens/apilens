// Package perfissues finds performance problems in stored traces (ADR 0018):
// N+1 queries, slow queries and repeated outbound HTTP calls. The detectors
// are pure functions over the spans of one trace; the job in job.go runs them
// over the traces that settled since its last run and stores what they find.
package perfissues

import (
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/ingest/fingerprint"
)

// Detectors.
const (
	DetectorNPlusOne     = "n_plus_one_query"
	DetectorSlowQuery    = "slow_query"
	DetectorRepeatedHTTP = "repeated_http_call"
)

// Thresholds. A group is a finding only at or above them.
const (
	// NPlusOneMinCalls is the number of database calls with the same
	// statement under one parent span that makes an N+1 query.
	NPlusOneMinCalls = 10
	// NPlusOneMinTotalMs is the least time those calls take together.
	NPlusOneMinTotalMs = 50.0
	// SlowQueryMinMs is the duration that makes one database call slow.
	SlowQueryMinMs = 1000.0
	// RepeatedHTTPMinCalls is the number of outbound HTTP calls of the same
	// shape under one parent span that makes a repeated call.
	RepeatedHTTPMinCalls = 10
)

// MaxSubjectChars caps the statement or URL shape stored with a finding.
const MaxSubjectChars = 512

// Dependency kinds of a span, as ingest stores them in dep_kind.
const (
	kindDB   = "db"
	kindHTTP = "http"
)

// Span is one stored span, with what the detectors read of it.
type Span struct {
	AppID        uuid.UUID
	Environment  string
	SpanID       string
	ParentSpanID string
	Name         string
	Start        time.Time
	DurationMs   float64
	RootMethod   string
	RootPath     string
	ConsumerID   string
	DepKind      string
	DepSystem    string
	DepTarget    string
	DepOperation string
	// Statement is the text of a database call, empty when the span has none.
	Statement string
	// URL is the URL or path of an outbound HTTP call, empty when unknown.
	URL string
	// Method is the HTTP method of an outbound call, empty when unknown.
	Method string
}

// Finding is one performance problem of one trace: a detector, a parent span
// and a group of calls under it.
type Finding struct {
	Detector    string
	Fingerprint string
	AppID       uuid.UUID
	Environment string
	// Timestamp is the start of the offender span.
	Timestamp    time.Time
	ParentSpanID string
	// SpanID is the offender: the slowest span of a slow query, the first call
	// of an N+1 query or of a repeated HTTP call.
	SpanID     string
	RootMethod string
	RootPath   string
	ConsumerID string
	Calls      uint32
	TotalMs    float64
	MaxMs      float64
	DepSystem  string
	DepTarget  string
	// Subject is the normalised statement, or the method and URL shape.
	Subject string
}

type groupKey struct {
	parent, system, target, subject string
}

type group struct {
	first, slowest Span
	calls          uint32
	totalMs, maxMs float64
}

func (g *group) add(s Span) {
	if g.calls == 0 || s.Start.Before(g.first.Start) || s.Start.Equal(g.first.Start) && s.SpanID < g.first.SpanID {
		g.first = s
	}
	if g.calls == 0 || s.DurationMs > g.maxMs || s.DurationMs == g.maxMs && s.SpanID < g.slowest.SpanID {
		g.slowest, g.maxMs = s, s.DurationMs
	}
	g.calls++
	g.totalMs += s.DurationMs
}

// Detect runs every detector over the spans of one trace. It returns at most
// one finding per detector, parent span and group, oldest offender first. A
// slow query inside an N+1 group is a finding of its own.
func Detect(spans []Span) []Finding {
	queries := map[groupKey]*group{}
	slow := map[groupKey]*group{}
	calls := map[groupKey]*group{}
	add := func(m map[groupKey]*group, k groupKey, s Span) {
		g := m[k]
		if g == nil {
			g = &group{}
			m[k] = g
		}
		g.add(s)
	}
	for _, s := range spans {
		switch s.DepKind {
		case kindDB:
			k := groupKey{s.ParentSpanID, s.DepSystem, s.DepTarget, querySubject(s)}
			add(queries, k, s)
			if s.DurationMs >= SlowQueryMinMs {
				add(slow, k, s)
			}
		case kindHTTP:
			add(calls, groupKey{s.ParentSpanID, s.DepSystem, s.DepTarget, callSubject(s)}, s)
		}
	}
	var out []Finding
	for k, g := range queries {
		if g.calls >= NPlusOneMinCalls && g.totalMs >= NPlusOneMinTotalMs {
			out = append(out, finding(DetectorNPlusOne, k, g, g.first))
		}
	}
	for k, g := range slow {
		out = append(out, finding(DetectorSlowQuery, k, g, g.slowest))
	}
	for k, g := range calls {
		if g.calls >= RepeatedHTTPMinCalls {
			out = append(out, finding(DetectorRepeatedHTTP, k, g, g.first))
		}
	}
	sort.Slice(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if !a.Timestamp.Equal(b.Timestamp) {
			return a.Timestamp.Before(b.Timestamp)
		}
		if a.Detector != b.Detector {
			return a.Detector < b.Detector
		}
		if a.SpanID != b.SpanID {
			return a.SpanID < b.SpanID
		}
		return a.Fingerprint < b.Fingerprint
	})
	return out
}

func finding(detector string, k groupKey, g *group, offender Span) Finding {
	return Finding{
		Detector:     detector,
		Fingerprint:  Fingerprint(detector, offender.RootMethod, offender.RootPath, k.system, k.target, k.subject),
		AppID:        offender.AppID,
		Environment:  offender.Environment,
		Timestamp:    offender.Start,
		ParentSpanID: k.parent,
		SpanID:       offender.SpanID,
		RootMethod:   offender.RootMethod,
		RootPath:     offender.RootPath,
		ConsumerID:   offender.ConsumerID,
		Calls:        g.calls,
		TotalMs:      g.totalMs,
		MaxMs:        g.maxMs,
		DepSystem:    k.system,
		DepTarget:    k.target,
		Subject:      k.subject,
	}
}

// Fingerprint groups the findings of one detector for one endpoint, one
// dependency and one normalised statement or URL shape.
func Fingerprint(detector, rootMethod, rootPath, system, target, subject string) string {
	return fingerprint.Performance(detector, rootMethod+" "+rootPath, system, target, subject)
}

// querySubject is the normalised statement of a database span, or its name and
// operation when it carries no statement text.
func querySubject(s Span) string {
	if st := fingerprint.Statement(s.Statement); st != "" {
		return capSubject(st)
	}
	name := fingerprint.Statement(s.Name)
	if s.DepOperation == "" || strings.HasPrefix(strings.ToUpper(name), strings.ToUpper(s.DepOperation)) {
		return capSubject(name)
	}
	return capSubject(strings.TrimSpace(s.DepOperation + " " + name))
}

// callSubject is the method and path shape of an outbound HTTP span.
func callSubject(s Span) string {
	method := strings.ToUpper(s.Method)
	if method == "" {
		method = strings.ToUpper(s.DepOperation)
	}
	shape := ""
	if s.URL != "" {
		shape = fingerprint.PathShape(s.URL)
	} else {
		// No URL: the span name, with its ids replaced, stands for the shape.
		shape = fingerprint.Normalize(strings.TrimSpace(strings.TrimPrefix(s.Name, s.Method)))
	}
	return capSubject(strings.TrimSpace(method + " " + shape))
}

func capSubject(s string) string {
	r := []rune(s)
	if len(r) <= MaxSubjectChars {
		return s
	}
	return string(r[:MaxSubjectChars])
}
