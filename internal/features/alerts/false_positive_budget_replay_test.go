//go:build replay

package alerts

// False-positive budget (ticket 26): 30 days of ordinary traffic for three
// apps are replayed minute by minute through the Detectors' judgement, and
// every Alert that opens is reported. Run it with:
//
//	go test -tags replay -run TestFalsePositiveBudget -v ./internal/features/alerts/
//
// The replay mirrors the windows, Baselines and state machine of
// RunDetectors (detectors*.go, issue_detectors.go) on synthesized per-minute
// counts instead of ClickHouse rollups, so it steps all 43,200 minutes in
// seconds. Each Alert counted is an upper bound on Incidents: Alerts of one
// app that overlap would share an Incident.

import (
	"fmt"
	"math"
	"math/rand/v2"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/features/alerts/detect"
)

const (
	replayDays    = 30
	replayMinutes = replayDays * 24 * 60
	// replayPrehist is how long the known exception occurred before the
	// replay starts: it is already an Issue, so it is not new.
	replayPrehist  = 8 * 24 * 60
	latencyBuckets = 48
	latencyStep    = 1.2
	weekMinutes    = 7 * 24 * 60
)

// replayStart is a Monday at midnight UTC.
var replayStart = time.Date(2026, 1, 5, 0, 0, 0, 0, time.UTC)

type replayEndpoint struct {
	name      string
	peak      float64 // requests per minute at the busiest hour of a weekday
	flat      bool    // traffic does not follow the day (scanners)
	fail5xx   float64 // share of requests answered with 5xx
	badTokens float64 // share of requests answered with 401
	notFound  float64 // share of requests answered with 404
	latencyMS float64 // median latency
	exception bool    // the app's known exception happens here
}

type replayApp struct {
	name      string
	endpoints []replayEndpoint
}

var replayApps = []replayApp{
	{"storefront", []replayEndpoint{
		{name: "GET /products", peak: 60, fail5xx: 0.0005, badTokens: 0.01, latencyMS: 45},
		{name: "GET /products/{id}", peak: 40, fail5xx: 0.0005, badTokens: 0.01, latencyMS: 30},
		{name: "GET /cart", peak: 25, fail5xx: 0.001, badTokens: 0.03, latencyMS: 60},
		{name: "POST /orders", peak: 12, fail5xx: 0.001, badTokens: 0.02, latencyMS: 180, exception: true},
		{name: "POST /refunds", peak: 0.15, fail5xx: 0.002, badTokens: 0.02, latencyMS: 220},
		{name: "GET /{path}", peak: 1.5, flat: true, notFound: 1, latencyMS: 5},
	}},
	{"billing", []replayEndpoint{
		{name: "POST /invoices", peak: 8, fail5xx: 0.001, badTokens: 0.02, latencyMS: 150, exception: true},
		{name: "GET /invoices/{id}", peak: 15, fail5xx: 0.0005, badTokens: 0.015, latencyMS: 40},
		{name: "POST /webhooks/payment", peak: 3, fail5xx: 0.002, badTokens: 0.04, latencyMS: 90},
		{name: "GET /reports", peak: 0.3, fail5xx: 0.003, badTokens: 0.01, latencyMS: 900},
		{name: "GET /{path}", peak: 0.8, flat: true, notFound: 1, latencyMS: 5},
	}},
	{"search", []replayEndpoint{
		{name: "GET /search", peak: 120, fail5xx: 0.0003, badTokens: 0.005, latencyMS: 70},
		{name: "GET /suggest", peak: 90, fail5xx: 0.0003, badTokens: 0.005, latencyMS: 15},
		{name: "POST /index", peak: 4, fail5xx: 0.002, badTokens: 0.03, latencyMS: 300, exception: true},
		{name: "GET /{path}", peak: 2, flat: true, notFound: 1, latencyMS: 5},
	}},
}

