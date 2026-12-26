package incidents

import (
	"strings"
	"testing"
)

func TestFailureConditionScopesTheClientBurstToItsEndpoints(t *testing.T) {
	c := Failure{StatusFrom: 500, ServerCaused: []string{"ab12"}, BurstEndpoints: []Endpoint{{"GET", "/it's/{id}"}, {"POST", "/a\\b"}}}.condition()
	for _, want := range []string{
		"(status_code >= 500)",
		"fingerprint IN ('ab12')",
		"(method, path) IN (('GET', '/it\\'s/{id}'), ('POST', '/a\\\\b'))",
	} {
		if !strings.Contains(c, want) {
			t.Errorf("condition %q lacks %q", c, want)
		}
	}
}
