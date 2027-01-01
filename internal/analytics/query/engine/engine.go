// Package engine is the query engine's pipeline, in one place: decode a
// spec, resolve it against the registry, plan its source, render guarded
// SQL, run it through the executor and build a frame. Every surface (the
// query API, MCP tools, and the dashboard reads as they move over) calls
// Run or Validate, so tenant scope, limits and field meaning apply the same
// way everywhere.
package engine

import (
	"context"
	"errors"
	"math"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/analytics/query/chsql"
	"github.com/apilens/apilens/internal/analytics/query/exec"
	"github.com/apilens/apilens/internal/analytics/query/filter"
	"github.com/apilens/apilens/internal/analytics/query/frame"
	"github.com/apilens/apilens/internal/analytics/query/plan"
	"github.com/apilens/apilens/internal/analytics/query/resolve"
	"github.com/apilens/apilens/internal/analytics/query/schema"
	"github.com/apilens/apilens/internal/analytics/query/spec"
)

// Engine runs queries.
type Engine struct {
	reg  *schema.Registry
	exec *exec.Executor
	now  func() time.Time
}

// New returns an Engine over reg, running reads with ex (nil: Validate
// works, Run fails).
func New(reg *schema.Registry, ex *exec.Executor) *Engine {
	return &Engine{reg: reg, exec: ex, now: time.Now}
}

// WithClock sets the clock (tests).
func (e *Engine) WithClock(now func() time.Time) *Engine { e.now = now; return e }

// Registry is the engine's registry.
func (e *Engine) Registry() *schema.Registry { return e.reg }

// Request is one query and who it is for. Project comes from the caller's
// credentials, never from the query: nothing a client (or a model) writes
// can change it.
type Request struct {
	Project   uuid.UUID
	Principal string
	Surface   string
	Workload  exec.Workload
	Query     spec.Query
}

// IsInput reports whether err is the caller's mistake (a 4xx), with a
// message to show as is.
func IsInput(err error) bool {
	var se *spec.Error
	return errors.As(err, &se)
}

// Planned is a query resolved, planned and rendered, not yet run.
type Planned struct {
	Plan      *plan.Plan
	Statement chsql.Statement
}

// Prepare resolves, plans and renders req.
func (e *Engine) Prepare(req Request) (*Planned, error) {
	now := e.now()
	q, err := resolve.Resolve(e.reg, req.Project, req.Query, now)
	if err != nil {
		return nil, err
	}
	p, err := plan.Build(q, now)
	if err != nil {
		return nil, err
	}
	st, err := chsql.Render(p)
	if err != nil {
		return nil, err
	}
	return &Planned{Plan: p, Statement: st}, nil
}

// Validation is what a query would do, without running it.
type Validation struct {
	Dataset     string    `json:"dataset" doc:"The dataset the query reads."`
	RequestType string    `json:"request_type" doc:"The result shape."`
	Source      string    `json:"source" doc:"The table it would read."`
	Reason      string    `json:"reason" doc:"Why that table."`
	From        time.Time `json:"from" doc:"Start of the window (inclusive)."`
	To          time.Time `json:"to" doc:"End of the window (exclusive)."`
	StepSeconds int64     `json:"step_seconds,omitempty" doc:"Timeseries bucket width, in seconds."`
	Filter      string    `json:"filter" doc:"The filter as one where expression: filters and where combined, bare terms resolved."`
	Columns     []string  `json:"columns" doc:"The result columns."`
	Warnings    []string  `json:"warnings,omitempty" doc:"Things the reader should know."`
	RowsToRead  *uint64   `json:"rows_to_read,omitempty" doc:"ClickHouse's estimate of the rows the query would read (EXPLAIN ESTIMATE); absent when it could not be estimated."`
}

// Validate checks req and says what it would read. With estimate, it asks
// ClickHouse how many rows the read would scan.
func (e *Engine) Validate(ctx context.Context, req Request, estimate bool) (*Validation, error) {
	pl, err := e.Prepare(req)
	if err != nil {
		return nil, err
	}
	p := pl.Plan
	v := &Validation{
		Dataset: p.Dataset.Name, RequestType: p.RequestType, Source: p.Source.Table, Reason: p.Reason,
		From: p.From, To: p.To, StepSeconds: int64(p.Step.Seconds()), Filter: filter.Print(p.Filter), Warnings: p.Warnings,
	}
	for _, c := range pl.Statement.Columns {
		if c.Role != "cursor" {
			v.Columns = append(v.Columns, c.Name)
		}
	}
	if estimate && e.exec != nil {
		res, err := e.exec.Query(ctx, tags(req, p), "EXPLAIN ESTIMATE "+pl.Statement.SQL, pl.Statement.Args...)
		if err == nil {
			var total uint64
			for i, c := range res.Columns {
				if c != "rows" {
					continue
				}
				for _, row := range res.Rows {
					if n, ok := row[i].(uint64); ok {
						total += n
					}
				}
			}
			v.RowsToRead = &total
		}
	}
	return v, nil
}

