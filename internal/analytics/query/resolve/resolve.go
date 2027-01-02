// Package resolve binds a query to the registry: the one place user strings
// meet registered fields and measures. What comes out names only registered
// keys with checked values, a bounded window and bounded limits; nothing
// downstream takes a raw identifier.
package resolve

import (
	"encoding/base64"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/analytics/query/filter"
	"github.com/apilens/apilens/internal/analytics/query/schema"
	"github.com/apilens/apilens/internal/analytics/query/spec"
)

// MaxSpan is the longest window any query reads.
const MaxSpan = 31 * 24 * time.Hour

// Ranges are the named ranges a query takes.
var Ranges = map[string]time.Duration{
	"15m": 15 * time.Minute, "1h": time.Hour, "6h": 6 * time.Hour, "24h": 24 * time.Hour, "7d": 7 * 24 * time.Hour, "30d": 30 * 24 * time.Hour,
}

// Default limits of each request type, and the most any takes.
var (
	defaultLimit = map[string]int{spec.Raw: 100, spec.Scalar: 100, spec.Timeseries: 10, spec.Facet: 50}
	maxLimit     = map[string]int{spec.Raw: 1000, spec.Scalar: 1000, spec.Timeseries: 50, spec.Facet: 1000}
)

// Steps are the bucket widths a timeseries takes by name.
var Steps = map[string]time.Duration{
	"1m": time.Minute, "5m": 5 * time.Minute, "15m": 15 * time.Minute, "30m": 30 * time.Minute,
	"1h": time.Hour, "3h": 3 * time.Hour, "6h": 6 * time.Hour, "12h": 12 * time.Hour, "1d": 24 * time.Hour,
}

// Aggregation is a measure to compute and its result name.
type Aggregation struct {
	Measure *schema.Measure
	As      string
}

// OrderKey is one sort key: a measure's result name or a group field.
type OrderKey struct {
	Name    string // result column
	Measure bool   // a measure, else a group field
	Desc    bool
}

// Cursor is the keyset position after the last raw row of a page.
type Cursor struct {
	Ms    int64
	Trace string
}

// Query is a resolved query.
type Query struct {
	Dataset     *schema.Dataset
	Project     uuid.UUID
	RequestType string
	From, To    time.Time // To exclusive
	Clamped     bool      // the window was cut to what the data keeps
	Filter      filter.And
	Fields      map[string]*schema.Field // every field the filter, select and group-by name
	Select      []*schema.Field
	Aggs        []Aggregation
	GroupBy     []*schema.Field
	Order       []OrderKey
	Limit       int
	Offset      int
	Cursor      *Cursor
	Step        time.Duration // 0: the planner picks one
	Search      string
	Warnings    []string
	Spec        spec.Query
}

// Error is spec.Error: a resolution error at a JSON path with a suggestion.
type Error = spec.Error

func errAt(path, msg, suggestion string) error {
	return &Error{Path: path, Message: msg, Suggestion: suggestion}
}

// Resolve binds q to the registry for project at now.
func Resolve(reg *schema.Registry, project uuid.UUID, q spec.Query, now time.Time) (*Query, error) {
	if project == uuid.Nil {
		return nil, errAt("", "no project: every query is scoped to one", "")
	}
	q, err := spec.Upgrade(q)
	if err != nil {
		return nil, err
	}
	name := q.Dataset
	if name == "" {
		name = "requests"
	}
	ds, ok := reg.Get(name)
	if !ok {
		names := []string{}
		for _, d := range reg.List() {
			names = append(names, d.Name)
		}
		return nil, errAt("dataset", fmt.Sprintf("unknown dataset %q; datasets: %s", q.Dataset, strings.Join(names, ", ")), "")
	}
	rt := q.RequestType
	if rt == "" {
		rt = spec.Scalar
		if len(q.Aggregations) == 0 && len(q.GroupBy) == 0 {
			rt = spec.Raw
		}
	}
	if !slices.Contains(spec.RequestTypes, rt) {
		return nil, errAt("request_type", fmt.Sprintf("request_type takes %s, not %q", strings.Join(spec.RequestTypes, ", "), q.RequestType), "")
	}
	if len(q.Having) > 0 {
		return nil, errAt("having", "having is not supported yet; filter on fields instead", "")
	}
	out := &Query{Dataset: ds, Project: project, RequestType: rt, Fields: map[string]*schema.Field{}, Search: strings.TrimSpace(q.Search), Spec: q}

	if err := out.window(q.Time, now); err != nil {
		return nil, err
	}
	if err := out.filters(q); err != nil {
		return nil, err
	}
	if err := out.shape(q); err != nil {
		return nil, err
	}
	return out, nil
}

