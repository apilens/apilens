package query

import (
	"context"
	"fmt"
	"math"
	"net/http"
	"sort"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"golang.org/x/sync/errgroup"
)

// The Real users overview (ADR 0019): how the browser app is doing for the
// people using it, read from rum_events over a window. Counts are summed
// sampling weights, so they estimate what happened when sessions are
// sampled. Vitals are the 75th percentile of the last value reported per
// (view_id, event_id): a vital is sent again when it changes.
//
// No rollup exists yet: every read is on the raw events, bounded by the
// table's key (project_id, app_id, type, timestamp) and its day partitions.

const (
	// rumOverviewPages bounds the pages ranked in "Pages to fix first".
	rumOverviewPages = 10
	// rumOverviewPageScan bounds the pages read before ranking, the most
	// viewed first.
	rumOverviewPageScan = 500
)

// rumVitalCurve is one Core Web Vital as ADR 0019 judges it: at or under
// good it is good, over poor it is poor; weight is its share of the score.
type rumVitalCurve struct {
	name           string
	good, poor     float64
	weight         float64
	fractionDigits int
}

// rumVitalCurves are the vitals in score order, with the web-vitals
// thresholds and the ADR's weights (LCP 30, INP 30, CLS 15, FCP 15, TTFB 10).
var rumVitalCurves = []rumVitalCurve{
	{name: "LCP", good: 2500, poor: 4000, weight: 30, fractionDigits: 2},
	{name: "INP", good: 200, poor: 500, weight: 30, fractionDigits: 2},
	{name: "CLS", good: 0.1, poor: 0.25, weight: 15, fractionDigits: 3},
	{name: "FCP", good: 1800, poor: 3000, weight: 15, fractionDigits: 2},
	{name: "TTFB", good: 800, poor: 1800, weight: 10, fractionDigits: 2},
}

// rumVitalScore is a p75 on a 0 to 1 curve, the log-normal one lab scores
// use: the good threshold scores 0.9 and the poor one 0.5; lower is better.
func rumVitalScore(c rumVitalCurve, v float64) float64 {
	if v <= 0 {
		return 1
	}
	// z of the 10th percentile: good lies that far below poor (the median).
	const z10 = 1.2815515655446004
	sigma := (math.Log(c.poor) - math.Log(c.good)) / z10
	x := (math.Log(v) - math.Log(c.poor)) / sigma
	return 1 - 0.5*(1+math.Erf(x/math.Sqrt2))
}

// rumScore is the 0 to 100 score of a set of p75s: the vitals' scores
// weighted, over the vitals present. worst names the vital that scores
// lowest, and worstScore is its score. ok is false when no vital is present.
func rumScore(v rumVitals) (score int, worst string, worstScore float64, ok bool) {
	var sum, weights float64
	worstScore = 2
	for _, c := range rumVitalCurves {
		p := v.get(c.name)
		if p == nil {
			continue
		}
		s := rumVitalScore(c, *p)
		sum += s * c.weight
		weights += c.weight
		if s < worstScore {
			worst, worstScore = c.name, s
		}
	}
	if weights == 0 {
		return 0, "", 0, false
	}
	return int(math.Round(100 * sum / weights)), worst, worstScore, true
}

// rumVitals are the p75s of the Core Web Vitals; one is absent when no view
// reported it.
type rumVitals struct {
	LCPMs  *float64 `json:"lcp_ms,omitempty" doc:"p75 Largest Contentful Paint, in milliseconds. Good up to 2500, poor over 4000."`
	INPMs  *float64 `json:"inp_ms,omitempty" doc:"p75 Interaction to Next Paint, in milliseconds. Good up to 200, poor over 500. Only views with an interaction report it."`
	CLS    *float64 `json:"cls,omitempty" doc:"p75 Cumulative Layout Shift, a unitless score. Good up to 0.1, poor over 0.25. Chromium browsers only."`
	FCPMs  *float64 `json:"fcp_ms,omitempty" doc:"p75 First Contentful Paint, in milliseconds. Good up to 1800, poor over 3000."`
	TTFBMs *float64 `json:"ttfb_ms,omitempty" doc:"p75 Time to First Byte, in milliseconds. Good up to 800, poor over 1800."`
}

