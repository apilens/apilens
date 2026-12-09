package query

import (
	"context"
	"math"
	"net/http"
	"sort"
	"time"

	"github.com/danielgtaylor/huma/v2"
)

// Web vitals per view (ADR 0019): what the people using the browser app saw,
// one row per route template. A vital counts once per page view: the browser
// sends it again when its value changes, under the same event id, and the
// latest row wins. The number shown for a view is the 75th percentile of its
// page views, the percentile the Core Web Vitals are judged at.

// rumViewsMax bounds the views listed.
const rumViewsMax = 100

// rumVitalThresholds are the Web Vitals thresholds (web.dev/articles/vitals):
// a value up to the first is good, up to the second needs improvement, and
// above it poor. Milliseconds, except CLS, which is a unitless score.
var rumVitalThresholds = map[string][2]float64{
	"LCP":  {2500, 4000},
	"INP":  {200, 500},
	"CLS":  {0.1, 0.25},
	"FCP":  {1800, 3000},
	"TTFB": {800, 1800},
}

// rumVitalRating rates a vital's value against its thresholds; a vital this
// build does not know has no rating.
func rumVitalRating(name string, value float64) string {
	t, ok := rumVitalThresholds[name]
	switch {
	case !ok:
		return ""
	case value <= t[0]:
		return "good"
	case value <= t[1]:
		return "needs_improvement"
	}
	return "poor"
}

// rumVitalStat is one vital of one view.
type rumVitalStat struct {
	P75     float64 `json:"p75" doc:"75th percentile over the view's page views: milliseconds, except CLS, which is a unitless score."`
	Samples uint64  `json:"samples" doc:"Page views that reported the vital: what the percentile is computed from."`
	Rating  string  `json:"rating" enum:"good,needs_improvement,poor" doc:"The percentile against the Web Vitals thresholds: LCP 2.5 s and 4 s, INP 200 ms and 500 ms, CLS 0.1 and 0.25, FCP 1.8 s and 3 s, TTFB 800 ms and 1.8 s."`
}

// rumViewRow is one view (route template) of the browser app.
type rumViewRow struct {
	ViewName string        `json:"view_name" doc:"Route template of the view, e.g. /orders/{id}."`
	Views    uint64        `json:"views" doc:"Page views in the window: document loads and route changes. Estimated from the sampling weights when sessions are sampled."`
	Sessions uint64        `json:"sessions" doc:"Stored sessions that opened the view."`
	Errors   uint64        `json:"errors" doc:"Errors raised on the view. Estimated from the sampling weights when sessions are sampled."`
	LCP      *rumVitalStat `json:"lcp,omitempty" doc:"Largest Contentful Paint; absent when no page view reported it."`
	INP      *rumVitalStat `json:"inp,omitempty" doc:"Interaction to Next Paint; absent when no page view reported it (a view nobody interacted with has none)."`
	CLS      *rumVitalStat `json:"cls,omitempty" doc:"Cumulative Layout Shift; absent when no page view reported it."`
	FCP      *rumVitalStat `json:"fcp,omitempty" doc:"First Contentful Paint; absent when no page view reported it."`
	TTFB     *rumVitalStat `json:"ttfb,omitempty" doc:"Time to First Byte; absent when no page view reported it."`
}

// vital is where the row keeps the vital called name; nil for a name this
// build does not know.
func (r *rumViewRow) vital(name string) **rumVitalStat {
	switch name {
	case "LCP":
		return &r.LCP
	case "INP":
		return &r.INP
	case "CLS":
		return &r.CLS
	case "FCP":
		return &r.FCP
	case "TTFB":
		return &r.TTFB
	}
	return nil
}

type rumVitalsInput struct {
	RangeInput
	WindowInput
	App   string `query:"app" format:"uuid" doc:"Only browser events of this app; empty means every app of the project. An app of another project matches nothing."`
	Limit int    `query:"limit" minimum:"1" maximum:"100" default:"100" doc:"Most views to list."`
}

type rumVitalsOutput struct {
	Body struct {
		Range string       `json:"range" doc:"Time range of the response: 1h, 6h, 24h or 7d (the smallest that covers a custom window)."`
		From  time.Time    `json:"from" doc:"Start of the window (inclusive)."`
		To    time.Time    `json:"to" doc:"End of the window (exclusive)."`
		Views []rumViewRow `json:"views" nullable:"false" doc:"The views that had a page view, a vital or an error in the window, most page views first."`
		More  bool         `json:"more" doc:"Whether more views match than the limit lists; narrow the app or the window to reach them."`
	}
}

