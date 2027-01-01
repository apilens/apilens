package engine

import (
	"context"
	"math"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/analytics/query/datasets/requests"
	"github.com/apilens/apilens/internal/analytics/query/exec"
	"github.com/apilens/apilens/internal/analytics/query/schema"
	"github.com/apilens/apilens/internal/analytics/query/spec"
)

var now = time.Date(2026, 12, 26, 12, 7, 0, 0, time.UTC)

func newEngine() *Engine {
	reg := schema.NewRegistry()
	reg.MustRegister(requests.Dataset(nil, nil))
	return New(reg, nil).WithClock(func() time.Time { return now })
}

func TestTimeseriesFillsEveryBucket(t *testing.T) {
	pl, err := newEngine().Prepare(Request{Project: uuid.New(), Query: spec.Query{Dataset: "requests", RequestType: spec.Timeseries, Time: spec.Time{Range: "1h"}}})
	if err != nil {
		t.Fatal(err)
	}
	p := pl.Plan
	one := []any{p.From.Add(p.Step * 3), uint64(7)}
	f := build(p, pl.Statement, &exec.Result{QueryID: "q", Rows: [][]any{one}})
	if want := int(p.To.Sub(p.From) / p.Step); f.Meta.Rows != want || len(f.Values[0]) != want {
		t.Fatalf("%d rows, want %d buckets", f.Meta.Rows, want)
	}
	if f.Values[1][3] != uint64(7) || f.Values[1][0] != float64(0) {
		t.Fatalf("values = %v", f.Values[1][:5])
	}
	if f.Fields[0].Role != "time" || f.Fields[1].Name != "requests" || f.Fields[1].Label != "Requests" {
		t.Fatalf("fields = %+v", f.Fields)
	}
}

func TestRawPagesWithACursorAndHidesKeysetColumns(t *testing.T) {
	project := uuid.New()
	pl, err := newEngine().Prepare(Request{Project: project, Query: spec.Query{Dataset: "requests", RequestType: spec.Raw, Select: []string{"path", "latency"}, Limit: 2}})
	if err != nil {
		t.Fatal(err)
	}
	row := func(ms int64, trace string) []any {
		return []any{"/a", 1.5, time.UnixMilli(ms).UTC(), trace}
	}
	f := build(pl.Plan, pl.Statement, &exec.Result{Rows: [][]any{row(3000, "c"), row(2000, "b"), row(1000, "a")}})
	if !f.Meta.Truncated || f.Meta.Rows != 2 || len(f.Fields) != 2 || f.Meta.NextCursor == "" {
		t.Fatalf("meta %+v fields %+v", f.Meta, f.Fields)
	}
	next, err := newEngine().Prepare(Request{Project: project, Query: spec.Query{Dataset: "requests", RequestType: spec.Raw, Cursor: f.Meta.NextCursor}})
	if err != nil || next.Plan.Cursor.Ms != 2000 || next.Plan.Cursor.Trace != "b" {
		t.Fatalf("next page cursor = %+v, %v", next, err)
	}
}

func TestCleanMakesValuesJSONSafe(t *testing.T) {
	if clean(math.NaN(), schema.TypeNumber) != nil || clean(math.Inf(1), schema.TypeNumber) != nil {
		t.Fatal("NaN and infinities must be null")
	}
	if clean(uint8(1), schema.TypeBool) != true || clean(float32(1.25), schema.TypeNumber) != 1.25 {
		t.Fatal("booleans and float32")
	}
	var nilPtr *float64
	if clean(nilPtr, schema.TypeNumber) != nil {
		t.Fatal("a nil pointer must be null")
	}
}

func TestValidateDescribesTheRead(t *testing.T) {
	v, err := newEngine().Validate(context.Background(), Request{Project: uuid.New(), Query: spec.Query{
		Dataset: "requests", RequestType: spec.Scalar, Filters: []string{"status:eq:5xx"}, Where: `checkout`, GroupBy: []string{"path"},
	}}, false)
	if err != nil {
		t.Fatal(err)
	}
	if v.Source != "api_requests" || v.Filter != `status = "5xx" AND path CONTAINS "checkout"` || len(v.Columns) != 2 {
		t.Fatalf("validation = %+v", v)
	}
	if _, err := newEngine().Validate(context.Background(), Request{Project: uuid.New(), Query: spec.Query{Dataset: "requests", Filters: []string{"nope:eq:1"}}}, false); !IsInput(err) {
		t.Fatalf("a bad field must be an input error, got %v", err)
	}
}
