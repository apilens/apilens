// Package plan picks where a resolved query reads and at what bucket width.
// It generalises the old per-handler sourceOf into one rule, Cube's: a
// rollup can answer a query only when it keeps every field the query filters
// or groups by, its grain divides the step, its retention covers the window,
// and every measure has a rollup form. Otherwise the query reads raw rows.
package plan

import (
	"fmt"
	"strings"
	"time"

	"github.com/apilens/apilens/internal/analytics/query/filter"
	"github.com/apilens/apilens/internal/analytics/query/resolve"
	"github.com/apilens/apilens/internal/analytics/query/schema"
	"github.com/apilens/apilens/internal/analytics/query/spec"
)

// MaxBuckets is the most buckets an automatic step draws.
const MaxBuckets = 100

// autoSteps are the widths an automatic step picks from, finest first.
var autoSteps = []time.Duration{
	time.Second, 2 * time.Second, 5 * time.Second, 10 * time.Second, 15 * time.Second, 30 * time.Second,
	time.Minute, 2 * time.Minute, 5 * time.Minute, 10 * time.Minute, 15 * time.Minute, 30 * time.Minute,
	time.Hour, 2 * time.Hour, 3 * time.Hour, 6 * time.Hour, 12 * time.Hour, 24 * time.Hour,
}

// Plan is a resolved query with its source chosen.
type Plan struct {
	*resolve.Query
	Source schema.Source
	Reason string // why this source, for the frame's meta and validate
}

// Build plans q at now.
func Build(q *resolve.Query, now time.Time) (*Plan, error) {
	p := &Plan{Query: q}
	raw := q.Dataset.Raw()
	why := rollupBlocker(q)
	if why == "" {
		for _, s := range q.Dataset.Rollups() {
			if src, ok := fits(q, s, now); ok {
				p.Source = src
				p.Reason = fmt.Sprintf("read the %s rollup: every filter and group field is kept there", s.Table)
				break
			}
		}
		if p.Source.Table == "" {
			why = "no rollup keeps this window at this step"
		}
	}
	if p.Source.Table == "" {
		if span := q.To.Sub(q.From); raw.MaxSpan > 0 && span > raw.MaxSpan {
			return nil, &resolve.Error{Path: "time", Message: fmt.Sprintf(
				"this query reads raw rows (%s), which span at most %d days; narrow the window or drop what needs raw rows", why, int(raw.MaxSpan.Hours()/24))}
		}
		if oldest := now.Add(-raw.Retention); q.From.Before(oldest) {
			return nil, &resolve.Error{Path: "time", Message: fmt.Sprintf("raw rows are kept %d days and this query needs them (%s)", int(raw.Retention.Hours()/24), why)}
		}
		p.Source = raw
		p.Reason = "read raw rows: " + why
	}
	if q.RequestType == spec.Timeseries {
		p.align()
	}
	return p, nil
}

// rollupBlocker is why q cannot read a rollup, empty when it might.
func rollupBlocker(q *resolve.Query) string {
	switch q.RequestType {
	case spec.Raw:
		return "a raw read lists rows"
	case spec.Facet:
		return "facets count raw rows"
	}
	for _, a := range q.Aggs {
		if a.Measure.Rollup == "" {
			return a.Measure.Key + " is computed from raw rows"
		}
	}
	for _, f := range q.GroupBy {
		if !f.Rollup {
			return "the rollups are not kept by " + f.Key
		}
	}
	return condBlocker(q.Filter, q.Fields)
}

// condBlocker is why a filter needs raw rows: a field the rollups don't keep,
// or a path condition that reads raw URLs.
func condBlocker(e filter.Expr, fields map[string]*schema.Field) string {
	switch x := e.(type) {
	case filter.And:
		for _, t := range x.Terms {
			if w := condBlocker(t, fields); w != "" {
				return w
			}
		}
	case filter.Or:
		for _, t := range x.Terms {
			if w := condBlocker(t, fields); w != "" {
				return w
			}
		}
	case filter.Not:
		return condBlocker(x.Term, fields)
	case filter.Cond:
		f := fields[x.Field]
		if f == nil || !f.Rollup {
			return "the rollups are not kept by " + x.Field
		}
		if f.Match == schema.MatchRoute && (x.Op.Positive() != schema.OpEq || !RouteTemplate(x.Value())) {
			return "a path that is not a route template matches raw URLs"
		}
	}
	return ""
}

// fits reports whether rollup s can answer q at now.
func fits(q *resolve.Query, s schema.Source, now time.Time) (schema.Source, bool) {
	if q.From.Before(now.Add(-s.Retention)) {
		return s, false
	}
	if s.MaxSpan > 0 && q.To.Sub(q.From) > s.MaxSpan {
		return s, false
	}
	if q.Step > 0 && q.Step%s.Grain != 0 {
		return s, false
	}
	return s, true
}

// align picks the timeseries step (the finest that draws the window in at
// most MaxBuckets, never finer than the source keeps) and widens the window
// out to whole buckets.
func (p *Plan) align() {
	step := p.Step
	if step == 0 {
		span := p.To.Sub(p.From)
		step = autoSteps[len(autoSteps)-1]
		for _, s := range autoSteps {
			if span <= s*MaxBuckets {
				step = s
				break
			}
		}
	}
	if step < p.Source.Grain {
		step = p.Source.Grain
	}
	from := p.From.Truncate(step)
	to := p.To.Truncate(step)
	if to.Before(p.To) {
		to = to.Add(step)
	}
	p.From, p.To, p.Step = from, to, step
}

// RouteTemplate reports whether a path names route parameters the way the
// SDK integrations report them: {id} (OpenAPI, FastAPI, Spring), :id
// (Express) or <id> (Flask).
func RouteTemplate(p string) bool {
	return strings.ContainsAny(p, "{<") || strings.Contains(p, "/:")
}
