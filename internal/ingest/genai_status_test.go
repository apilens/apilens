package ingest

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	coltrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
)

const leakyText = "secret prompt text jane@example.com sk-proj-abcdefghijklmnop1234"

// sendFailedSpan sends one failed span with attrs, a status message and an
// exception event through a receiver and returns the sink.
func sendFailedSpan(t *testing.T, otlp bool, attrs []*commonpb.KeyValue) *fakeSink {
	t.Helper()
	sink := &fakeSink{}
	h := newEdge(t, fakeVerifier{}, sink)
	exc := []*commonpb.KeyValue{str("exception.type", "ValidationError"), str("exception.message", "input_value='"+leakyText+"'"),
		str("exception.stacktrace", "Traceback...\n  reply = '"+leakyText+"'")}
	if otlp {
		span := &tracepb.Span{TraceId: traceID, SpanId: spanID, Name: "op", Kind: tracepb.Span_SPAN_KIND_INTERNAL,
			StartTimeUnixNano: startNs, EndTimeUnixNano: startNs + 25_000_000, Attributes: attrs,
			Status: &tracepb.Status{Code: tracepb.Status_STATUS_CODE_ERROR, Message: leakyText},
			Events: []*tracepb.Span_Event{{Name: "exception", TimeUnixNano: startNs, Attributes: exc}}}
		req := &coltrace.ExportTraceServiceRequest{ResourceSpans: []*tracepb.ResourceSpans{
			{Resource: resource("storefront"), ScopeSpans: []*tracepb.ScopeSpans{{Spans: []*tracepb.Span{span}}}},
		}}
		if rec := otlpPost(t, h, "/otlp/v1/traces", req); rec.Code != http.StatusOK || len(sink.spans) != 1 {
			t.Fatalf("otlp: code = %d, spans = %d", rec.Code, len(sink.spans))
		}
		return sink
	}
	m := map[string]string{}
	for _, kv := range attrs {
		m[kv.GetKey()] = kv.GetValue().GetStringValue()
	}
	ea := map[string]string{}
	for _, kv := range exc {
		ea[kv.GetKey()] = kv.GetValue().GetStringValue()
	}
	b, _ := json.Marshal(map[string]any{"spans": []map[string]any{{
		"app_id": "storefront", "timestamp": "2026-10-22T11:00:00Z", "trace_id": "4bf92f3577b34da6a3ce929d0e0e4736",
		"span_id": "00f067aa0ba902b7", "name": "op", "status": "error", "status_message": leakyText, "attributes": m,
		"events": []map[string]any{{"name": "exception", "attributes": ea}},
	}}})
	if rec := post(t, h, "/v1/traces", string(b), nil); rec.Code != http.StatusOK || len(sink.spans) != 1 {
		t.Fatalf("sdk: code = %d %s, spans = %d", rec.Code, rec.Body, len(sink.spans))
	}
	return sink
}

// A classified GenAI span keeps its failure but not its text: frameworks put
// prompts and replies in the status message and the exception message and
// stack trace (pydantic's input_value=..., set_status(ERROR, str(exc))). The
// span's status message is blanked, and the exception log derived from it
// says only the exception type.
func TestClassifiedSpansHideStatusAndExceptionText(t *testing.T) {
	for name, attrs := range map[string][]*commonpb.KeyValue{
		"gen_ai":   {str("gen_ai.operation.name", "chat"), str("gen_ai.request.model", "gpt-4o"), str("gen_ai.provider.name", "openai")},
		"langfuse": {str("langfuse.observation.type", "generation")},
		"mlflow":   {str("mlflow.spanType", `"CHAT_MODEL"`)},
		"mastra":   {str("mastra.span.type", "agent_run")},
	} {
		t.Run(name, func(t *testing.T) {
			receivers(t, func(t *testing.T, otlp bool) {
				sink := sendFailedSpan(t, otlp, attrs)
				sp := sink.spans[0]
				if sp.Status != "error" || sp.StatusMessage != "" {
					t.Errorf("span status %q, message %q; want error with no message", sp.Status, sp.StatusMessage)
				}
				for _, l := range sink.logs {
					if l.Message != "ValidationError" || l.Payload != "" || strings.Contains(fmt.Sprint(l.Attributes), "secret") {
						t.Errorf("derived exception log = %q / %q / %v, want the type only", l.Message, l.Payload, l.Attributes)
					}
				}
				if otlp && len(sink.logs) != 1 {
					t.Errorf("derived exception logs = %d, want 1", len(sink.logs))
				}
			})
		})
	}
}

// Every derived exception log has emails and keys redacted, on any span.
func TestExceptionLogsRedactSecrets(t *testing.T) {
	sink := sendFailedSpan(t, true, []*commonpb.KeyValue{str("http.route", "/charge")})
	if len(sink.logs) != 1 {
		t.Fatalf("logs = %d", len(sink.logs))
	}
	l := sink.logs[0]
	for _, s := range []string{l.Message, l.Payload} {
		if strings.Contains(s, "jane@example.com") || strings.Contains(s, "sk-proj-") || !strings.Contains(s, "[redacted]") {
			t.Errorf("derived log text not redacted: %q", s)
		}
	}
	if sink.spans[0].StatusMessage == "" {
		t.Error("an unclassified span lost its status message")
	}
}

// The kind of a Langfuse/MLflow/Mastra span is read before the attribute cap,
// so a span with more attributes than the cap is still classified, whatever
// order its attributes come in; the JSON path's cap is deterministic.
func TestGenaiKindReadBeforeTheCap(t *testing.T) {
	receivers(t, func(t *testing.T, otlp bool) {
		var attrs []*commonpb.KeyValue
		for i := range maxAttributes + 6 {
			attrs = append(attrs, str(fmt.Sprintf("a%03d.note", i), "secret prompt text"))
		}
		attrs = append(attrs, str("langfuse.observation.type", "generation"))
		m := map[string]string{}
		for _, kv := range attrs {
			m[kv.GetKey()] = kv.GetValue().GetStringValue()
		}
		var row = sendSpan(t, otlp, m, nil)
		if otlp {
			row = sendFailedSpan(t, true, attrs).spans[0]
		}
		for k, v := range row.Attributes {
			if strings.Contains(v, "secret") {
				t.Fatalf("attribute %s kept: the span was not classified past the cap", k)
			}
		}
	})
	// Sorted keys: the same attributes are kept every time.
	in := map[string]json.RawMessage{}
	for i := range maxAttributes + 6 {
		in[fmt.Sprintf("k%03d", i)] = json.RawMessage(`"v"`)
	}
	first := attributesN(in, maxAttributes)
	for range 20 {
		if got := attributesN(in, maxAttributes); fmt.Sprint(got) != fmt.Sprint(first) {
			t.Fatal("attributesN keeps a different set each time")
		}
	}
	if _, ok := first["k000"]; !ok {
		t.Error("attributesN did not keep the first keys in order")
	}
}
