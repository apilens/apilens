package ingest

import (
	"encoding/json"
	"strings"
	"testing"

	coltrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"

	"github.com/apilens/apilens/internal/stacktrace"
)

const framesTrace = "Traceback (most recent call last):\n  File \"/app/orders.py\", line 42, in load\n    raise KeyError(order_id)\nKeyError: 'x'"

func decodeFrames(t *testing.T, raw string) stacktrace.Stack {
	t.Helper()
	var s stacktrace.Stack
	if err := json.Unmarshal([]byte(raw), &s); err != nil {
		t.Fatalf("frames %q: %v", raw, err)
	}
	return s
}

func TestSDKExceptionLogStoresFramesBesideTheRawText(t *testing.T) {
	sink := &fakeSink{}
	h := newEdge(t, fakeVerifier{}, sink)
	body := `{"logs":[` + exceptionRecord("KeyError: 'x'", framesTrace) + `,` + exceptionRecord("KeyError: y", "no stack here") + `]}`
	if rec := post(t, h, "/v1/logs", body, nil); rec.Code != 200 || len(sink.logs) != 2 {
		t.Fatalf("code %d %s", rec.Code, rec.Body)
	}
	if sink.logs[0].Payload != framesTrace {
		t.Fatalf("raw text = %q", sink.logs[0].Payload)
	}
	s := decodeFrames(t, sink.logs[0].Frames)
	if top := s.TopInApp(); s.Runtime != "python" || top == nil || top.File != "/app/orders.py" || top.Line != 42 || top.Function != "load" {
		t.Fatalf("frames = %+v", s)
	}
	if sink.logs[1].Frames != "" {
		t.Fatalf("an unknown runtime keeps raw text only, got frames %q", sink.logs[1].Frames)
	}
}

func TestOTLPExceptionEventLogStoresFrames(t *testing.T) {
	sink := &fakeSink{}
	h := newEdge(t, fakeVerifier{}, sink)
	stack := "Error: boom\n    at loadOrder (/app/src/orders.js:42:11)"
	span := &tracepb.Span{
		TraceId: traceID, SpanId: spanID, Name: "POST /charge", Kind: tracepb.Span_SPAN_KIND_SERVER,
		StartTimeUnixNano: startNs, EndTimeUnixNano: startNs + 25_000_000,
		Events: []*tracepb.Span_Event{{TimeUnixNano: startNs + 5_000_000, Name: "exception", Attributes: []*commonpb.KeyValue{
			str("exception.type", "Error"), str("exception.message", "boom"), str("exception.stacktrace", stack),
		}}},
	}
	req := &coltrace.ExportTraceServiceRequest{ResourceSpans: []*tracepb.ResourceSpans{
		{Resource: resource("storefront"), ScopeSpans: []*tracepb.ScopeSpans{{Spans: []*tracepb.Span{span}}}},
	}}
	if rec := otlpPost(t, h, "/otlp/v1/traces", req); rec.Code != 200 || len(sink.logs) != 1 {
		t.Fatalf("code = %d, logs = %d", rec.Code, len(sink.logs))
	}
	s := decodeFrames(t, sink.logs[0].Frames)
	if top := s.TopInApp(); s.Runtime != "node" || top == nil || top.Function != "loadOrder" || top.Column != 11 {
		t.Fatalf("frames = %+v", s)
	}
}

func TestSourceMappedExceptionStoresFramesMarkedRuntimeMapped(t *testing.T) {
	sink := &fakeSink{}
	h := newEdge(t, fakeVerifier{}, sink)
	node := "Error: boom\n    at loadOrder (/app/src/orders.ts:42:11)"
	flagged := strings.TrimSuffix(exceptionRecord("Error: boom", node), "}") + `,"attributes":{"exception.source_maps":"enabled"}}`
	body := `{"logs":[` + flagged + `,` + exceptionRecord("Error: boom", node) + `]}`
	if rec := post(t, h, "/v1/logs", body, nil); rec.Code != 200 || len(sink.logs) != 2 {
		t.Fatalf("code %d %s", rec.Code, rec.Body)
	}
	mapped := decodeFrames(t, sink.logs[0].Frames)
	if top := mapped.TopInApp(); top == nil || !top.RuntimeMapped {
		t.Fatalf("flagged exception frames = %+v", mapped)
	}
	plain := decodeFrames(t, sink.logs[1].Frames)
	if top := plain.TopInApp(); top == nil || top.RuntimeMapped {
		t.Fatalf("unflagged exception frames = %+v", plain)
	}
}

func TestExceptionStoresTheDebugIDsOfItsFrameFiles(t *testing.T) {
	sink := &fakeSink{}
	h := newEdge(t, fakeVerifier{}, sink)
	node := "Error: boom\n    at u (/app/dist/orders.min.js:1:509)\n    at run (file:///app/dist/other.js:3:9)"
	ids := `{\"/app/dist/orders.min.js\":\"85314830-023f-4cf1-a267-535f4e37bb17\",\"/app/dist/missing.js\":\"11111111-1111-4111-8111-111111111111\"}`
	withIDs := strings.TrimSuffix(exceptionRecord("Error: boom", node), "}") + `,"attributes":{"exception.debug_ids":"` + ids + `"}}`
	if rec := post(t, h, "/v1/logs", `{"logs":[`+withIDs+`]}`, nil); rec.Code != 200 || len(sink.logs) != 1 {
		t.Fatalf("code %d %s", rec.Code, rec.Body)
	}
	frames := decodeFrames(t, sink.logs[0].Frames).Exceptions[0].Frames
	if frames[0].DebugID != "85314830-023f-4cf1-a267-535f4e37bb17" {
		t.Errorf("frame 0 debug id = %q", frames[0].DebugID)
	}
	if frames[1].DebugID != "" {
		t.Errorf("a file with no Debug ID must carry none, got %q", frames[1].DebugID)
	}
}