func (r *Query) window(t spec.Time, now time.Time) error {
	now = now.UTC().Truncate(time.Second)
	switch {
	case t.From != "":
		from, err := time.Parse(time.RFC3339, t.From)
		if err != nil {
			return errAt("time.from", "from must be an RFC 3339 time, e.g. 2026-12-26T10:00:00Z", "")
		}
		to := now
		if t.To != "" {
			if to, err = time.Parse(time.RFC3339, t.To); err != nil {
				return errAt("time.to", "to must be an RFC 3339 time", "")
			}
		}
		r.From, r.To = from.UTC(), to.UTC()
		if r.To.After(now) {
			r.To = now
		}
		if !r.From.Before(r.To) {
			return errAt("time", "from must be before to (and before now)", "")
		}
	case t.To != "":
		return errAt("time.to", "to needs from", "")
	default:
		name := t.Range
		if name == "" {
			name = "24h"
		}
		span, ok := Ranges[strings.ToLower(name)]
		if !ok {
			return errAt("time.range", fmt.Sprintf("range takes 15m, 1h, 6h, 24h, 7d or 30d, not %q", name), "")
		}
		r.From, r.To = now.Add(-span), now
	}
	if r.To.Sub(r.From) > MaxSpan {
		return errAt("time", fmt.Sprintf("a query spans at most %d days", int(MaxSpan.Hours()/24)), "")
	}
	// Nothing older than the longest-kept source exists: cut the window there.
	keep := time.Duration(0)
	for _, s := range r.Dataset.Sources {
		keep = max(keep, s.Retention)
	}
	if oldest := now.Add(-keep); keep > 0 && r.From.Before(oldest) {
		if !r.To.After(oldest) {
			return errAt("time", "the window is older than the data is kept", "")
		}
		r.From, r.Clamped = oldest, true
		r.Warnings = append(r.Warnings, "the window was cut to the "+strconv.Itoa(int(keep.Hours()/24))+" days the data is kept")
	}
	return nil
}

func (r *Query) filters(q spec.Query) error {
	legacy, err := filter.ParseConditions(q.Filters, r.Dataset)
	if err != nil {
		return errAt("filters", err.Error(), suggestFor(err, q.Filters, r.Dataset))
	}
	where, err := filter.ParseWhere(q.Where)
	if err != nil {
		return errAt("where", err.Error(), "")
	}
	bound, err := r.bind(where, "where")
	if err != nil {
		return err
	}
	r.Filter = filter.AndOf(legacy, bound)
	if n := filter.Conditions(r.Filter); n > filter.MaxConditions {
		return errAt("filters", fmt.Sprintf("at most %d conditions, filters and where together", filter.MaxConditions), "")
	}
	// The legacy conditions were bound as they parsed; record their fields.
	for _, k := range filter.Fields(legacy) {
		f, _ := r.Dataset.Field(k)
		r.Fields[k] = f
	}
	if err := r.check(r.Filter); err != nil {
		return err
	}
	return nil
}

// suggestFor finds a did-you-mean for an unknown field in legacy conditions.
func suggestFor(err error, raw []string, ds *schema.Dataset) string {
	if !strings.Contains(err.Error(), "unknown filter field") {
		return ""
	}
	for _, s := range raw {
		field, _, _ := strings.Cut(s, ":")
		if _, ok := ds.Field(field); !ok {
			return ds.Suggest(field)
		}
	}
	return ""
}

