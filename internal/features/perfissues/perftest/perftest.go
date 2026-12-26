// Package perftest builds the spans of traces the performance detectors
// find something in, for integration tests.
package perftest

import (
	"fmt"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/ingest/pipeline"
)

// Trace is the identity of a fixture trace: where and when its request ran.
type Trace struct {
	ProjectID   uuid.UUID
	AppID       uuid.UUID
	Environment string
	TraceID     string
	// Start is the start of the root span.
	Start      time.Time
	Method     string
	Path       string
	ConsumerID string
}

// RootSpanID is the span id of a fixture trace's root span.
const RootSpanID = "0000000000001000"

// ChildSpanID is the span id of the i-th call of a fixture trace.
func ChildSpanID(i int) string { return fmt.Sprintf("%016x", 0x2000+i) }

func (t Trace) span(id, parent, name, kind string, at time.Time, ms float64) pipeline.SpanRow {
	return pipeline.SpanRow{
		ProjectID: t.ProjectID, AppID: t.AppID, Environment: t.Environment, Timestamp: at, TraceID: t.TraceID,
		SpanID: id, ParentSpanID: parent, Name: name, Kind: kind, ServiceName: "storefront", DurationMs: ms, Status: "ok",
		Attributes: map[string]string{}, RootMethod: t.Method, RootPath: t.Path, ConsumerID: t.ConsumerID, Attribution: "request",
	}
}

func (t Trace) root(ms float64) pipeline.SpanRow {
	s := t.span(RootSpanID, "", t.Method+" "+t.Path, "server", t.Start, ms)
	s.StatusCode = 200
	return s
}

// Queries is a trace whose root span makes n database calls of ms
// milliseconds each with the same statement and a different literal.
func (t Trace) Queries(n int, ms float64) []pipeline.SpanRow {
	out := []pipeline.SpanRow{t.root(ms*float64(n) + 5)}
	for i := 0; i < n; i++ {
		s := t.span(ChildSpanID(i), RootSpanID, "SELECT shop", "client", t.Start.Add(time.Duration(i+1)*time.Millisecond), ms)
		s.Attributes = map[string]string{"db.system": "postgresql", "db.name": "shop", "db.statement": fmt.Sprintf("SELECT * FROM users WHERE id = %d", 100+i)}
		s.DepKind, s.DepSystem, s.DepTarget, s.DepOperation = "db", "postgresql", "shop", "SELECT"
		out = append(out, s)
	}
	return out
}

// SlowQuery is a trace whose root span makes one database call of ms
// milliseconds.
func (t Trace) SlowQuery(ms float64) []pipeline.SpanRow {
	s := t.span(ChildSpanID(0), RootSpanID, "SELECT shop", "client", t.Start.Add(time.Millisecond), ms)
	s.Attributes = map[string]string{"db.system": "postgresql", "db.name": "shop", "db.statement": "SELECT * FROM orders WHERE total > 500 ORDER BY created_at"}
	s.DepKind, s.DepSystem, s.DepTarget, s.DepOperation = "db", "postgresql", "shop", "SELECT"
	return []pipeline.SpanRow{t.root(ms + 5), s}
}

// Calls is a trace whose root span makes n outbound HTTP calls of ms
// milliseconds each to the same URL shape with a different id.
func (t Trace) Calls(n int, ms float64) []pipeline.SpanRow {
	out := []pipeline.SpanRow{t.root(ms*float64(n) + 5)}
	for i := 0; i < n; i++ {
		s := t.span(ChildSpanID(i), RootSpanID, "GET", "client", t.Start.Add(time.Duration(i+1)*time.Millisecond), ms)
		s.Attributes = map[string]string{"http.request.method": "GET", "url.full": fmt.Sprintf("http://inventory:8080/items/%d/stock?warehouse=7", 100+i)}
		s.DepKind, s.DepSystem, s.DepTarget, s.DepOperation = "http", "http", "inventory:8080", "GET"
		out = append(out, s)
	}
	return out
}

// Subjects of the fixture findings.
const (
	QuerySubject     = "SELECT * FROM users WHERE id = ?"
	SlowQuerySubject = "SELECT * FROM orders WHERE total > ? ORDER BY created_at"
	CallSubject      = "GET /items/{id}/stock"
)