// series is one endpoint's synthesized minutes as prefix sums: index m holds
// the total of minutes [0, m).
type series struct {
	endpoint replayEndpoint
	req      []uint32
	fail     []uint32
	client   []uint32
	hist     [][latencyBuckets]uint32 // nil for endpoints too quiet for Latency regression
}

// span is the sum of p over minutes [from, to), clamped to the replay.
func span(p []uint32, from, to int) uint64 {
	from, to = max(from, 0), min(to, replayMinutes)
	if to <= from {
		return 0
	}
	return uint64(p[to] - p[from])
}

func (s *series) windows(m int) detect.Windows {
	w := func(n int) detect.Window {
		return detect.Window{Requests: span(s.req, m-n, m), Failures: span(s.fail, m-n, m)}
	}
	return detect.Windows{M5: w(5), M30: w(30), H1: w(60), H6: w(360)}
}

func (s *series) p95(from, to int) (requests uint64, p95 float64) {
	from, to = max(from, 0), min(to, replayMinutes)
	if s.hist == nil || to <= from {
		return 0, 0
	}
	var total uint32
	for b := range latencyBuckets {
		total += s.hist[to][b] - s.hist[from][b]
	}
	if total == 0 {
		return 0, 0
	}
	want := uint32(math.Ceil(0.95 * float64(total)))
	var cum uint32
	for b := range latencyBuckets {
		cum += s.hist[to][b] - s.hist[from][b]
		if cum >= want {
			return uint64(total), math.Pow(latencyStep, float64(b+1))
		}
	}
	return uint64(total), math.Pow(latencyStep, latencyBuckets)
}

type replayAppData struct {
	app       replayApp
	series    []*series
	exception []uint32 // prefix sums of the known exception, from replayPrehist minutes before the start
}

func (a *replayAppData) exceptionBetween(from, to int) uint64 {
	from, to = max(from, -replayPrehist), min(to, replayMinutes)
	if to <= from {
		return 0
	}
	return uint64(a.exception[to+replayPrehist] - a.exception[from+replayPrehist])
}

func poisson(r *rand.Rand, lambda float64) int {
	if lambda <= 0 {
		return 0
	}
	if lambda >= 30 {
		return max(int(math.Round(lambda+math.Sqrt(lambda)*r.NormFloat64())), 0)
	}
	limit, p, n := math.Exp(-lambda), 1.0, 0
	for {
		p *= r.Float64()
		if p <= limit {
			return n
		}
		n++
	}
}

func latencyBucket(ms float64) int {
	return min(max(int(math.Log(math.Max(ms, 1))/math.Log(latencyStep)), 0), latencyBuckets-1)
}

func shape(m int, hourNoise, dayNoise float64) float64 {
	hours := float64(m%1440) / 60
	daily := 0.55 - 0.45*math.Cos(2*math.Pi*(hours-2)/24)
	weekly := 1.0
	switch (m / 1440) % 7 {
	case 5:
		weekly = 0.6
	case 6:
		weekly = 0.5
	}
	return daily * weekly * hourNoise * dayNoise
}

// replayFault is a real problem injected into the replay, to prove the
// Detectors are not quiet only because the replay is.
type replayFault struct {
	app, endpoint string
	from, to      int     // minutes since replayStart
	traffic       float64 // multiplies the request rate
	failing       float64 // share of requests answered with 500
	rejected      float64 // share of requests answered with 401
	latency       float64 // multiplies latency
}

func (f replayFault) covers(app, endpoint string, m int) bool {
	return f.app == app && f.endpoint == endpoint && m >= f.from && m < f.to
}