// bind resolves the fields of a where expression: canonical keys, operators
// the field takes, bare terms as contains on the implicit field.
func (r *Query) bind(e filter.Expr, path string) (filter.Expr, error) {
	switch x := e.(type) {
	case filter.And:
		out := filter.And{}
		for _, t := range x.Terms {
			b, err := r.bind(t, path)
			if err != nil {
				return nil, err
			}
			out.Terms = append(out.Terms, b)
		}
		return out, nil
	case filter.Or:
		out := filter.Or{}
		for _, t := range x.Terms {
			b, err := r.bind(t, path)
			if err != nil {
				return nil, err
			}
			out.Terms = append(out.Terms, b)
		}
		return out, nil
	case filter.Not:
		b, err := r.bind(x.Term, path)
		if err != nil {
			return nil, err
		}
		return filter.Not{Term: b}, nil
	case filter.Search:
		if r.Dataset.Implicit == "" {
			return nil, errAt(path, fmt.Sprintf("dataset %s takes no bare search terms; name a field: field CONTAINS %q", r.Dataset.Name, x.Text), "")
		}
		return r.bind(filter.Cond{Field: r.Dataset.Implicit, Op: schema.OpContains, Values: []string{x.Text}}, path)
	case filter.Cond:
		f, ok := r.Dataset.Field(x.Field)
		if !ok {
			return nil, errAt(path, fmt.Sprintf("unknown field %q", x.Field), r.Dataset.Suggest(x.Field))
		}
		x.Field = f.Key
		if !f.Allows(x.Op) {
			ops := make([]string, 0, len(f.Ops))
			for _, op := range f.Ops {
				ops = append(ops, string(op))
			}
			return nil, errAt(path, fmt.Sprintf("field %s takes %s, not %s", f.Key, strings.Join(ops, ", "), x.Op), "")
		}
		r.Fields[f.Key] = f
		return x, nil
	}
	return e, nil
}

// check reads every value of e the way the renderer will.
func (r *Query) check(e filter.Expr) error {
	switch x := e.(type) {
	case filter.And:
		for _, t := range x.Terms {
			if err := r.check(t); err != nil {
				return err
			}
		}
	case filter.Or:
		for _, t := range x.Terms {
			if err := r.check(t); err != nil {
				return err
			}
		}
	case filter.Not:
		return r.check(x.Term)
	case filter.Cond:
		if err := filter.Check(x, r.Fields[x.Field]); err != nil {
			return errAt("filters", err.Error(), "")
		}
	}
	return nil
}

