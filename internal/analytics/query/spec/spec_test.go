package spec_test

import (
	"errors"
	"strings"
	"testing"

	"github.com/apilens/apilens/internal/analytics/query/spec"
)

func TestDecodeIsStrictAndSuggests(t *testing.T) {
	cases := map[string]string{
		`{"dataset":"requests","groupBy":["path"]}`:                        "group_by",
		`{"dataset":"requests","breakdowns":["path"]}`:                     "group_by",
		`{"dataset":"requests","calculations":[{"measure":"requests"}]}`:   "aggregations",
		`{"dataset":"requests","filter":["status:eq:5xx"]}`:                "filters",
		`{"dataset":"requests","time":{"rnage":"24h"}}`:                    "range",
		`{"dataset":"requests","aggregations":[{"operation":"requests"}]}`: "measure",
		`{"data_source":"requests"}`:                                       "dataset",
	}
	for in, want := range cases {
		_, err := spec.Decode([]byte(in))
		var se *spec.Error
		if !errors.As(err, &se) || se.Suggestion != want {
			t.Errorf("%s: err = %v; want a suggestion of %q", in, err, want)
		}
	}
}

func TestDecodeReadsAQuery(t *testing.T) {
	q, err := spec.Decode([]byte(`{"dataset":"requests","request_type":"scalar","filters":["status:eq:5xx"],
		"aggregations":[{"measure":"p95_latency_ms","as":"p95"}],"group_by":["path"],"order":[{"by":"p95","desc":true}],"limit":5}`))
	if err != nil {
		t.Fatal(err)
	}
	if q.V != spec.Version || q.Aggregations[0].As != "p95" || q.Order[0].By != "p95" || q.Limit != 5 {
		t.Fatalf("q = %+v", q)
	}
}

func TestDecodeRejectsWrongTypesAndNewerVersions(t *testing.T) {
	for _, in := range []string{`{"limit":"ten"}`, `[1,2]`, `{"v": 99}`, `not json`} {
		if _, err := spec.Decode([]byte(in)); err == nil {
			t.Errorf("%s: want an error", in)
		}
	}
	_, err := spec.Decode([]byte(`{"v": 99}`))
	if err == nil || !strings.Contains(err.Error(), "newer") {
		t.Fatalf("v 99: %v", err)
	}
}

func TestFingerprintIsStable(t *testing.T) {
	a := spec.Query{Dataset: "requests", Filters: []string{"status:eq:5xx"}}
	b := spec.Query{Dataset: "requests", Filters: []string{"status:eq:5xx"}}
	c := spec.Query{Dataset: "requests", Filters: []string{"status:eq:4xx"}}
	if spec.Fingerprint(a) != spec.Fingerprint(b) || spec.Fingerprint(a) == spec.Fingerprint(c) {
		t.Fatal("fingerprints must be equal for equal queries and differ otherwise")
	}
}