func (v *rumVitals) field(name string) **float64 {
	switch name {
	case "LCP":
		return &v.LCPMs
	case "INP":
		return &v.INPMs
	case "CLS":
		return &v.CLS
	case "FCP":
		return &v.FCPMs
	case "TTFB":
		return &v.TTFBMs
	}
	return nil
}

func (v rumVitals) get(name string) *float64 {
	if f := v.field(name); f != nil {
		return *f
	}
	return nil
}

// set stores a p75 read for the vital name, rounded for its unit; an
// unknown name is ignored.
func (v *rumVitals) set(name string, value float64) {
	f := v.field(name)
	if f == nil {
		return
	}
	for _, c := range rumVitalCurves {
		if c.name == name {
			scale := math.Pow10(c.fractionDigits)
			r := math.Round(value*scale) / scale
			*f = &r
		}
	}
}

type rumOverviewSummary struct {
	Sessions  uint64    `json:"sessions" doc:"Browser sessions with an event in the window, estimated: each counts as its sampling weight."`
	PageViews uint64    `json:"page_views" doc:"Page views in the window (document loads and route changes), estimated by sampling weight."`
	Errors    uint64    `json:"errors" doc:"Uncaught JavaScript errors and unhandled rejections in the window, estimated by sampling weight."`
	Vitals    rumVitals `json:"vitals" doc:"p75 of each Core Web Vital over the views of the window."`
	Score     *int      `json:"score,omitempty" doc:"0 to 100 from the p75s, weighted LCP 30, INP 30, CLS 15, FCP 15, TTFB 10 over the vitals present; each vital scores 90 at its good threshold and 50 at its poor one. Absent when no vital was reported."`
}

type rumOverviewPoint struct {
	TS       time.Time `json:"ts" doc:"Start of the bucket."`
	Sessions uint64    `json:"sessions" doc:"Sessions whose first event in the window falls in the bucket, estimated by sampling weight."`
}

type rumOverviewPage struct {
	Page   string    `json:"page" doc:"The view's route template (/orders/{id}), or its path when the SDK was given no name."`
	Views  uint64    `json:"views" doc:"Page views of it in the window, estimated by sampling weight."`
	Errors uint64    `json:"errors" doc:"Errors on it in the window, estimated by sampling weight."`
	Vitals rumVitals `json:"vitals" doc:"p75 of each Core Web Vital over its views."`
	Score  *int      `json:"score,omitempty" doc:"Its 0 to 100 score, as the summary's. Absent when none of its views reported a vital."`
	Worst  string    `json:"worst,omitempty" enum:"LCP,INP,CLS,FCP,TTFB" doc:"Its vital that scores lowest: the one to fix first."`
}

type rumOverviewInput struct {
	RangeInput
	WindowInput
	App string `query:"app" format:"uuid" doc:"Only events of this app; empty means every app of the project. An app of another project matches nothing."`
}

type rumOverviewOutput struct {
	Body struct {
		Range         string             `json:"range" doc:"Time range of the response: 1h, 6h, 24h or 7d (the smallest that covers a custom window)."`
		From          time.Time          `json:"from" doc:"Start of the window (inclusive)."`
		To            time.Time          `json:"to" doc:"End of the window (exclusive)."`
		BucketSeconds int64              `json:"bucket_seconds" doc:"Width of one point, in seconds."`
		Summary       rumOverviewSummary `json:"summary" doc:"The window's sessions, page views, errors, p75 vitals and score."`
		Points        []rumOverviewPoint `json:"points" nullable:"false" doc:"Sessions per bucket over the window, every bucket listed; they add up to summary.sessions give or take rounding."`
		Pages         []rumOverviewPage  `json:"pages" nullable:"false" doc:"Pages to fix first, at most 10: ranked by how far their worst p75 vital is from good, times their views; then by errors and views."`
	}
}

