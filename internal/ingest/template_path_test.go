package ingest

import "testing"

// SDK paths go through the same templating as OTLP ones: a framework template is kept, and an
// untemplated path loses its ids so one endpoint is one row.
func TestTemplatePathForSDKPaths(t *testing.T) {
	cases := map[string]string{
		"/feedback/28d9471a-dd73-4c5f-be1c-c561f08b469a":                       "/feedback/{uuid}",
		"/mira-harness/sessions/650ce171-b048-4771-bbcd-6b19e23c5678/activity": "/mira-harness/sessions/{uuid}/activity",
		"/orders/12345":               "/orders/{id}",
		"/users/{id}/cards":           "/users/{id}/cards",
		"/v1/charges":                 "/v1/charges",
		"/blobs/0123456789abcdef0123": "/blobs/{id}",
	}
	for in, want := range cases {
		if got := templatePath(canonicalRoute(in)); got != want {
			t.Errorf("templatePath(%q) = %q, want %q", in, got, want)
		}
	}
}
