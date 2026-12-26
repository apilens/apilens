// Package endpointdiff compares the endpoints of an app on two sides: the
// hour before and after a deploy, or two releases over the same amount of
// traffic (ADR 0026). It reads ClickHouse and knows nothing of HTTP, so the
// query API (deploy and release endpoints) and the release check
// (internal/features/releases) share one comparison and one notion of "worse".
package endpointdiff

import (
	"context"
	"fmt"
	"math"
	"slices"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
)

// What counts as one step of regression when ordering endpoints: the same
// thresholds the UI uses to call a change worse (lib/changes.ts).
const (
	errorRateStepPP = 0.5
	p95StepRatio    = 0.1
	p95StepMs       = 5
)

// The ways an endpoint can differ between the sides.
const (
	// Compared: both sides served it.
	Compared = "compared"
	// New: only the after side served it.
	New = "new"
	// Gone: only the before side served it.
	Gone = "gone"
)

// Stats is the traffic of one endpoint on one side.
type Stats struct {
	Requests     uint64
	ClientErrors uint64
	ServerErrors uint64
	// ErrorRate is (client + server errors) / requests; 0 without requests.
	ErrorRate float64
	// P95Ms is 0 without requests.
	P95Ms float64
}

// ServerErrorRate is server errors / requests; 0 without requests.
func (s Stats) ServerErrorRate() float64 {
	if s.Requests == 0 {
		return 0
	}
	return float64(s.ServerErrors) / float64(s.Requests)
}

// Endpoint is one endpoint on both sides.
type Endpoint struct {
	Method, Path string
	// Change is Compared, New or Gone.
	Change        string
	Before, After Stats
}

// Source is where a comparison counts requests: each expression is a format
// whose %s is the side's condition.
type Source struct {
	Table, Requests, Client, Server, Latency string
}

// Rollup compares from the per-minute rollup (sides split by time).
var Rollup = Source{
	Table: "api_requests_1m", Requests: "sumIf(requests, %s)", Client: "sumIf(client_errors, %s)",
	Server: "sumIf(server_errors, %s)", Latency: "quantilesTDigestMergeIf(0.5, 0.75, 0.9, 0.95, 0.99)(latency, %s)",
}

// Raw compares from the raw requests, for sides the rollup cannot split (two
// releases).
var Raw = Source{
	Table: "api_requests", Requests: "countIf(%s)", Client: "countIf((%s) AND status_code >= 400 AND status_code < 500)",
	Server: "countIf((%s) AND status_code >= 500)", Latency: "quantilesTDigestIf(0.5, 0.75, 0.9, 0.95, 0.99)(response_time_ms, %s)",
}

// Side is the condition of one side of a comparison and its arguments.
type Side struct {
	Cond string
	Args []any
}

// Compare reads every endpoint of src matching where on the two sides, the
// busiest first (at most limit), and orders them as Sort does: compared ones
// by regression, then new, then gone. An endpoint with no traffic on either
// side is left out.
func Compare(ctx context.Context, ch driver.Conn, src Source, where string, whereArgs []any, before, after Side, limit int) ([]Endpoint, error) {
	cols := func(c string) string {
		return fmt.Sprintf(src.Requests+", "+src.Client+", "+src.Server+", "+src.Latency, c, c, c, c)
	}
	var args []any
	for range 4 {
		args = append(args, before.Args...)
	}
	for range 4 {
		args = append(args, after.Args...)
	}
	args = append(append(args, whereArgs...), limit)
	rows, err := ch.Query(ctx, fmt.Sprintf(`
		SELECT method, path, %s, %s
		FROM %s WHERE %s
		GROUP BY method, path ORDER BY `+fmt.Sprintf(src.Requests, "1")+` DESC, path, method LIMIT ?`,
		cols(before.Cond), cols(after.Cond), src.Table, where), args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := []Endpoint{}
	for rows.Next() {
		var (
			e                Endpoint
			bReq, bCli, bSrv uint64
			aReq, aCli, aSrv uint64
			qBefore, qAfter  []float32
		)
		if err := rows.Scan(&e.Method, &e.Path, &bReq, &bCli, &bSrv, &qBefore, &aReq, &aCli, &aSrv, &qAfter); err != nil {
			return nil, err
		}
		e.Before = statsOf(bReq, bCli, bSrv, qBefore)
		e.After = statsOf(aReq, aCli, aSrv, qAfter)
		switch {
		case bReq == 0 && aReq == 0:
			continue
		case bReq == 0:
			e.Change = New
		case aReq == 0:
			e.Change = Gone
		default:
			e.Change = Compared
		}
		out = append(out, e)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	Sort(out)
	return out, nil
}

func statsOf(requests, client, server uint64, q []float32) Stats {
	s := Stats{Requests: requests, ClientErrors: client, ServerErrors: server}
	if requests > 0 {
		s.ErrorRate = float64(client+server) / float64(requests)
		s.P95Ms = p95(q)
	}
	return s
}

// p95 is the fourth of the quantiles (0.5, 0.75, 0.9, 0.95, 0.99), rounded to
// hundredths; 0 when missing or not finite.
func p95(q []float32) float64 {
	if len(q) < 4 {
		return 0
	}
	v := float64(q[3])
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return math.Round(v*100) / 100
}

// Regression is how many steps worse an endpoint got: the larger of its
// error-rate move (in 0.5 pp steps) and its p95 move (in 10% steps, only
// when it moved at least 5 ms). When neither got worse, the larger
// improvement, as a negative number.
func Regression(b, a Stats) float64 {
	if b.Requests == 0 || a.Requests == 0 {
		return 0
	}
	errSteps := (a.ErrorRate - b.ErrorRate) * 100 / errorRateStepPP
	latSteps := 0.0
	if d := a.P95Ms - b.P95Ms; b.P95Ms > 0 && math.Abs(d) >= p95StepMs {
		latSteps = d / b.P95Ms / p95StepRatio
	}
	if worst := max(errSteps, latSteps); worst > 0 {
		return worst
	}
	return min(errSteps, latSteps)
}

var changeOrder = map[string]int{Compared: 0, New: 1, Gone: 2}

// Sort orders compared endpoints by regression (worst first), then new ones
// by requests after, then gone ones by requests before.
func Sort(es []Endpoint) {
	slices.SortStableFunc(es, func(x, y Endpoint) int {
		if c := changeOrder[x.Change] - changeOrder[y.Change]; c != 0 {
			return c
		}
		var kx, ky float64
		switch x.Change {
		case Compared:
			kx, ky = Regression(x.Before, x.After), Regression(y.Before, y.After)
		case New:
			kx, ky = float64(x.After.Requests), float64(y.After.Requests)
		default:
			kx, ky = float64(x.Before.Requests), float64(y.Before.Requests)
		}
		switch {
		case kx > ky:
			return -1
		case kx < ky:
			return 1
		}
		if x.Path != y.Path {
			if x.Path < y.Path {
				return -1
			}
			return 1
		}
		if x.Method < y.Method {
			return -1
		}
		if x.Method > y.Method {
			return 1
		}
		return 0
	})
}