func registerRumOverview(api huma.API, s *Service) {
	huma.Register(api, huma.Operation{
		OperationID: "get-rum-overview",
		Method:      http.MethodGet,
		Path:        "/api/v1/rum/overview",
		Summary:     "Real users overview of the browser app",
		Description: "How the browser app did for its users in a window (ADR 0019): sessions, page views and JavaScript errors, " +
			"the 75th percentile of each Core Web Vital with a 0 to 100 score, sessions over time, and the pages to fix first. " +
			"Counts are estimates when the browser SDK samples sessions: each event counts as 1 / its session's sample rate. " +
			"Read from the browser events as stored; nothing about a user's identity or address is kept." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.rumOverview)
}

func (s *Service) rumOverview(ctx context.Context, in *rumOverviewInput) (*rumOverviewOutput, error) {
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

	out := &rumOverviewOutput{}
	b := &out.Body
	b.Range, b.From, b.To, b.BucketSeconds = w.name, w.from, w.to, int64(w.bucket/time.Second)
	b.Points, b.Pages = []rumOverviewPoint{}, []rumOverviewPage{}
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()

	var (
		sessions    map[int64]float64
		views, errs float64
		counts      map[string][2]float64
		vitals      map[string]*rumVitals
		total       rumVitals
	)
	g, gctx := errgroup.WithContext(qctx)
	g.Go(func() (err error) { sessions, err = s.rumSessionBuckets(gctx, where, args, w); return })
	// The totals are read on their own: the pages are capped.
	g.Go(func() error {
		err := s.ch.QueryRow(gctx, `SELECT sumIf(sampling_weight, type = 'view'), sumIf(sampling_weight, type = 'error') `+
			`FROM rum_events WHERE `+where+` AND type IN ('view', 'error')`, args...).Scan(&views, &errs)
		if err != nil {
			return internalError("rum overview counts", err)
		}
		return nil
	})
	g.Go(func() (err error) { counts, err = s.rumPageCounts(gctx, where, args); return })
	g.Go(func() (err error) { vitals, total, err = s.rumPageVitals(gctx, where, args); return })
	if err := g.Wait(); err != nil {
		return nil, err
	}

	var sessionTotal float64
	for t := w.from; t.Before(w.to); t = t.Add(w.bucket) {
		n := sessions[t.Unix()]
		sessionTotal += n
		b.Points = append(b.Points, rumOverviewPoint{TS: t, Sessions: estimate(n)})
	}
	b.Summary = rumOverviewSummary{Sessions: estimate(sessionTotal), PageViews: estimate(views), Errors: estimate(errs), Vitals: total}
	if score, _, _, ok := rumScore(total); ok {
		b.Summary.Score = &score
	}
	b.Pages = rankRumPages(counts, vitals)
	return out, nil
}

// estimate is a summed sampling weight as a count.
func estimate(w float64) uint64 {
	if w <= 0 || math.IsNaN(w) {
		return 0
	}
	return uint64(math.Round(w))
}

// rumSessionBuckets sums the sessions' weights by the bucket of their first
// event in the window, keyed by the bucket's Unix start.
func (s *Service) rumSessionBuckets(ctx context.Context, where string, args []any, w window) (map[int64]float64, error) {
	// The bucket width comes from the fixed ranges map, never from input.
	rows, err := s.ch.Query(ctx, fmt.Sprintf(`
		SELECT toDateTime(toStartOfInterval(started, INTERVAL %d SECOND), 'UTC') AS t, sum(weight)
		FROM (SELECT min(timestamp) AS started, any(sampling_weight) AS weight FROM rum_events WHERE %s GROUP BY session_id)
		GROUP BY t ORDER BY t`, int64(w.bucket/time.Second), where), args...)
	if err != nil {
		return nil, internalError("rum overview sessions", err)
	}
	defer func() { _ = rows.Close() }()
	got := map[int64]float64{}
	for rows.Next() {
		var (
			t time.Time
			n float64
		)
		if err := rows.Scan(&t, &n); err != nil {
			return nil, internalError("rum overview sessions scan", err)
		}
		got[t.UTC().Unix()] = n
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("rum overview sessions rows", err)
	}
	return got, nil
}

// rumPage names a view: its route template, else its path.
const rumPage = `if(view_name = '', view_path, view_name)`

// rumPageCounts reads the views and errors of the most viewed pages.
func (s *Service) rumPageCounts(ctx context.Context, where string, args []any) (map[string][2]float64, error) {
	rows, err := s.ch.Query(ctx, `SELECT `+rumPage+` AS page, sumIf(sampling_weight, type = 'view') AS views, `+
		`sumIf(sampling_weight, type = 'error') FROM rum_events WHERE `+where+` AND type IN ('view', 'error') `+
		`GROUP BY page ORDER BY views DESC, page LIMIT ?`, append(append([]any{}, args...), rumOverviewPageScan)...)
	if err != nil {
		return nil, internalError("rum overview pages", err)
	}
	defer func() { _ = rows.Close() }()
	got := map[string][2]float64{}
	for rows.Next() {
		var (
			page          string
			views, errors float64
		)
		if err := rows.Scan(&page, &views, &errors); err != nil {
			return nil, internalError("rum overview pages scan", err)
		}
		got[page] = [2]float64{views, errors}
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("rum overview pages rows", err)
	}
	return got, nil
}

// rumLastVitals is each vital's last reported value, one row per (view_id,
// event_id), with its page and its session's weight. quantileExactWeighted
// takes whole weights: a weight is rounded, and never under 1.
const rumLastVitals = `SELECT ` + rumPage + ` AS page, vital_name AS name, argMax(vital_value, received_at) AS value, ` +
	`toUInt64(greatest(1, round(any(sampling_weight)))) AS weight FROM rum_events WHERE %s AND type = 'vital' ` +
	`AND vital_name IN ('LCP', 'INP', 'CLS', 'FCP', 'TTFB') GROUP BY view_id, event_id, page, name`

// rumPageVitals reads the p75 of each vital per page and over the window.
func (s *Service) rumPageVitals(ctx context.Context, where string, args []any) (map[string]*rumVitals, rumVitals, error) {
	var total rumVitals
	last := fmt.Sprintf(rumLastVitals, where)
	rows, err := s.ch.Query(ctx, `SELECT name, quantileExactWeighted(0.75)(value, weight) FROM (`+last+`) GROUP BY name`, args...)
	if err != nil {
		return nil, total, internalError("rum overview vitals", err)
	}
	for rows.Next() {
		var (
			name string
			p75  float64
		)
		if err := rows.Scan(&name, &p75); err != nil {
			_ = rows.Close()
			return nil, total, internalError("rum overview vitals scan", err)
		}
		total.set(name, p75)
	}
	_ = rows.Close()
	if err := rows.Err(); err != nil {
		return nil, total, internalError("rum overview vitals rows", err)
	}

	rows, err = s.ch.Query(ctx, `SELECT page, name, quantileExactWeighted(0.75)(value, weight) FROM (`+last+`) GROUP BY page, name`, args...)
	if err != nil {
		return nil, total, internalError("rum overview page vitals", err)
	}
	defer func() { _ = rows.Close() }()
	got := map[string]*rumVitals{}
	for rows.Next() {
		var (
			page, name string
			p75        float64
		)
		if err := rows.Scan(&page, &name, &p75); err != nil {
			return nil, total, internalError("rum overview page vitals scan", err)
		}
		if got[page] == nil {
			got[page] = &rumVitals{}
		}
		got[page].set(name, p75)
	}
	if err := rows.Err(); err != nil {
		return nil, total, internalError("rum overview page vitals rows", err)
	}
	return got, total, nil
}

// rankRumPages orders the viewed pages by impact: their views times how far
// their worst vital is from a perfect score; then by errors, views and name.
// A page without vitals has no impact. The first rumOverviewPages are kept.
func rankRumPages(counts map[string][2]float64, vitals map[string]*rumVitals) []rumOverviewPage {
	type ranked struct {
		page   rumOverviewPage
		impact float64
		views  float64
		errors float64
	}
	all := make([]ranked, 0, len(counts))
	for name, c := range counts {
		r := ranked{page: rumOverviewPage{Page: name, Views: estimate(c[0]), Errors: estimate(c[1])}, views: c[0], errors: c[1]}
		if v := vitals[name]; v != nil {
			r.page.Vitals = *v
			if score, worst, worstScore, ok := rumScore(*v); ok {
				r.page.Score, r.page.Worst = &score, worst
				r.impact = c[0] * (1 - worstScore)
			}
		}
		all = append(all, r)
	}
	sort.Slice(all, func(i, j int) bool {
		a, b := all[i], all[j]
		switch {
		case a.impact != b.impact:
			return a.impact > b.impact
		case a.errors != b.errors:
			return a.errors > b.errors
		case a.views != b.views:
			return a.views > b.views
		}
		return a.page.Page < b.page.Page
	})
	out := make([]rumOverviewPage, 0, min(len(all), rumOverviewPages))
	for i := 0; i < len(all) && i < rumOverviewPages; i++ {
		out = append(out, all[i].page)
	}
	return out
}
