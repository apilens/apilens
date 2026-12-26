package incidents_test

import (
	"reflect"
	"testing"

	"github.com/apilens/apilens/internal/features/incidents"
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
		PeakFailingShare: 0.97,
	}
	want := incidents.ImpactSummary{AffectedConsumers: 3, AnonymousShare: 0.3, EndpointCount: 2, PeakFailingShare: 0.97}
	if got := i.Summary(); got != want {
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
