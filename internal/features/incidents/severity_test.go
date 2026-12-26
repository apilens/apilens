package incidents_test

import (
	"testing"

	"github.com/apilens/apilens/internal/features/incidents"
)

func TestSeverityOf(t *testing.T) {
	tests := []struct {
		name string
		in   incidents.SeverityInput
		want string
	}{
		{"production at 10% failing is medium", incidents.SeverityInput{Production: true, FailingShare: 0.10, Consumers: 2}, "medium"},
		{"20% failing is high", incidents.SeverityInput{Production: true, FailingShare: 0.20}, "high"},
		{"5 consumers is high", incidents.SeverityInput{Production: true, Consumers: 5}, "high"},
		{"anonymous traffic counts as one consumer", incidents.SeverityInput{Production: true, Consumers: 4, AnonymousShare: 0.3}, "high"},
		{"50% failing in production is critical", incidents.SeverityInput{Production: true, FailingShare: 0.5}, "critical"},
		{"25 consumers in production is critical", incidents.SeverityInput{Production: true, Consumers: 25}, "critical"},
		{"24 consumers and anonymous traffic is critical", incidents.SeverityInput{Production: true, Consumers: 24, AnonymousShare: 0.1}, "critical"},
		{"app down in production is critical", incidents.SeverityInput{Production: true, AppDown: true}, "critical"},
		{"60% failing in staging stops at medium", incidents.SeverityInput{FailingShare: 0.6, Consumers: 40, AppDown: true}, "medium"},
		{"latency-only is low", incidents.SeverityInput{Production: true, LatencyOnly: true, Consumers: 30}, "low"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := incidents.SeverityOf(tt.in); got != tt.want {
				t.Fatalf("SeverityOf(%+v) = %q, want %q", tt.in, got, tt.want)
			}
		})
	}
}

func TestHigherSeverity(t *testing.T) {
	for _, tt := range []struct {
		a, b string
		want bool
	}{{"high", "medium", true}, {"medium", "high", false}, {"high", "high", false}, {"low", "medium", false}, {"critical", "low", true}} {
		if got := incidents.HigherSeverity(tt.a, tt.b); got != tt.want {
			t.Errorf("HigherSeverity(%s, %s) = %v", tt.a, tt.b, got)
		}
	}
}
