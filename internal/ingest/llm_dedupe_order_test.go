package ingest

import (
	"encoding/hex"
	"net/http"
	"testing"

	coltrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
)

// A framework span that reaches the edge before the SDK's own record of the
// same call: the call is counted once (the span's twin, held and then moved
// by the reconcile job) and the SDK record's prompt and reply are kept,
// stored under the identity the span's call is stored under.
func TestSpanFirstNeverDropsTheSDKRecord(t *testing.T) {
	sink := &fakeSink{}
	e, h := contentEdge(t, contentVerifier{}, sink)
	span := &tracepb.Span{
		TraceId: traceID, SpanId: spanID, Name: "chat gpt-4o", Kind: tracepb.Span_SPAN_KIND_CLIENT,
		StartTimeUnixNano: startNs, EndTimeUnixNano: startNs + 25_000_000,
		Attributes: []*commonpb.KeyValue{
			str("gen_ai.operation.name", "chat"), str("gen_ai.provider.name", "openai"), str("gen_ai.request.model", "gpt-4o"),
			str("gen_ai.response.id", "chatcmpl-1"), num("gen_ai.usage.input_tokens", 10), num("gen_ai.usage.output_tokens", 2),
		},
	}
	req := &coltrace.ExportTraceServiceRequest{ResourceSpans: []*tracepb.ResourceSpans{
		{Resource: resource("storefront"), ScopeSpans: []*tracepb.ScopeSpans{{Spans: []*tracepb.Span{span}}}},
	}}
	if rec := otlpPost(t, h, "/otlp/v1/traces", req); rec.Code != http.StatusOK || len(sink.pending) != 1 {
		t.Fatalf("span: code %d, pending %d", rec.Code, len(sink.pending))
	}
	// The SDK's record of the same call (same trace, span and response id), with content.
	body := `{"llm_calls":[{"app_id":"storefront","timestamp":"2026-10-22T11:59:55Z","provider":"openai","request_model":"gpt-4o",
		"trace_id":"` + hex.EncodeToString(traceID) + `","span_id":"` + hex.EncodeToString(spanID) + `","response_id":"chatcmpl-1",
		"method":"POST","path":"/chat","content":` + chatContent + `}]}`
	rec := post(t, h, "/v1/llm-calls", body, nil)
	e.waitLlmContent()
	if rec.Code != http.StatusOK || len(sink.llmCalls) != 0 || len(sink.llmContent) != 1 {
		t.Fatalf("SDK record after the span: code %d %s, calls %d (want 0: the span's twin is the call), content %d",
			rec.Code, rec.Body, len(sink.llmCalls), len(sink.llmContent))
	}
	twin, c := sink.pending[0], sink.llmContent[0]
	if c.AppID != twin.AppID || !c.Timestamp.Equal(twin.Timestamp) || c.Attempt != twin.Attempt || c.TraceID != twin.TraceID ||
		c.SpanID != twin.SpanID || c.RequestModel != twin.RequestModel || c.ResponseID != twin.ResponseID {
		t.Errorf("content identity %+v, want the span call's %+v", c, twin.LlmCallRow)
	}
	// A repeat of the SDK record stores nothing more.
	post(t, h, "/v1/llm-calls", body, nil)
	e.waitLlmContent()
	if len(sink.llmCalls) != 0 || len(sink.llmContent) != 1 {
		t.Fatalf("after an SDK repeat: calls %d, content %d", len(sink.llmCalls), len(sink.llmContent))
	}
}