func synthesize(r *rand.Rand, app replayApp, faults []replayFault) *replayAppData {
	data := &replayAppData{app: app, exception: make([]uint32, replayMinutes+replayPrehist+1)}
	for m := -replayPrehist; m < replayMinutes; m++ {
		data.exception[m+replayPrehist+1] = data.exception[m+replayPrehist] + uint32(poisson(r, 4.0/1440))
	}
	for _, ep := range app.endpoints {
		s := &series{endpoint: ep,
			req: make([]uint32, replayMinutes+1), fail: make([]uint32, replayMinutes+1), client: make([]uint32, replayMinutes+1)}
		if ep.peak >= 8 {
			s.hist = make([][latencyBuckets]uint32, replayMinutes+1)
		}
		hourNoise := make([]float64, replayMinutes/60+1)
		tokenNoise := make([]float64, replayMinutes/60+1)
		for i := range hourNoise {
			hourNoise[i] = math.Exp(0.08 * r.NormFloat64())
			tokenNoise[i] = math.Exp(0.3 * r.NormFloat64())
		}
		dayNoise := make([]float64, replayDays+1)
		for i := range dayNoise {
			dayNoise[i] = math.Exp(0.1 * r.NormFloat64())
		}
		for m := range replayMinutes {
			lambda := ep.peak
			if !ep.flat {
				lambda *= shape(m, hourNoise[m/60], dayNoise[m/1440])
			}
			failShare, rejectShare, latencyScale := ep.fail5xx, ep.badTokens*tokenNoise[m/60], 1.0
			for _, f := range faults {
				if f.covers(app.name, ep.name, m) {
					lambda *= f.traffic
					failShare, rejectShare, latencyScale = failShare+f.failing, rejectShare+f.rejected, f.latency
				}
			}
			n := poisson(r, lambda)
			var exc int
			if ep.exception {
				exc = int(data.exception[m+replayPrehist+1] - data.exception[m+replayPrehist])
				n = max(n, exc)
			}
			var fail, client uint32
			var hist [latencyBuckets]uint32
			for i := range n {
				if i < exc {
					fail++
				} else if x := r.Float64(); x < ep.notFound {
					client++
				} else if x < ep.notFound+rejectShare {
					client++
				} else if x < ep.notFound+rejectShare+failShare {
					fail++
				}
				if s.hist != nil {
					hist[latencyBucket(ep.latencyMS*latencyScale*math.Exp(0.35*r.NormFloat64()))]++
				}
			}
			s.req[m+1], s.fail[m+1], s.client[m+1] = s.req[m]+uint32(n), s.fail[m]+fail, s.client[m]+client
			if s.hist != nil {
				for b := range latencyBuckets {
					s.hist[m+1][b] = s.hist[m][b] + hist[b]
				}
			}
		}
		data.series = append(data.series, s)
	}
	return data
}

type replayAlert struct {
	week               int
	app, scope, detail string
	detector           detect.Key
	at                 int
	observed, baseline float64
}

type stateKey struct {
	app      int
	detector detect.Key
	scope    string
}

type replayEngine struct {
	apps     []*replayAppData
	state    map[stateKey]State
	alerts   []replayAlert
	limits   map[stateKey]float64
	limitsAt map[stateKey]time.Time
}

// record is recordDetector: step the scope's state with the finding and
// note the Alert that opens.
func (e *replayEngine) record(app int, key detect.Key, scope string, f burnFinding, m int) {
	k := stateKey{app, key, scope}
	prev, ok := e.state[k]
	if !ok {
		prev = State{Status: StatusOK}
	}
	now := replayStart.Add(time.Duration(m) * time.Minute)
	next, action := Step(prev, f.breached, now, detectorDelays(key))
	if action == ActionTrigger {
		e.alerts = append(e.alerts, replayAlert{week: m / weekMinutes, app: e.apps[app].app.name, detector: key,
			scope: scope, at: m, observed: f.observed, baseline: f.baseline})
	}
	if next.Status == StatusOK {
		delete(e.state, k)
	} else {
		e.state[k] = next
	}
}