func tags(req Request, p *plan.Plan) exec.Tags {
	w := req.Workload
	if w == "" {
		w = exec.Interactive
	}
	return exec.Tags{Project: req.Project, Principal: req.Principal, Surface: req.Surface, Workload: w, Fingerprint: spec.Fingerprint(p.Spec)}
}

// Run runs req and returns its frame.
func (e *Engine) Run(ctx context.Context, req Request) (*frame.Frame, error) {
	pl, err := e.Prepare(req)
	if err != nil {
		return nil, err
	}
	if e.exec == nil {
		return nil, errors.New("engine: no executor")
	}
	p, st := pl.Plan, pl.Statement
	res, err := e.exec.Query(ctx, tags(req, p), st.SQL, st.Args...)
	if err != nil {
		return nil, err
	}
	return build(p, st, res), nil
}

func build(p *plan.Plan, st chsql.Statement, res *exec.Result) *frame.Frame {
	f := &frame.Frame{Meta: frame.Meta{
		Dataset: p.Dataset.Name, RequestType: p.RequestType, Source: p.Source.Table, Reason: p.Reason,
		From: p.From, To: p.To, StepSeconds: int64(p.Step.Seconds()), Clamped: p.Clamped, QueryID: res.QueryID,
		Warnings: p.Warnings,
	}}
	rows := res.Rows
	cursorAt := -1
	for i, c := range st.Columns {
		if c.Role == "cursor" {
			if cursorAt < 0 {
				cursorAt = i
			}
			continue
		}
		f.Fields = append(f.Fields, frame.Field{Name: c.Name, Type: string(c.Type), Unit: c.Unit, Label: label(p, c), Role: c.Role})
	}
	switch p.RequestType {
	case spec.Raw, spec.Facet, spec.Scalar:
		if p.RequestType != spec.Scalar || len(p.GroupBy) > 0 {
			if len(rows) > p.Limit {
				rows = rows[:p.Limit]
				f.Meta.Truncated = true
			}
		}
	case spec.Timeseries:
		if len(p.GroupBy) == 0 {
			rows = fill(p, rows, len(st.Columns))
		}
	}
	if p.RequestType == spec.Raw && f.Meta.Truncated && cursorAt >= 0 && len(rows) > 0 {
		last := rows[len(rows)-1]
		if ts, ok := last[cursorAt].(time.Time); ok {
			trace, _ := last[cursorAt+1].(string)
			f.Meta.NextCursor = resolve.EncodeCursor(resolve.Cursor{Ms: ts.UnixMilli(), Trace: trace}, p.Project)
		}
	}
	n := len(f.Fields)
	f.Values = make([][]any, n)
	for i := range f.Values {
		f.Values[i] = make([]any, 0, len(rows))
	}
	for _, row := range rows {
		col := 0
		for i, c := range st.Columns {
			if c.Role == "cursor" {
				continue
			}
			f.Values[col] = append(f.Values[col], clean(row[i], c.Type))
			col++
		}
	}
	f.Meta.Rows = len(rows)
	return f
}

// fill lists every bucket of a timeseries without groups, empty ones with
// zeros, so a chart draws the whole window.
func fill(p *plan.Plan, rows [][]any, width int) [][]any {
	if p.Step <= 0 {
		return rows
	}
	at := map[int64][]any{}
	for _, r := range rows {
		if t, ok := r[0].(time.Time); ok {
			at[t.UTC().Unix()] = r
		}
	}
	var out [][]any
	for t := p.From; t.Before(p.To); t = t.Add(p.Step) {
		if r, ok := at[t.Unix()]; ok {
			out = append(out, r)
			continue
		}
		r := make([]any, width)
		r[0] = t
		for i := 1; i < width; i++ {
			r[i] = float64(0)
		}
		out = append(out, r)
	}
	return out
}

func label(p *plan.Plan, c chsql.Column) string {
	switch c.Role {
	case "measure":
		for _, a := range p.Aggs {
			if a.As == c.Name {
				return a.Measure.Label
			}
		}
	case "time":
		return "Time"
	case "count":
		// What the dataset counts: its first measure (Requests, Logs, Spans).
		if len(p.Dataset.Measures) > 0 {
			return p.Dataset.Measures[0].Label
		}
		return "Count"
	}
	if f, ok := p.Dataset.Field(c.Name); ok {
		return f.Label
	}
	return ""
}

// clean turns a scanned value into a JSON-safe one: pointers dereferenced,
// NaN and infinities as null, floats rounded to 6 decimals, UInt8 booleans
// as booleans, UUIDs as strings.
func clean(v any, t schema.Type) any {
	switch x := v.(type) {
	case nil:
		return nil
	case *float64:
		if x == nil {
			return nil
		}
		return clean(*x, t)
	case *string:
		if x == nil {
			return nil
		}
		return *x
	case float32:
		return clean(float64(x), t)
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return nil
		}
		return math.Round(x*1e6) / 1e6
	case uint8:
		if t == schema.TypeBool {
			return x != 0
		}
		return uint64(x)
	case bool:
		return x
	case uuid.UUID:
		return x.String()
	case time.Time:
		return x.UTC()
	case string:
		return strings.Clone(x)
	}
	return v
}