func (r *Query) shape(q spec.Query) error {
	limit := q.Limit
	if limit <= 0 {
		limit = defaultLimit[r.RequestType]
	}
	r.Limit = min(limit, maxLimit[r.RequestType])
	r.Offset = min(max(q.Offset, 0), 1000)

	switch r.RequestType {
	case spec.Raw:
		if len(q.Aggregations) > 0 || len(q.GroupBy) > 0 {
			return errAt("request_type", "a raw read lists rows; use scalar or timeseries for aggregations and group_by", "")
		}
		keys := q.Select
		if len(keys) == 0 {
			keys = r.Dataset.Default
		}
		for i, k := range keys {
			f, ok := r.Dataset.Field(k)
			if !ok || f.Select == "" {
				return errAt(fmt.Sprintf("select[%d]", i), fmt.Sprintf("unknown or unselectable field %q", k), r.Dataset.Suggest(k))
			}
			r.Select = append(r.Select, f)
		}
		if q.Cursor != "" {
			c, err := decodeCursor(q.Cursor, r.Project)
			if err != nil {
				return errAt("cursor", "invalid cursor; pass next_cursor of the previous page", "")
			}
			r.Cursor = &c
		}
		return nil
	case spec.Facet:
		if len(q.GroupBy) != 1 {
			return errAt("group_by", "a facet counts exactly one field: group_by: [\"status\"]", "")
		}
		f, ok := r.Dataset.Field(q.GroupBy[0])
		if !ok || (f.Facet == nil && f.Match != schema.MatchExtracted) {
			return errAt("group_by[0]", fmt.Sprintf("%q is not a facet field", q.GroupBy[0]), r.Dataset.Suggest(q.GroupBy[0]))
		}
		r.GroupBy = []*schema.Field{f}
		// A facet counts its own values under every other filter.
		if without, ok := filter.Without(r.Filter, f.Key).(filter.And); ok {
			r.Filter = without
		}
		return nil
	}

	// timeseries and scalar
	aggs := q.Aggregations
	if len(aggs) == 0 {
		// A dataset's first measure is its count (requests, logs, spans).
		if len(r.Dataset.Measures) == 0 {
			return errAt("aggregations", fmt.Sprintf("dataset %s has no measures", r.Dataset.Name), "")
		}
		aggs = []spec.Aggregation{{Measure: r.Dataset.Measures[0].Key}}
	}
	names := map[string]bool{}
	for i, a := range aggs {
		m, ok := r.Dataset.Measure(a.Measure)
		if !ok {
			return errAt(fmt.Sprintf("aggregations[%d].measure", i), fmt.Sprintf("unknown measure %q", a.Measure), r.Dataset.Suggest(a.Measure))
		}
		as := strings.TrimSpace(a.As)
		if as == "" {
			as = m.Key
		}
		if !validName(as) {
			return errAt(fmt.Sprintf("aggregations[%d].as", i), "as takes letters, digits and _", "")
		}
		if names[as] {
			return errAt(fmt.Sprintf("aggregations[%d]", i), fmt.Sprintf("two results named %q", as), "")
		}
		names[as] = true
		r.Aggs = append(r.Aggs, Aggregation{Measure: m, As: as})
	}
	for i, k := range q.GroupBy {
		f, ok := r.Dataset.Field(k)
		if !ok || f.Group == "" {
			return errAt(fmt.Sprintf("group_by[%d]", i), fmt.Sprintf("unknown or ungroupable field %q", k), r.Dataset.Suggest(k))
		}
		if names[f.Key] {
			return errAt(fmt.Sprintf("group_by[%d]", i), fmt.Sprintf("%q is both a group and a result name", f.Key), "")
		}
		r.GroupBy = append(r.GroupBy, f)
		r.Fields[f.Key] = f
	}
	for i, o := range q.Order {
		by := strings.TrimSpace(o.By)
		switch {
		case names[by]:
			r.Order = append(r.Order, OrderKey{Name: by, Measure: true, Desc: o.Desc})
		case slices.ContainsFunc(r.GroupBy, func(f *schema.Field) bool { return f.Key == strings.ToLower(by) }):
			r.Order = append(r.Order, OrderKey{Name: strings.ToLower(by), Desc: o.Desc})
		default:
			if m, ok := r.Dataset.Measure(by); ok && names[m.Key] {
				r.Order = append(r.Order, OrderKey{Name: m.Key, Measure: true, Desc: o.Desc})
				continue
			}
			return errAt(fmt.Sprintf("order[%d].by", i), fmt.Sprintf("order by a result (%s) or a group_by field", strings.Join(slices.Sorted(mapKeys(names)), ", ")), "")
		}
	}
	if len(r.Order) == 0 {
		r.Order = []OrderKey{{Name: r.Aggs[0].As, Measure: true, Desc: true}}
	}
	if r.RequestType == spec.Timeseries && q.Step != "" {
		step, ok := Steps[strings.ToLower(q.Step)]
		if !ok {
			return errAt("step", "step takes 1m, 5m, 15m, 30m, 1h, 3h, 6h, 12h or 1d", "")
		}
		if r.To.Sub(r.From)/step > 1440 {
			return errAt("step", "the step draws more than 1440 buckets; pick a wider one", "")
		}
		r.Step = step
	}
	return nil
}

func mapKeys(m map[string]bool) func(func(string) bool) {
	return func(yield func(string) bool) {
		for k := range m {
			if !yield(k) {
				return
			}
		}
	}
}

func validName(s string) bool {
	if s == "" || len(s) > 64 {
		return false
	}
	for _, r := range s {
		if r != '_' && (r < 'a' || r > 'z') && (r < 'A' || r > 'Z') && (r < '0' || r > '9') {
			return false
		}
	}
	return true
}

// EncodeCursor writes the keyset position after a raw row, bound to project
// so a cursor never reads another project's rows.
func EncodeCursor(c Cursor, project uuid.UUID) string {
	return base64.RawURLEncoding.EncodeToString([]byte("1|" + project.String() + "|" + strconv.FormatInt(c.Ms, 10) + "|" + c.Trace))
}

func decodeCursor(s string, project uuid.UUID) (Cursor, error) {
	raw, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return Cursor{}, err
	}
	parts := strings.SplitN(string(raw), "|", 4)
	if len(parts) != 4 || parts[0] != "1" || parts[1] != project.String() {
		return Cursor{}, fmt.Errorf("malformed cursor")
	}
	ms, err := strconv.ParseInt(parts[2], 10, 64)
	if err != nil {
		return Cursor{}, err
	}
	return Cursor{Ms: ms, Trace: parts[3]}, nil
}
