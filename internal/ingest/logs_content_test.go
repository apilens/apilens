package ingest

import (
	"net/http"
	"strings"
	"testing"
)

// The SDK log receiver (/v1/logs) has the OTLP logs' protections: records of
// GenAI instrumentation loggers and GenAI message events are not stored,
// content attributes are dropped, and bodies have emails and keys redacted.
func TestSDKLogsDropLlmContent(t *testing.T) {
	sink := &fakeSink{}
	h := newEdge(t, fakeVerifier{}, sink)
	body := `{"logs":[
		{"app_id":"storefront","timestamp":"2026-10-22T11:00:00Z","level":"info","logger_name":"opentelemetry.instrumentation.openai_v2",
		 "message":"secret prompt text"},
		{"app_id":"storefront","timestamp":"2026-10-22T11:00:00Z","level":"info","logger_name":"app",
		 "message":"secret completion","attributes":{"event.name":"gen_ai.choice"}},
		{"app_id":"storefront","timestamp":"2026-10-22T11:00:00Z","level":"error","logger_name":"app",
		 "message":"charge failed for jane@example.com with sk-proj-abcdefghijklmnop1234",
		 "payload":"Traceback: key=\nsk-proj-abcdefghijklmnop1234",
		 "attributes":{"gen_ai.input.messages":"secret prompt text"," Input.Value ":"secret prompt text","gen_ai.request.model":"gpt-4o"}}]}`
	rec := post(t, h, "/v1/logs", body, nil)
	if rec.Code != http.StatusOK || len(sink.logs) != 1 {
		t.Fatalf("code %d %s, logs %d", rec.Code, rec.Body, len(sink.logs))
	}
	l := sink.logs[0]
	for _, s := range []string{l.Message, l.Payload} {
		if strings.Contains(s, "jane@example.com") || strings.Contains(s, "sk-proj-") {
			t.Errorf("not redacted: %q", s)
		}
	}
	for k, v := range l.Attributes {
		if strings.Contains(v, "secret") {
			t.Errorf("attribute %q kept", k)
		}
	}
	if l.Attributes["gen_ai.request.model"] != "gpt-4o" {
		t.Errorf("attributes = %v", l.Attributes)
	}
}
