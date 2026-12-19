package incidents

import (
	"context"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/sourcelinks"
)

// The Suspect deploy rule: the Origin's Deploys that started in the
// hour before the Incident are checked newest first, and the first Found wins.
const (
	// SuspectDeployWindow is how long before the Incident a Deploy is a candidate.
	SuspectDeployWindow = 60 * time.Minute
	// SuspectMinRequests is the traffic a failure rate needs to be trusted.
	SuspectMinRequests = 50
	// SuspectMinRatio is how many times higher a failure rate must be to be Elevated.
	SuspectMinRatio = 2.0
	// RollbackRecovery is how long after a Rollback failures are checked for having stopped.
	RollbackRecovery = 10 * time.Minute
	// SuspectMaxP is the significance of an Elevated failure rate.
	SuspectMaxP = 0.01
)

// Bases of a candidate's comparison.
const (
	BasisSideBySide = "side_by_side"
	BasisTiming     = "timing"
)

// DeployCandidate is a Deploy checked as the Suspect deploy, with the numbers
// of its comparison. Numbers holds new_*, and previous_* for a side by side
// comparison or before_* for a timing one; ratio and p_value when computed.
type DeployCandidate struct {
	ID         string             `json:"id" required:"true" doc:"The Deploy's id."`
	Release    string             `json:"release" required:"true"`
	Commit     string             `json:"commit" required:"true"`
	Previous   string             `json:"previous" required:"true" doc:"The Release it replaced, empty when none was seen."`
	DeployedAt time.Time          `json:"deployed_at" required:"true"`
	State      DiagnosisState     `json:"state" required:"true" enum:"found,ruled_out,not_known"`
	Reason     string             `json:"reason" required:"true"`
	Basis      string             `json:"basis" required:"true" enum:"side_by_side,timing" doc:"How the new Release was compared: with the previous Release in the same minutes, or with the hour before the Deploy."`
	Suspect    bool               `json:"suspect" required:"true" doc:"True for the Suspect deploy; the other candidates are also deployed."`
	Numbers    map[string]float64 `json:"numbers" required:"true"`
	// CompareURL is stored as built at capture; empty without a repository, a commit on either side, or for Bitbucket.
	CompareURL string `json:"compare_url,omitempty" doc:"The repository's compare view between the previous Deploy's commit and this one's, as it was at capture. GitHub and GitLab only; absent without a repository, or when either Deploy has no commit."`
	// RolledBack is set on the Suspect deploy when a Rollback of the Origin followed it and failures stopped.
	RolledBack *RolledBack `json:"rolled_back,omitempty" doc:"Set on the Suspect deploy when the app was rolled back after the Incident started and failures stopped after it."`
}

// RolledBack is the Rollback that followed the Suspect deploy.
type RolledBack struct {
	Release string    `json:"release" required:"true" doc:"The Release rolled back to."`
	At      time.Time `json:"at" required:"true"`
}

type deployRow struct {
	id         string
	release    string
	commit     string
	deployedAt time.Time
	prevRel    string
	prevCommit string
}

type failureCount struct{ requests, failures uint64 }

func (c failureCount) rate() float64 {
	if c.requests == 0 {
		return 0
	}
	return float64(c.failures) / float64(c.requests)
}