func registerRumVitals(api huma.API, s *Service) {
	huma.Register(api, huma.Operation{
		OperationID: "get-rum-vitals",
		Method:      http.MethodGet,
		Path:        "/api/v1/rum/vitals",
		Summary:     "Web vitals of the browser app, per view",
		Description: "What the people using the browser app saw (ADR 0019): one row per view (route template) with its page views, " +
			"sessions and errors, and the 75th percentile of each web vital (LCP, INP, CLS, FCP, TTFB) over its page views, rated " +
			"good, needs improvement or poor against the Web Vitals thresholds. A vital counts once per page view, at its last " +
			"reported value. The events come from the browser SDK, sent with a browser key (scope rum)." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.rumVitals)
}

func (s *Service) rumVitals(ctx context.Context, in *rumVitalsInput) (*rumVitalsOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	w, err := resolveTrafficWindow(in.Range, in.From, in.To, s.now())
	if err != nil {
		return nil, err
	}
	where, args := tenantFilter(p.ProjectID, in.Env)
	if where, args, err = withApp(where, args, in.App); err != nil {
		return nil, err
	}
	where += " AND timestamp >= ? AND timestamp < ?"
	args = append(args, w.from, w.to)
	limit := in.Limit
	if limit < 1 || limit > rumViewsMax {
		limit = rumViewsMax
	}

	out := &rumVitalsOutput{}
	b := &out.Body
	b.Range, b.From, b.To, b.Views = w.name, w.from, w.to, []rumViewRow{}
	qctx, cancel := queryCtx(ctx)
	defer cancel()

	views := map[string]*rumViewRow{}
	row := func(name string) *rumViewRow {
		r, ok := views[name]
		if !ok {
			r = &rumViewRow{ViewName: name}
			views[name] = r
		}
		return r
	}

	counts, err := s.ch.Query(qctx,
		`SELECT view_name, sumIf(sampling_weight, type = 'view') AS views, uniqExact(session_id) AS sessions, `+
			`sumIf(sampling_weight, type = 'error') AS errors FROM rum_events WHERE `+where+` GROUP BY view_name`, args...)
	if err != nil {
		return nil, internalError("rum vitals counts", err)
	}
	defer func() { _ = counts.Close() }()
	for counts.Next() {
		var (
			name         string
			seen, failed float64
			sessions     uint64
		)
		if err := counts.Scan(&name, &seen, &sessions, &failed); err != nil {
			return nil, internalError("rum vitals counts scan", err)
		}
		r := row(name)
		r.Views, r.Sessions, r.Errors = uint64(math.Round(seen)), sessions, uint64(math.Round(failed))
	}
	if err := counts.Err(); err != nil {
		return nil, internalError("rum vitals counts rows", err)
	}

	// The inner query keeps one value per page view and vital: the latest the
	// browser reported.
	vitals, err := s.ch.Query(qctx,
		`SELECT view_name, vital_name, count() AS samples, quantile(0.75)(value) AS p75 FROM (`+
			`SELECT any(view_name) AS view_name, vital_name, argMax(vital_value, received_at) AS value FROM rum_events WHERE `+
			where+` AND type = 'vital' GROUP BY view_id, event_id, vital_name) GROUP BY view_name, vital_name`, args...)
	if err != nil {
		return nil, internalError("rum vitals", err)
	}
	defer func() { _ = vitals.Close() }()
	for vitals.Next() {
		var (
			name, vital string
			samples     uint64
			p75         float64
		)
		if err := vitals.Scan(&name, &vital, &samples, &p75); err != nil {
			return nil, internalError("rum vitals scan", err)
		}
		at := row(name).vital(vital)
		if at == nil {
			continue
		}
		// CLS is a score around 0.1: two decimals would hide its rating.
		value := round2(p75)
		if vital == "CLS" {
			value = round4(p75)
		}
		*at = &rumVitalStat{P75: value, Samples: samples, Rating: rumVitalRating(vital, p75)}
	}
	if err := vitals.Err(); err != nil {
		return nil, internalError("rum vitals rows", err)
	}

	for _, r := range views {
		b.Views = append(b.Views, *r)
	}
	sort.Slice(b.Views, func(i, j int) bool {
		if b.Views[i].Views != b.Views[j].Views {
			return b.Views[i].Views > b.Views[j].Views
		}
		return b.Views[i].ViewName < b.Views[j].ViewName
	})
	if len(b.Views) > limit {
		b.Views, b.More = b.Views[:limit], true
	}
	return out, nil
}