// settle records the findings of one Detector run for an app the way
// runDetector does: scopes with a state but no finding are clear when the
// Detector lists every scope, and scopes without data keep their state.
func (e *replayEngine) settle(app int, key detect.Key, findings map[string]burnFinding, m int) {
	for scope, f := range findings {
		if f.hasData {
			e.record(app, key, scope, f, m)
		}
	}
	if listsEveryScope(key) {
		for k := range e.state {
			if _, found := findings[k.scope]; k.app == app && k.detector == key && !found {
				e.record(app, key, k.scope, burnFinding{hasData: true}, m)
			}
		}
	}
}

func (e *replayEngine) errorBurn(app, m int) map[string]burnFinding {
	out := map[string]burnFinding{}
	var rest, all detect.Windows
	for _, s := range e.apps[app].series {
		w := s.windows(m)
		if span(s.req, m-360, m) == 0 {
			continue
		}
		breached, observed := detect.JudgeErrorBurn(w)
		out[s.endpoint.name] = burnFinding{breached: breached, observed: observed, baseline: detect.ErrorBurnTarget, hasData: w.M5.Requests > 0}
		rest, all = rest.Add(w.BelowMinimum()), all.Add(w)
	}
	breached, observed := detect.JudgeErrorBurn(rest)
	out[""] = burnFinding{breached: breached, observed: observed, baseline: detect.ErrorBurnTarget, hasData: all.M5.Requests > 0}
	return out
}

func replaySeasonalHours(m int) []int {
	hour := (m - 1) / 60
	var hours []int
	for w := 1; w <= detect.SeasonalWeeks; w++ {
		if h := hour - w*168; h >= 0 {
			hours = append(hours, h)
		}
	}
	return hours
}

func (e *replayEngine) clientBurst(app, m int) map[string]burnFinding {
	out := map[string]burnFinding{}
	history := time.Duration(m) * time.Minute
	ws := m - 5
	for _, s := range e.apps[app].series {
		requests, clientErrors := span(s.req, ws, m), span(s.client, ws, m)
		name := s.endpoint.name
		out[name] = burnFinding{hasData: requests > 0}
		if clientErrors < detect.BurstMinResponses {
			continue
		}
		var baseline float64
		switch detect.ModeFor(history) {
		case detect.Learning:
			continue
		case detect.SameHourOfWeek:
			var weekly []float64
			for _, h := range replaySeasonalHours(m) {
				if r := span(s.req, h*60, h*60+60); r > 0 {
					weekly = append(weekly, float64(span(s.client, h*60, h*60+60))/float64(r))
				}
			}
			if rate, ok := detect.SeasonalRate(weekly, detect.Medium); ok {
				baseline = min(rate, 1)
				break
			}
			fallthrough
		default:
			r := span(s.req, ws-1440, ws)
			if r == 0 {
				continue
			}
			baseline = float64(span(s.client, ws-1440, ws)) / float64(r)
		}
		out[name] = burnFinding{
			breached: detect.JudgeClientErrorBurst(requests, clientErrors, baseline, detect.Medium),
			observed: float64(clientErrors) / float64(requests), baseline: baseline, hasData: true,
		}
	}
	return out
}

func (e *replayEngine) latency(app, m int) map[string]burnFinding {
	out := map[string]burnFinding{}
	history := time.Duration(m) * time.Minute
	for _, s := range e.apps[app].series {
		if s.hist == nil {
			continue
		}
		requests, p95 := s.p95(m-1, m)
		name := s.endpoint.name
		out[name] = burnFinding{hasData: requests > 0}
		if requests < detect.EndpointMinRequests {
			continue
		}
		var baseline float64
		switch detect.ModeFor(history) {
		case detect.Learning:
			continue
		case detect.SameHourOfWeek:
			var weekly []float64
			for _, h := range replaySeasonalHours(m) {
				if n, p := s.p95(h*60, h*60+60); n > 0 {
					weekly = append(weekly, p)
				}
			}
			if p, ok := detect.SeasonalMedian(weekly); ok {
				baseline = p
				break
			}
			fallthrough
		default:
			n, p := s.p95(m-1-1440, m-1)
			if n == 0 {
				continue
			}
			baseline = p
		}
		out[name] = burnFinding{breached: detect.JudgeLatencyRegression(requests, p95, baseline, detect.Medium), observed: p95, baseline: baseline, hasData: true}
	}
	return out
}

