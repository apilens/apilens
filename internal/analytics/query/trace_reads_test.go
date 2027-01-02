package query

import (
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/analytics/query/chsql"
)

func TestTraceReadsBounds(t *testing.T) {
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	day := 24 * time.Hour

	b, hinted, err := TraceReadInput{}.bounds(now)
	if err != nil || hinted || !b.from.Equal(time.Unix(0, 0)) || !b.to.Equal(now.Add(day)) {
		t.Errorf("no hint = %+v %v %v, want everything up to a day from now", b, hinted, err)
	}

	at := time.Date(2026, 12, 20, 4, 30, 0, 0, time.UTC)
	b, hinted, err = TraceReadInput{Start: "2026-12-20T10:00:00+05:30"}.bounds(now)
	if err != nil || !hinted || !b.from.Equal(at.Add(-day)) || !b.to.Equal(at.Add(day)) || b.from.Location() != time.UTC || b.to.Location() != time.UTC {
		t.Errorf("hint = %+v %v %v, want a day on each side of %s in UTC", b, hinted, err, at)
	}

	for _, bad := range []string{"yesterday", "2026-12-20", "1999-12-31T23:59:59Z", "9999-12-31T23:59:59Z", "2026-12-29T12:00:01Z"} {
		_, _, err := TraceReadInput{Start: bad}.bounds(now)
		var status interface{ GetStatus() int }
		if !errors.As(err, &status) || status.GetStatus() != 422 {
			t.Errorf("start %q: %v, want 422", bad, err)
		}
	}
}

func TestTraceReadsWhere(t *testing.T) {
	project := uuid.New()
	b := traceBounds{from: time.Unix(1, 0), to: time.Unix(2, 0)}
	where, args, err := traceWhere(project, "abc", b)
	if err != nil || where != traceDataset.Tenant+" = ? AND timestamp >= ? AND timestamp < ? AND trace_id = ?" ||
		!reflect.DeepEqual(args, []any{project, b.from, b.to, "abc"}) {
		t.Errorf("where = %q %v %v", where, args, err)
	}
	if where, args, err := traceWhere(uuid.Nil, "abc", b); !errors.Is(err, chsql.ErrNoProject) || where != "" || args != nil {
		t.Errorf("without a project = %q %v %v, want no SQL", where, args, err)
	}
	// Optional bounds: none leaves an older read exactly as it was.
	if sql, args := (*traceBounds)(nil).clause(); sql != "" || args != nil {
		t.Errorf("nil bounds = %q %v", sql, args)
	}
	if sql, args := b.clause(); strings.Count(sql, "?") != len(args) || len(args) != 2 {
		t.Errorf("bounds = %q %v", sql, args)
	}
	// Every placeholder of the search has its argument.
	if sql, args := traceMatch("boom", where, args); strings.Count(sql, "?") != len(args) {
		t.Errorf("search has %d placeholders and %d arguments", strings.Count(sql, "?"), len(args))
	}
}

// TestTraceReadsSummaryRules checks where the summary's start, duration and
// status come from as less and less of the trace is stored.
func TestTraceReadsSummaryRules(t *testing.T) {
	at := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	rooted := spanTotals{count: 3, first: at, end: at.Add(5 * time.Second), hasRoot: true, rootMs: 1234.567, environment: "production"}
	failed := rooted
	failed.errors = 1
	rootless := rooted
	rootless.hasRoot = false
	req := func(status uint16) []traceRequest {
		return []traceRequest{{Timestamp: at.Add(time.Second), ResponseTimeMs: 80, StatusCode: status, Environment: "staging"}}
	}
	logs := logTotals{count: 2, first: at.Add(time.Minute), environment: "dev"}
	for name, c := range map[string]struct {
		spans    spanTotals
		requests []traceRequest
		start    time.Time
		ms       float64
		status   string
		env      string
	}{
		"root span":                   {rooted, req(500), at, 1234.57, "ok", "production"},
		"failed span":                 {failed, req(200), at, 1234.57, "error", "production"},
		"no root span":                {rootless, nil, at, 5000, "ok", "production"},
		"requests only":               {spanTotals{}, req(200), at.Add(time.Second), 80, "ok", "staging"},
		"requests only, server error": {spanTotals{}, req(500), at.Add(time.Second), 80, "error", "staging"},
		"requests only, client error": {spanTotals{}, req(404), at.Add(time.Second), 80, "ok", "staging"},
		"logs only":                   {spanTotals{}, nil, at.Add(time.Minute), 0, "ok", "dev"},
	} {
		var out traceSummaryOutput
		out.describe(c.spans, logs, c.requests)
		d := out.Body
		if !d.Start.Equal(c.start) || d.DurationMs != c.ms || d.Status != c.status || d.Environment != c.env || d.Logs != 2 || d.Services == nil {
			t.Errorf("%s: start %s, %v ms, %s, %q, %d logs, services %v", name, d.Start, d.DurationMs, d.Status, d.Environment, d.Logs, d.Services)
		}
	}
}