// suspectDeploy answers the Suspect deploy row and lists the candidates.
func (c *Capturer) suspectDeploy(ctx context.Context, appID uuid.UUID, scope Scope) (DiagnosisAnswer, []DeployCandidate, error) {
	var total int
	if err := c.pool.QueryRow(ctx, `SELECT count(*) FROM deploys WHERE project_id = $1 AND app_id = $2 AND environment = $3`,
		scope.ProjectID, appID, scope.Environment).Scan(&total); err != nil {
		return DiagnosisAnswer{}, nil, fmt.Errorf("incidents: suspect deploy: %w", err)
	}
	if total == 0 {
		return DiagnosisAnswer{State: DiagnosisNotKnown, Reason: "This app doesn't report its Release"}, nil, nil
	}
	rows, err := c.pool.Query(ctx, `SELECT to_hex(d.id), d.release, d.commit, COALESCE(d.reported_at, d.first_seen), COALESCE(p.release, ''), COALESCE(p.commit, '')
		FROM deploys d LEFT JOIN deploys p ON p.id = d.previous_id
		WHERE d.project_id = $1 AND d.app_id = $2 AND d.environment = $3
			AND COALESCE(d.reported_at, d.first_seen) >= $4 AND COALESCE(d.reported_at, d.first_seen) <= $5
		ORDER BY COALESCE(d.reported_at, d.first_seen) DESC, d.id DESC`,
		scope.ProjectID, appID, scope.Environment, scope.From.Add(-SuspectDeployWindow), scope.From)
	if err != nil {
		return DiagnosisAnswer{}, nil, fmt.Errorf("incidents: suspect deploy candidates: %w", err)
	}
	var found []deployRow
	for rows.Next() {
		var d deployRow
		if err := rows.Scan(&d.id, &d.release, &d.commit, &d.deployedAt, &d.prevRel, &d.prevCommit); err != nil {
			rows.Close()
			return DiagnosisAnswer{}, nil, fmt.Errorf("incidents: scan candidate: %w", err)
		}
		d.deployedAt = d.deployedAt.UTC()
		found = append(found, d)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return DiagnosisAnswer{}, nil, err
	}
	if len(found) == 0 {
		ans, err := c.lastDeploy(ctx, appID, scope)
		return ans, nil, err
	}

	endpoints, err := c.reader.failingEndpoints(ctx, scope)
	if err != nil {
		return DiagnosisAnswer{}, nil, err
	}
	repo, err := sourcelinks.Load(ctx, c.pool, appID, "")
	if err != nil {
		return DiagnosisAnswer{}, nil, fmt.Errorf("incidents: source links: %w", err)
	}
	candidates := make([]DeployCandidate, 0, len(found))
	for _, d := range found {
		cand, err := c.reader.judgeDeploy(ctx, appID, scope, endpoints, d)
		if err != nil {
			return DiagnosisAnswer{}, nil, err
		}
		cand.CompareURL = sourcelinks.CompareURL(repo.Repository, d.prevCommit, d.commit)
		candidates = append(candidates, cand)
	}
	answer := summariseCandidates(candidates)
	for i := range candidates {
		if candidates[i].Suspect {
			if err := c.noteRollback(ctx, appID, scope, endpoints, &candidates[i], &answer); err != nil {
				return DiagnosisAnswer{}, nil, err
			}
		}
	}
	return answer, candidates, nil
}

