package ingest

import (
	"math"
	"net/http"
	"strings"
	"testing"

	coltrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
)

func TestSampleRateWeight(t *testing.T) {
	rate := func(v float64) *float64 { return &v }
	for _, c := range []struct {
		name string
		rate *float64
		want float64
	}{
		{"missing", nil, 1},
		{"one", rate(1), 1},
		{"a tenth", rate(0.1), 10},
		{"a quarter", rate(0.25), 4},
		{"zero", rate(0), 1},
		{"negative", rate(-0.5), 1},
		{"above one", rate(1.5), 1},
		{"NaN", rate(math.NaN()), 1},
		{"infinite", rate(math.Inf(1)), 1},
		{"at the cap", rate(0.0001), 10000},
		{"past the cap", rate(0.00001), 10000},
		{"smallest double", rate(math.SmallestNonzeroFloat64), 10000},
	} {
		if got := sampleRateWeight(c.rate); math.Abs(got-c.want) > 1e-9 {
			t.Errorf("%s: weight = %v, want %v", c.name, got, c.want)
		}
	}
}

func TestTraceStateWeight(t *testing.T) {
	for _, c := range []struct {
		state string
		want  float64
	}{
		{"", 1},
		{"vendor=abc", 1},
		{"ot=th:0", 1},                       // threshold 0 keeps everything
		{"ot=th:8", 2},                       // 0x8 left-aligned is 2^55: half is kept
		{"ot=th:c", 4},                       // a quarter
		{"ot=th:80", 2},                      // trailing zeros change nothing
		{"ot=th:80000000000000", 2},          // all 14 digits
		{"ot=th:e", 8},                       // 1/8
		{"ot=th:fd70a4", 100.00001},          // OpenTelemetry's example of 1%, at its precision
		{"ot=rv:9b8233f7e3a151;th:c", 4},     // beside the randomness value
		{"ot=th:c;rv:9b8233f7e3a151", 4},     // in either order
		{"vendor=th:8, ot=th:c ,other=1", 4}, // among other members, with spaces
		{"ot=th:C", 4},                       // upper case is read too
		{"ot=th:fffffffffffff", 10000},       // 1 in 2^52 is capped
		{"ot=th:ffffffffffffff", 10000},      // the largest threshold is capped
		{"ot=th:", 1},                        // malformed: no digits
		{"ot=th:xyz", 1},                     // not hex
		{"ot=th:800000000000000", 1},         // 15 digits
		{"ot=th:-8", 1},                      // a sign is not a digit
		{"ot=rv:9b8233f7e3a151", 1},          // no threshold
		{"vendor=th:8", 1},                   // th of another vendor
		{"ot=th:xyz,ot=th:8", 1},             // the first ot member decides
		{"ot2=th:8", 1},                      // another key
		{"ot=xth:8", 1},                      // another sub-key
	} {
		got := traceStateWeight(c.state)
		if math.Abs(got-c.want) > c.want*1e-6 {
			t.Errorf("%q: weight = %v, want %v", c.state, got, c.want)
		}
	}
	// Left-aligned in 56 bits, padded with trailing zeros.
	if th, ok := otelThreshold("ot=th:fd70a4"); !ok || th != 0xfd70a400000000 {
		t.Errorf("threshold = %x %v", th, ok)
	}
}

// An SDK span carries sample_rate; ingest stores its inverse as the weight.
func TestSpansSamplingWeight(t *testing.T) {
	span := func(id, extra string) string {
		return `{"app_id":"storefront","timestamp":1792670400.5,"trace_id":"4bf92f3577b34da6a3ce929d0e0e4736",
		  "span_id":"` + id + `","name":"SELECT ? FROM orders","kind":"db","duration_ms":3` + extra + `}`
	}
	body := `{"spans":[` + strings.Join([]string{
		span("0000000000000001", `,"sample_rate":0.1`),
		span("0000000000000002", ``), // an older SDK
		span("0000000000000003", `,"sample_rate":1`),
		span("0000000000000004", `,"sample_rate":0`),
		span("0000000000000005", `,"sample_rate":2`),
		span("0000000000000006", `,"sample_rate":null`),
		span("0000000000000007", `,"sample_rate":1e-9`),
	}, ",") + `]}`
	sink := &fakeSink{}
	if rec := post(t, newEdge(t, fakeVerifier{}, sink), "/v1/traces", body, nil); rec.Code != http.StatusOK {
		t.Fatalf("got %d %s", rec.Code, rec.Body)
	}
	want := []float64{10, 1, 1, 1, 1, 1, 10000}
	if len(sink.spans) != len(want) {
		t.Fatalf("spans = %d", len(sink.spans))
	}
	for i, w := range want {
		if got := sink.spans[i].SamplingWeight; math.Abs(got-w) > 1e-9 {
			t.Errorf("span %d: weight = %v, want %v", i+1, got, w)
		}
	}
}

// An OTLP span weighs 1 unless its tracestate carries the threshold.
func TestOTLPSpanSamplingWeight(t *testing.T) {
	sink := &fakeSink{}
	h := newEdge(t, fakeVerifier{}, sink)
	span := func(id byte, state string) *tracepb.Span {
		return &tracepb.Span{TraceId: traceID, SpanId: []byte{0, 0, 0, 0, 0, 0, 0, id}, Name: "GET", Kind: tracepb.Span_SPAN_KIND_CLIENT,
			StartTimeUnixNano: startNs, EndTimeUnixNano: startNs + 1_000_000, TraceState: state}
	}
	req := &coltrace.ExportTraceServiceRequest{ResourceSpans: []*tracepb.ResourceSpans{
		{Resource: resource("storefront"), ScopeSpans: []*tracepb.ScopeSpans{{Spans: []*tracepb.Span{
			span(1, ""), span(2, "ot=th:c"), span(3, "ot=th:nope"),
		}}}},
	}}
	if rec := otlpPost(t, h, "/otlp/v1/traces", req); rec.Code != 200 || len(sink.spans) != 3 {
		t.Fatalf("code = %d, spans = %d", rec.Code, len(sink.spans))
	}
	for i, w := range []float64{1, 4, 1} {
		if got := sink.spans[i].SamplingWeight; got != w {
			t.Errorf("span %d: weight = %v, want %v", i+1, got, w)
		}
	}
}

// The APILens SDKs carry their rate as apilens=r:<rate>; it counts when the
// tracestate has no OpenTelemetry threshold, which wins when both are there.
func TestTraceStateWeightAPILensMember(t *testing.T) {
	for _, c := range []struct {
		state string
		want  float64
	}{
		{"apilens=r:0.25", 4},
		{"apilens=r:1", 1},
		{"apilens=r:0.000001", 10000},              // capped
		{"vendor=x, apilens=r:0.1 ,other=1", 10},   // among other members
		{"apilens=r:0.25,ot=th:8", 2},              // ot=th wins
		{"ot=th:8,apilens=r:0.25", 2},              // in either order
		{"ot=rv:9b8233f7e3a151,apilens=r:0.25", 4}, // an ot member without th
		{"apilens=r:0", 1},
		{"apilens=r:1.5", 1},
		{"apilens=r:-0.5", 1},
		{"apilens=r:nan", 1},
		{"apilens=r:inf", 1},
		{"apilens=r:", 1},
		{"apilens=x:0.25", 1},
		{"apilens2=r:0.25", 1},
	} {
		if got := traceStateWeight(c.state); math.Abs(got-c.want) > c.want*1e-6 {
			t.Errorf("%q: weight = %v, want %v", c.state, got, c.want)
		}
	}
}
