//go:build integration

package incidents_test

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/incidents"
	"github.com/apilens/apilens/internal/pipeline"
)

func countLevels(logs []incidents.EvidenceLog) map[string]int {
	n := map[string]int{}
	for _, l := range logs {
		n[l.Level]++
	}
	return n
}

// bigLogs is count lines of size bytes at each of levels, all in the worst
// sample's trace.
func (f *evidenceFixture) bigLogs(t *testing.T, size, count int, levels ...string) {
	t.Helper()
	at := f.worstAt()
	var rows []pipeline.LogRow
	for _, level := range levels {
		for i := range count {
			rows = append(rows, pipeline.LogRow{
				Timestamp: at.Add(time.Duration(len(rows)+1) * time.Millisecond), Level: level,
				Message: fmt.Sprintf("%s %03d %s", level, i, strings.Repeat("x", size)), TraceID: workTrace,
			})
		}
	}
	f.insertLogs(t, rows...)
}

// failingConsumers adds n consumers that each got one fast failed response.
func (f *evidenceFixture) failingConsumers(t *testing.T, n int) {
	t.Helper()
	var rows []pipeline.RequestRow
	for i := range n {
		rows = append(rows, f.request(f.started.Add(2*time.Minute), "GET", "/cart", 503, 5, fmt.Sprintf("extra-%02d", i)))
	}
	f.insert(t, rows...)
}

// TestEvidenceBudgetCutOrder: over MaxEvidenceBytes a bundle loses spans, then
// logs below ERROR (lowest level first, across all samples), then Affected
// consumers, then payloads, and ERROR and above last. The Diagnosis stays.
func TestEvidenceBudgetCutOrder(t *testing.T) {
	huge := strings.Repeat("x", 20<<10)
	bigSpans := func(f *evidenceFixture) {
		spans := make([]pipeline.SpanRow, incidents.MaxTraceSpans)
		for i := range spans {
			spans[i] = f.span(workTrace, fmt.Sprintf("%016x", i+1000), "", huge, f.worstAt())
		}
		f.insertSpans(t, spans...)
	}

	tests := []struct {
		name  string
		setup func(f *evidenceFixture)
		check func(t *testing.T, got incidents.EvidenceView, consumers int)
	}{
		{
			name: "spans go first, then INFO before any Affected consumer",
			setup: func(f *evidenceFixture) {
				bigSpans(f)
				f.bigLogs(t, 6<<10, 100, "INFO")
				f.bigLogs(t, 1<<10, 60, "ERROR")
			},
			check: func(t *testing.T, got incidents.EvidenceView, consumers int) {
				s := worstSample(t, got)
				if len(s.Trace) != 0 {
					t.Fatalf("%d spans left, want them all cut before logs", len(s.Trace))
				}
				if n := countLevels(s.Logs); n["INFO"] != 0 || n["ERROR"] != 60 || !s.LogsCut {
					t.Fatalf("logs %v cut=%v, want INFO gone and every ERROR kept", n, s.LogsCut)
				}
				if len(got.AffectedConsumers.Consumers) != consumers {
					t.Fatalf("%d consumers left of %d, want none cut", len(got.AffectedConsumers.Consumers), consumers)
				}
			},
		},
		{
			name: "lowest level goes first",
			setup: func(f *evidenceFixture) {
				f.bigLogs(t, 3<<10, 50, "DEBUG", "INFO", "WARNING", "ERROR")
			},
			check: func(t *testing.T, got incidents.EvidenceView, consumers int) {
				s := worstSample(t, got)
				n := countLevels(s.Logs)
				if n["DEBUG"] != 0 || n["INFO"] != 50 || n["WARNING"] != 50 || n["ERROR"] != 50 {
					t.Fatalf("logs %v, want only DEBUG cut", n)
				}
			},
		},
		{
			name: "payloads are cut with ERROR lines intact",
			setup: func(f *evidenceFixture) {
				big := f.request(f.started.Add(6*time.Minute), "POST", "/pay", 500, 5000, "c2")
				big.TraceID, big.SpanID = workTrace, fmt.Sprintf("%016x", 2)
				big.RequestPayload, big.ResponsePayload = strings.Repeat("a", 300<<10), strings.Repeat("b", 300<<10)
				f.insert(t, big)
				f.bigLogs(t, 1<<10, 20, "ERROR")
			},
			check: func(t *testing.T, got incidents.EvidenceView, consumers int) {
				s := worstSample(t, got)
				if len(s.Request.RequestPayload) > 1<<10 || len(s.Request.ResponsePayload) > 1<<10 {
					t.Fatalf("payloads %d/%d bytes, want cut to 1 KiB", len(s.Request.RequestPayload), len(s.Request.ResponsePayload))
				}
				if n := countLevels(s.Logs); n["ERROR"] != 20 {
					t.Fatalf("logs %v, want every ERROR kept", n)
				}
				if len(got.AffectedConsumers.Consumers) != 0 {
					t.Fatalf("%d consumers left, want them cut before payloads", len(got.AffectedConsumers.Consumers))
				}
			},
		},
		{
			name: "ERROR lines are the last resort",
			setup: func(f *evidenceFixture) {
				f.bigLogs(t, 8<<10, 100, "ERROR")
			},
			check: func(t *testing.T, got incidents.EvidenceView, consumers int) {
				s := worstSample(t, got)
				if n := len(s.Logs); n == 0 || n >= 100 || !s.LogsCut {
					t.Fatalf("%d ERROR logs cut=%v, want some, but not all, kept", n, s.LogsCut)
				}
				if len(got.AffectedConsumers.Consumers) != 0 {
					t.Fatalf("%d consumers left, want them cut first", len(got.AffectedConsumers.Consumers))
				}
			},
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			f := newEvidenceFixture(t)
			inc := f.openIncident(t, "", 0)
			f.failingTraffic(t)
			f.failingConsumers(t, 30)
			f.capture(t)
			before := f.evidence(t, inc.ID, 0)
			if before.Truncated || before.AffectedConsumers.Count < 30 {
				t.Fatalf("fixture truncated=%v consumers=%d, want a small bundle", before.Truncated, before.AffectedConsumers.Count)
			}
			consumers := len(before.AffectedConsumers.Consumers)

			tc.setup(f)
			f.clock = f.now.Add(6 * time.Minute)
			f.capture(t)

			got := f.evidence(t, inc.ID, 0)
			if !got.Truncated {
				t.Fatal("bundle was not cut; the fixture is too small")
			}
			if got.Diagnosis == nil || got.Diagnosis.Origin.State != incidents.DiagnosisFound {
				t.Fatalf("diagnosis after cut = %+v, want it whole", got.Diagnosis)
			}
			tc.check(t, got, consumers)
		})
	}
}
