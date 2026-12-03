package ingest

import (
	"testing"

	coltrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
)

func TestOTLPServerSpanNamedByRoute(t *testing.T) {
	cases := []struct {
		name  string
		kind  tracepb.Span_SpanKind
		span  string
		attrs []*commonpb.KeyValue
		want  string
	}{
		{"java legacy attrs, raw path name", tracepb.Span_SPAN_KIND_SERVER, "GET /users/42",
			[]*commonpb.KeyValue{str("http.method", "GET"), str("http.route", "/users/{id}")}, "GET /users/{id}"},
		{"java generic name", tracepb.Span_SPAN_KIND_SERVER, "HTTP GET",
			[]*commonpb.KeyValue{str("http.request.method", "get"), str("http.route", "/users/{id}")}, "GET /users/{id}"},
		{"already named by route", tracepb.Span_SPAN_KIND_SERVER, "GET /users/{id}",
			[]*commonpb.KeyValue{str("http.request.method", "GET"), str("http.route", "/users/{id}")}, "GET /users/{id}"},
		{"no route keeps name", tracepb.Span_SPAN_KIND_SERVER, "GET /users/42",
			[]*commonpb.KeyValue{str("http.request.method", "GET")}, "GET /users/42"},
		{"client span untouched", tracepb.Span_SPAN_KIND_CLIENT, "GET",
			[]*commonpb.KeyValue{str("http.request.method", "GET"), str("http.route", "/users/{id}")}, "GET"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			sink := &fakeSink{}
			h := newEdge(t, fakeVerifier{}, sink)
			span := &tracepb.Span{
				TraceId: traceID, SpanId: spanID, Name: c.span, Kind: c.kind,
				StartTimeUnixNano: startNs, EndTimeUnixNano: startNs + 1_000_000, Attributes: c.attrs,
			}
			req := &coltrace.ExportTraceServiceRequest{ResourceSpans: []*tracepb.ResourceSpans{
				{Resource: resource("storefront"), ScopeSpans: []*tracepb.ScopeSpans{{Spans: []*tracepb.Span{span}}}},
			}}
			if rec := otlpPost(t, h, "/otlp/v1/traces", req); rec.Code != 200 || len(sink.spans) != 1 {
				t.Fatalf("code = %d, spans = %d", rec.Code, len(sink.spans))
			}
			if got := sink.spans[0].Name; got != c.want {
				t.Fatalf("name = %q, want %q", got, c.want)
			}
		})
	}
}
