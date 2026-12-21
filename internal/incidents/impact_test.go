package incidents_test

import (
	"reflect"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/incidents"
)

func TestFailureOf(t *testing.T) {
	cases := []struct {
		name  string
		rules []incidents.RuleCriteria
		want  incidents.Failure
	}{
		{"error rate counts every 4xx and 5xx", []incidents.RuleCriteria{{Metric: "error_rate", Threshold: 0.1}}, incidents.Failure{StatusFrom: 400}},
		{"server errors count only 5xx", []incidents.RuleCriteria{{Metric: "server_errors", Threshold: 5}}, incidents.Failure{StatusFrom: 500}},
		{"client errors count only 4xx", []incidents.RuleCriteria{{Metric: "client_error_rate", Threshold: 0.2}}, incidents.Failure{StatusFrom: 400, StatusTo: 499}},
		{"server and client rules cover every error", []incidents.RuleCriteria{{Metric: "server_errors"}, {Metric: "client_errors"}}, incidents.Failure{StatusFrom: 400}},
		{"a latency-only incident counts responses slower than the threshold", []incidents.RuleCriteria{{Metric: "p95", Threshold: 800}}, incidents.Failure{SlowerThanMs: 800}},
		{"the lowest latency threshold wins", []incidents.RuleCriteria{{Metric: "p50", Threshold: 500}, {Metric: "p95", Threshold: 300}}, incidents.Failure{SlowerThanMs: 300}},
		{"latency beside errors counts both", []incidents.RuleCriteria{{Metric: "p95", Threshold: 800}, {Metric: "server_errors"}}, incidents.Failure{StatusFrom: 500, SlowerThanMs: 800}},
		{"no rule counts every error", nil, incidents.Failure{StatusFrom: 400}},
		{"a metric without requests counts every error", []incidents.RuleCriteria{{Metric: "cpu_pct_of_limit", Threshold: 90}}, incidents.Failure{StatusFrom: 400}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := incidents.FailureOf(c.rules); !reflect.DeepEqual(got, c.want) {
				t.Fatalf("FailureOf = %+v, want %+v", got, c.want)
			}
		})
	}
}

func TestImpactSummary(t *testing.T) {
	i := incidents.Impact{
		Consumers:        []incidents.AffectedConsumer{{ID: "a"}, {ID: "b"}, {ID: "c"}},
		Anonymous:        incidents.AnonymousTraffic{Failures: 30, Share: 0.3},
		Endpoints:        []incidents.AffectedEndpoint{{}, {}},
		PeakFailingShare: 0.97, Failures: 120, Trend: []int64{20, 100},
	}
	want := incidents.ImpactSummary{AffectedConsumers: 3, AnonymousShare: 0.3, EndpointCount: 2, PeakFailingShare: 0.97, Failures: 120, Trend: []int64{20, 100}}
	if got := i.Summary(); !reflect.DeepEqual(got, want) {
		t.Fatalf("Summary = %+v, want %+v", got, want)
	}
}

func TestImpactLine(t *testing.T) {
	s := incidents.ImpactSummary{AffectedConsumers: 38, EndpointCount: 4, PeakFailingShare: 0.41}
	if got, want := s.Line(), "38 consumers · 4 endpoints · 41% failing"; got != want {
		t.Fatalf("Line = %q, want %q", got, want)
	}
	one := incidents.ImpactSummary{AffectedConsumers: 1, EndpointCount: 1, PeakFailingShare: 0.004}
	if got, want := one.Line(), "1 consumer · 1 endpoint · <1% failing"; got != want {
		t.Fatalf("Line = %q, want %q", got, want)
	}
}

func TestFailureTrend(t *testing.T) {
	from := time.Date(2026, 12, 1, 10, 0, 30, 0, time.UTC)
	failing := func(minutesIn ...int) []incidents.MinuteTraffic {
		var out []incidents.MinuteTraffic
		for _, m := range minutesIn {
			out = append(out, incidents.MinuteTraffic{Minute: from.Add(time.Duration(m) * time.Minute).Truncate(time.Minute), Failures: 5, Requests: 10})
		}
		return out
	}
	steps := func(n int, at ...int) []int64 {
		out := make([]int64, n)
		for _, i := range at {
			out[i] += 5
		}
		return out
	}
	cases := []struct {
		name    string
		minutes []incidents.MinuteTraffic
		to      time.Time
		want    []int64
	}{
		{"a window under 24 minutes has one step per minute", failing(0, 1, 2), from.Add(4*time.Minute + 10*time.Second), steps(5, 0, 1, 2)},
		{"a quiet window is all zeros", nil, from.Add(3 * time.Minute), steps(4)},
		{"a window under a minute has one step", failing(0), from.Add(10 * time.Second), steps(1, 0)},
		{"a window of 24 minutes keeps a step per minute", failing(23), from.Add(23*time.Minute + 30*time.Second), steps(24, 23)},
		{"a long window folds into 24 equal steps", failing(0, 30, 59, 60), from.Add(2 * time.Hour), steps(24, 0, 5, 11, 11)},
		{"the last minute lands in the last step", failing(119), from.Add(2 * time.Hour), steps(24, 23)},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := incidents.FailureTrend(c.minutes, from, c.to); !reflect.DeepEqual(got, c.want) {
				t.Fatalf("FailureTrend = %v, want %v", got, c.want)
			}
		})
	}
}
