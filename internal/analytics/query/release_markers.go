package query

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
)

// Release markers (Explore's status chart): the releases first seen inside
// the window, under the same scope and filters as the request log, each at
// the time it first served a request there, or at its deploy when one was
// reported (POST /v1/deploys) inside the window. Read from api_requests and
// api_deploys only.

// releaseLookback is how far before the window a release is looked for: one
// that served a request in it was first seen before the window, not in it.
const releaseLookback = 30 * 24 * time.Hour

// maxReleaseMarkers bounds the releases of one read.
const maxReleaseMarkers = 50

func registerReleaseMarkers(api huma.API, s *Service) {
	huma.Register(api, huma.Operation{
		OperationID: "list-request-releases", Method: http.MethodGet, Path: "/api/v1/requests/releases",
		Summary: "Release markers: releases first seen in the window of the filtered request log",
		Description: "The releases whose first request (under the filters of list-requests, looking back 30 days before the window) falls inside " +
			"the window, oldest first, at most 50. Each carries when it was first seen and, when a deploy of it was reported inside the window " +
			"for the scope, the earliest such deploy; at is the deploy time when there is one, else the first-seen time. Explore draws them as " +
			"markers on its status chart." + readAccess,
		Tags: []string{"Dashboard"}, Security: security,
	}, s.releaseMarkers)
}

type releaseMarkersInput struct {
	RangeInput
	From   time.Time `query:"from" doc:"Start of the window (RFC 3339, inclusive); clamped to the range."`
	To     time.Time `query:"to" doc:"End of the window (RFC 3339, exclusive); clamped to the range."`
	Filter []string  `query:"filter,explode" maxItems:"50" doc:"field:op:value conditions, as in GET /api/v1/requests."`
}

type releaseMarker struct {
	Release    string     `json:"release" doc:"The release name or version the app reported."`
	Commit     string     `json:"commit" doc:"The commit its first request reported; empty when none."`
	FirstSeen  time.Time  `json:"first_seen" doc:"When the release served its first request under the filters."`
	DeployedAt *time.Time `json:"deployed_at,omitempty" doc:"The earliest deploy of the release reported inside the window for the scope; absent when none."`
	At         time.Time  `json:"at" doc:"Where the marker goes: deployed_at when present, else first_seen."`
}

type releaseMarkersOutput struct {
	Body struct {
		Releases []releaseMarker `json:"releases" doc:"Oldest first."`
	}
}

// releaseMarkersQuery is the SQL of the releases first seen in [from, to)
// under clauses (which must not bound the time), and its args.
func releaseMarkersQuery(clauses []string, args []any, from, to time.Time) (string, []any) {
	clauses = append(clauses[:len(clauses):len(clauses)], "timestamp >= ?", "timestamp < ?", "release != ''")
	args = append(args[:len(args):len(args)], from.Add(-releaseLookback), to)
	q := `SELECT release, argMin(commit, timestamp) AS c, min(timestamp) AS first FROM api_requests WHERE ` +
		strings.Join(clauses, " AND ") + ` GROUP BY release HAVING first >= ? ORDER BY first, release LIMIT ?`
	return q, append(args, from, maxReleaseMarkers)
}

// deployApps are the app ids the filter's app = conditions name; a deploy
// of one of them, or a project-wide one (the zero id), counts for the scope.
func deployApps(filter []string) []uuid.UUID {
	var out []uuid.UUID
	for _, s := range filter {
		c, err := parseCondition(s)
		if err != nil || c.field != "app" || c.op != "eq" {
			continue
		}
		if id, err := uuid.Parse(c.value); err == nil {
			out = append(out, id)
		}
	}
	return out
}

func (s *Service) releaseMarkers(ctx context.Context, in *releaseMarkersInput) (*releaseMarkersOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	w, err := resolveWindow(in.Range, s.now())
	if err != nil {
		return nil, err
	}
	from, to, err := narrowWindow(w, in.From, in.To)
	if err != nil {
		return nil, err
	}
	where, args := tenantFilter(p.ProjectID, in.Env)
	clauses, args, err := requestFilter(&requestsInput{Filter: in.Filter}, []string{where}, args)
	if err != nil {
		return nil, err
	}
	q, args := releaseMarkersQuery(clauses, args, from, to)
	qctx, cancel := queryCtx(ctx)
	defer cancel()
	rows, err := s.ch.Query(qctx, q, args...)
	if err != nil {
		return nil, internalError("release markers", err)
	}
	defer func() { _ = rows.Close() }()
	out := &releaseMarkersOutput{}
	out.Body.Releases = []releaseMarker{}
	for rows.Next() {
		var m releaseMarker
		if err := rows.Scan(&m.Release, &m.Commit, &m.FirstSeen); err != nil {
			return nil, internalError("release markers", err)
		}
		m.FirstSeen = m.FirstSeen.UTC()
		m.At = m.FirstSeen
		out.Body.Releases = append(out.Body.Releases, m)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("release markers", err)
	}
	if len(out.Body.Releases) == 0 {
		return out, nil
	}

	// A deploy reported inside the window places the marker at its time.
	names := make([]string, len(out.Body.Releases))
	for i, m := range out.Body.Releases {
		names[i] = m.Release
	}
	dwhere, dargs := tenantFilter(p.ProjectID, in.Env)
	dq := `SELECT release, min(deployed_at) FROM api_deploys WHERE ` + dwhere + ` AND release IN ? AND deployed_at >= ? AND deployed_at < ?`
	dargs = append(dargs, names, from, to)
	if apps := deployApps(in.Filter); len(apps) > 0 {
		dq += ` AND (app_id IN ? OR app_id = ?)`
		dargs = append(dargs, apps, uuid.Nil)
	}
	drows, err := s.ch.Query(qctx, dq+` GROUP BY release`, dargs...)
	if err != nil {
		return nil, internalError("release markers", err)
	}
	defer func() { _ = drows.Close() }()
	deployed := map[string]time.Time{}
	for drows.Next() {
		var (
			rel string
			at  time.Time
		)
		if err := drows.Scan(&rel, &at); err != nil {
			return nil, internalError("release markers", err)
		}
		deployed[rel] = at.UTC()
	}
	if err := drows.Err(); err != nil {
		return nil, internalError("release markers", err)
	}
	for i := range out.Body.Releases {
		m := &out.Body.Releases[i]
		if at, ok := deployed[m.Release]; ok {
			m.DeployedAt, m.At = &at, at
		}
	}
	return out, nil
}