func (e *replayEngine) trafficDrop(app, m int) map[string]burnFinding {
	out := map[string]burnFinding{}
	history := time.Duration(m) * time.Minute
	ws := m - 5
	margin := int(detect.TrafficYesterdayMargin / time.Minute)
	yesterdayWindows := float64((5 + 2*margin) / 5)
	count := func(s *series, from, to int) uint64 { return span(s.req, from, to) }
	scopes := map[string][]*series{"": e.apps[app].series}
	for _, s := range e.apps[app].series {
		scopes[s.endpoint.name] = []*series{s}
	}
	for name, members := range scopes {
		sum := func(from, to int) uint64 {
			var n uint64
			for _, s := range members {
				n += count(s, from, to)
			}
			return n
		}
		total := sum(ws-1440, ws)
		if total == 0 {
			continue
		}
		var expected float64
		discount := 1.0
		switch detect.ModeFor(history) {
		case detect.Learning:
			continue
		case detect.SameHourOfWeek:
			var samples []float64
			for _, h := range replaySeasonalHours(m) {
				if n := sum(h*60, h*60+60); n > 0 {
					samples = append(samples, float64(n))
				}
			}
			if len(samples) >= detect.MinSeasonalSamples {
				expected = detect.Median(samples) / (float64(time.Hour) / float64(detect.TrafficWindow))
				break
			}
			fallthrough
		default:
			expected, discount = float64(sum(ws-1440-margin, m-1440+margin))/yesterdayWindows, detect.TrafficYesterdayDiscount
		}
		observed := sum(ws, m)
		out[name] = burnFinding{
			breached: detect.JudgeTrafficDrop(discount*expected, observed, detect.Medium),
			observed: float64(observed) / detect.TrafficWindow.Minutes(), baseline: expected / detect.TrafficWindow.Minutes(), hasData: true,
		}
	}
	return out
}

func (e *replayEngine) escalation(app, m int) map[string]burnFinding {
	out := map[string]burnFinding{}
	data := e.apps[app]
	now := replayStart.Add(time.Duration(m) * time.Minute)
	hourStart := m - m%60
	current := data.exceptionBetween(hourStart, m)
	if current == 0 {
		return out
	}
	k := stateKey{app: app, detector: detect.IssueEscalation}
	if at, ok := e.limitsAt[k]; !ok || now.Sub(at) >= detect.EscalationRecompute {
		hourly := make([]uint64, detect.EscalationHistoryHours)
		for i := range hourly {
			from := hourStart - (detect.EscalationHistoryHours-i)*60
			hourly[i] = data.exceptionBetween(from, from+60)
		}
		firstSeen := replayStart.Add(-replayPrehist * time.Minute)
		e.limits[k], _ = detect.EscalationLimit(hourly, firstSeen, now)
		e.limitsAt[k] = now
	}
	if limit := e.limits[k]; limit > 0 {
		out["known exception"] = burnFinding{breached: float64(current) > limit, observed: float64(current), baseline: limit, hasData: true}
	}
	return out
}