// noteRollback adds the first Rollback of the Origin after the Suspect deploy
// and the start of the Incident, after which failures stopped, to the Suspect
// deploy's row. Failures have stopped when, in the 10 minutes after the
// Rollback, the failure rate on the failing endpoints is no longer Elevated
// over the hour before the Suspect deploy.
func (c *Capturer) noteRollback(ctx context.Context, appID uuid.UUID, scope Scope, endpoints []endpointRef, suspect *DeployCandidate, answer *DiagnosisAnswer) error {
	after := suspect.DeployedAt
	if scope.From.After(after) {
		after = scope.From
	}
	rows, err := c.pool.Query(ctx, `SELECT release, COALESCE(reported_at, first_seen) FROM deploys
		WHERE project_id = $1 AND app_id = $2 AND environment = $3 AND rollback AND COALESCE(reported_at, first_seen) >= $4
		ORDER BY COALESCE(reported_at, first_seen), id`, scope.ProjectID, appID, scope.Environment, after)
	if err != nil {
		return fmt.Errorf("incidents: rollbacks: %w", err)
	}
	var rollbacks []RolledBack
	for rows.Next() {
		var r RolledBack
		if err := rows.Scan(&r.Release, &r.At); err != nil {
			rows.Close()
			return fmt.Errorf("incidents: scan rollback: %w", err)
		}
		r.At = r.At.UTC()
		rollbacks = append(rollbacks, r)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	if len(rollbacks) == 0 {
		return nil
	}
	before, err := c.reader.releaseCount(ctx, appID, scope, endpoints, nil, suspect.DeployedAt.Add(-SuspectDeployWindow), suspect.DeployedAt.Add(-time.Nanosecond))
	if err != nil {
		return err
	}
	for _, r := range rollbacks {
		since, err := c.reader.releaseCount(ctx, appID, scope, endpoints, nil, r.At, r.At.Add(RollbackRecovery))
		if err != nil {
			return err
		}
		if since.requests < SuspectMinRequests || before.requests < SuspectMinRequests || elevated(map[string]float64{}, since, before) {
			continue
		}
		rolled := r
		suspect.RolledBack = &rolled
		answer.Reason += fmt.Sprintf("; rolled back to %s at %s, failures stopped", r.Release, r.At.Format("15:04"))
		return nil
	}
	return nil
}

// summariseCandidates marks the first Found as the Suspect and answers the row.
func summariseCandidates(candidates []DeployCandidate) DiagnosisAnswer {
	for i := range candidates {
		if candidates[i].State == DiagnosisFound {
			candidates[i].Suspect = true
			return DiagnosisAnswer{State: DiagnosisFound, Reason: candidates[i].Reason, Numbers: candidates[i].Numbers}
		}
	}
	for _, cand := range candidates {
		if cand.State == DiagnosisNotKnown {
			return DiagnosisAnswer{State: DiagnosisNotKnown, Reason: cand.Reason, Numbers: cand.Numbers}
		}
	}
	if len(candidates) == 1 {
		return DiagnosisAnswer{State: DiagnosisRuledOut, Reason: candidates[0].Reason, Numbers: candidates[0].Numbers}
	}
	return DiagnosisAnswer{State: DiagnosisRuledOut, Reason: fmt.Sprintf("None of the %d Deploys in the hour before the Incident caused it", len(candidates))}
}

// lastDeploy answers a window with no candidate: Ruled out, naming the last Deploy.
func (c *Capturer) lastDeploy(ctx context.Context, appID uuid.UUID, scope Scope) (DiagnosisAnswer, error) {
	var release string
	var at time.Time
	err := c.pool.QueryRow(ctx, `SELECT release, COALESCE(reported_at, first_seen) FROM deploys
		WHERE project_id = $1 AND app_id = $2 AND environment = $3 AND COALESCE(reported_at, first_seen) <= $4
		ORDER BY COALESCE(reported_at, first_seen) DESC, id DESC LIMIT 1`, scope.ProjectID, appID, scope.Environment, scope.From).Scan(&release, &at)
	if err != nil {
		return DiagnosisAnswer{State: DiagnosisRuledOut, Reason: "No Deploy before the Incident started"}, nil //nolint:nilerr // no earlier Deploy is an answer
	}
	return DiagnosisAnswer{State: DiagnosisRuledOut, Reason: fmt.Sprintf("No Deploy in the hour before the Incident; the last was %s, %s before it started", release, age(scope.From.Sub(at)))}, nil
}

func age(d time.Duration) string {
	switch {
	case d >= 48*time.Hour:
		return fmt.Sprintf("%dd", int(d.Hours()/24))
	case d >= time.Hour:
		return fmt.Sprintf("%dh", int(d.Hours()))
	default:
		return fmt.Sprintf("%dm", int(d.Minutes()))
	}
}

// judgeDeploy applies the verdict rules to one candidate. Compared by timing,
// a Release that served the failing endpoints as well as before between its
// Deploy and the Incident's start is ruled out: the failures came later.
func (r *Reader) judgeDeploy(ctx context.Context, appID uuid.UUID, scope Scope, endpoints []endpointRef, d deployRow) (DeployCandidate, error) {
	cand := DeployCandidate{ID: d.id, Release: d.release, Commit: d.commit, Previous: d.prevRel, DeployedAt: d.deployedAt, Numbers: map[string]float64{}}
	newest, err := r.releaseCount(ctx, appID, scope, endpoints, &releaseRef{name: d.release, commit: d.commit}, scope.From, scope.To)
	if err != nil {
		return cand, err
	}
	putCount(cand.Numbers, "new", newest)

	var prev failureCount
	if d.prevRel != "" {
		if prev, err = r.releaseCount(ctx, appID, scope, endpoints, &releaseRef{name: d.prevRel, commit: d.prevCommit}, scope.From, scope.To); err != nil {
			return cand, err
		}
	}
	if prev.requests >= SuspectMinRequests {
		cand.Basis = BasisSideBySide
		putCount(cand.Numbers, "previous", prev)
		isElevated := elevated(cand.Numbers, newest, prev)
		switch {
		case isElevated:
			cand.State = DiagnosisFound
			cand.Reason = fmt.Sprintf("%s fails %s of requests on the failing endpoints, %s fails %s", d.release, pct(newest.rate()), d.prevRel, pct(prev.rate()))
		case newest.requests < SuspectMinRequests:
			cand.State, cand.Reason = DiagnosisNotKnown, tooLittle(d.release, newest)
		default:
			cand.State = DiagnosisRuledOut
			cand.Reason = fmt.Sprintf("%s fails at the same rate as %s (%s and %s)", d.release, d.prevRel, pct(newest.rate()), pct(prev.rate()))
		}
		return cand, nil
	}

	cand.Basis = BasisTiming
	before, err := r.releaseCount(ctx, appID, scope, endpoints, nil, d.deployedAt.Add(-SuspectDeployWindow), d.deployedAt.Add(-time.Nanosecond))
	if err != nil {
		return cand, err
	}
	putCount(cand.Numbers, "before", before)
	var healthy failureCount
	if d.deployedAt.Before(scope.From) {
		if healthy, err = r.releaseCount(ctx, appID, scope, endpoints, &releaseRef{name: d.release, commit: d.commit}, d.deployedAt, scope.From.Add(-time.Nanosecond)); err != nil {
			return cand, err
		}
		putCount(cand.Numbers, "healthy", healthy)
	}
	switch {
	case healthy.requests >= SuspectMinRequests && before.requests >= SuspectMinRequests && !elevated(map[string]float64{}, healthy, before):
		cand.State = DiagnosisRuledOut
		cand.Reason = fmt.Sprintf("%s served %d requests on the failing endpoints at %s for %s before the Incident started",
			d.release, healthy.requests, pct(healthy.rate()), age(scope.From.Sub(d.deployedAt)))
	case newest.requests < SuspectMinRequests || before.requests < SuspectMinRequests:
		cand.State = DiagnosisNotKnown
		cand.Reason = fmt.Sprintf("Too little traffic to tell: %s served %d requests on the failing endpoints and %d in the hour before the Deploy (need %d each)",
			d.release, newest.requests, before.requests, SuspectMinRequests)
	case elevated(cand.Numbers, newest, before):
		cand.State = DiagnosisFound
		cand.Reason = fmt.Sprintf("%s fails %s of requests on the failing endpoints since it deployed, they failed %s in the hour before", d.release, pct(newest.rate()), pct(before.rate()))
	default:
		cand.State = DiagnosisRuledOut
		cand.Reason = fmt.Sprintf("These endpoints already failed this much before the Deploy (%s before, %s since)", pct(before.rate()), pct(newest.rate()))
	}
	return cand, nil
}

func tooLittle(release string, c failureCount) string {
	return fmt.Sprintf("Too little traffic to tell: %s served %d requests on the failing endpoints (need %d)", release, c.requests, SuspectMinRequests)
}

func putCount(n map[string]float64, prefix string, c failureCount) {
	n[prefix+"_requests"] = float64(c.requests)
	n[prefix+"_failures"] = float64(c.failures)
	n[prefix+"_rate"] = c.rate()
}

// elevated is whether a failure rate is at least SuspectMinRatio times the
// other and significantly higher; it records the ratio and p-value.
func elevated(n map[string]float64, higher, lower failureCount) bool {
	p := twoProportionP(higher, lower)
	n["p_value"] = p
	if lower.rate() > 0 {
		n["ratio"] = higher.rate() / lower.rate()
	}
	return higher.rate() >= SuspectMinRatio*lower.rate() && higher.rate() > 0 && p < SuspectMaxP
}

// twoProportionP is the two-sided p-value of a pooled two-proportion z-test.
func twoProportionP(a, b failureCount) float64 {
	if a.requests == 0 || b.requests == 0 {
		return 1
	}
	pooled := float64(a.failures+b.failures) / float64(a.requests+b.requests)
	se := math.Sqrt(pooled * (1 - pooled) * (1/float64(a.requests) + 1/float64(b.requests)))
	if se == 0 {
		return 1
	}
	return math.Erfc(math.Abs(a.rate()-b.rate()) / se / math.Sqrt2)
}

func pct(rate float64) string {
	return strconv.FormatFloat(math.Round(rate*1000)/10, 'f', -1, 64) + "%"
}

type endpointRef struct{ method, path string }

// failingEndpoints lists the endpoints with a failure in the scope.
func (r *Reader) failingEndpoints(ctx context.Context, s Scope) ([]endpointRef, error) {
	where, args := s.evidenceWhere()
	rows, err := r.conn.Query(ctx, `SELECT method, path FROM api_requests WHERE `+where+` AND (`+s.Failure.condition()+`) GROUP BY method, path`, args...)
	if err != nil {
		return nil, fmt.Errorf("incidents: failing endpoints: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []endpointRef
	for rows.Next() {
		var e endpointRef
		if err := rows.Scan(&e.method, &e.path); err != nil {
			return nil, fmt.Errorf("incidents: scan failing endpoint: %w", err)
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

// releaseRef is a Release, and its commit when known.
type releaseRef struct{ name, commit string }

// releaseCount counts the requests and failures of one app on the endpoints in
// a time range: of the one Release only, or of every Release when only is nil.
func (r *Reader) releaseCount(ctx context.Context, appID uuid.UUID, s Scope, endpoints []endpointRef, only *releaseRef, from, to time.Time) (failureCount, error) {
	if len(endpoints) == 0 {
		return failureCount{}, nil
	}
	pairs := make([]string, len(endpoints))
	for i, e := range endpoints {
		pairs[i] = "(" + quote(e.method) + ", " + quote(e.path) + ")"
	}
	q := `SELECT count(), countIf(` + s.Failure.condition() + `) FROM api_requests
		WHERE project_id = ? AND environment = ? AND app_id = ? AND timestamp >= ? AND timestamp <= ? AND (method, path) IN (` + strings.Join(pairs, ", ") + `)`
	args := []any{s.ProjectID, s.Environment, appID, from.UTC(), to.UTC()}
	if only != nil {
		q += ` AND release = ?`
		args = append(args, only.name)
		if only.commit != "" {
			q += ` AND commit = ?`
			args = append(args, only.commit)
		}
	}
	var c failureCount
	if err := r.conn.QueryRow(ctx, q, args...).Scan(&c.requests, &c.failures); err != nil {
		return c, fmt.Errorf("incidents: release failure rate: %w", err)
	}
	return c, nil
}