func runReplay(faults []replayFault) (e *replayEngine, synthesis time.Duration) {
	started := time.Now()
	r := rand.New(rand.NewPCG(26, 2026))
	e = &replayEngine{state: map[stateKey]State{}, limits: map[stateKey]float64{}, limitsAt: map[stateKey]time.Time{}}
	for _, app := range replayApps {
		e.apps = append(e.apps, synthesize(r, app, faults))
	}
	synthesis = time.Since(started)

	detectors := []struct {
		key detect.Key
		run func(app, m int) map[string]burnFinding
	}{
		{detect.ErrorBurn, e.errorBurn},
		{detect.ClientErrorBurst, e.clientBurst},
		{detect.LatencyRegression, e.latency},
		{detect.IssueEscalation, e.escalation},
		{detect.TrafficDrop, e.trafficDrop},
	}
	for m := 1; m <= replayMinutes; m++ {
		for app := range e.apps {
			for _, d := range detectors {
				e.settle(app, d.key, d.run(app, m), m)
			}
		}
	}
	return e, synthesis
}

func TestFalsePositiveBudget(t *testing.T) {
	started := time.Now()
	e, synthesized := runReplay(nil)

	perAppWeek := map[string]int{}
	byDetector := map[string]int{}
	var report strings.Builder
	for _, a := range e.alerts {
		perAppWeek[fmt.Sprintf("%s/week %d", a.app, a.week+1)]++
		byDetector[fmt.Sprintf("%s week %d", a.detector.Name(), a.week+1)]++
		scope := a.scope
		if scope == "" {
			scope = "(whole app)"
		}
		fmt.Fprintf(&report, "\n  week %d %-10s %-18s %-24s at %s: observed %.4g vs baseline %.4g",
			a.week+1, a.app, a.detector.Name(), scope, replayStart.Add(time.Duration(a.at)*time.Minute).Format("Mon 15:04"), a.observed, a.baseline)
	}
	t.Logf("replayed %d days, %d apps in %s (synthesis %s); %d Alerts opened, by Detector and week: %v%s",
		replayDays, len(e.apps), time.Since(started).Round(time.Millisecond), synthesized.Round(time.Millisecond), len(e.alerts), byDetector, report.String())
	keys := make([]string, 0, len(perAppWeek))
	for k := range perAppWeek {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	for _, k := range keys {
		if perAppWeek[k] > 1 {
			t.Errorf("%s: %d Alerts, budget is 1", k, perAppWeek[k])
		}
	}
}

// TestReplayStillDetectsRealProblems injects one real problem per Detector
// into the replay (in the seasonal-Baseline weeks) and checks each is caught
// at its endpoint within its window, so a quiet budget is not a blind one.
func TestReplayStillDetectsRealProblems(t *testing.T) {
	day := func(d, hour int) int { return d*1440 + hour*60 }
	faults := []replayFault{
		{app: "storefront", endpoint: "GET /products", from: day(24, 14), to: day(24, 14) + 20, traffic: 0.02, latency: 1},
		{app: "billing", endpoint: "POST /invoices", from: day(25, 14), to: day(25, 14) + 20, traffic: 1, failing: 0.5, latency: 1},
		{app: "search", endpoint: "GET /search", from: day(26, 14), to: day(26, 14) + 20, traffic: 1, latency: 4},
		{app: "storefront", endpoint: "GET /cart", from: day(27, 14), to: day(27, 14) + 15, traffic: 1, rejected: 0.4, latency: 1},
	}
	want := []struct {
		app      string
		detector detect.Key
		scope    string
		fault    int
	}{
		{"storefront", detect.TrafficDrop, "GET /products", 0},
		{"billing", detect.ErrorBurn, "POST /invoices", 1},
		{"search", detect.LatencyRegression, "GET /search", 2},
		{"storefront", detect.ClientErrorBurst, "GET /cart", 3},
	}
	e, _ := runReplay(faults)
	for _, w := range want {
		f := faults[w.fault]
		found := false
		for _, a := range e.alerts {
			found = found || (a.app == w.app && a.detector == w.detector && a.scope == w.scope && a.at >= f.from && a.at <= f.to+10)
		}
		if !found {
			t.Errorf("%s on %s %s was not detected", w.detector.Name(), w.app, w.scope)
		}
	}
}
