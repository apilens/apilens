// Package suspects names the commits of a Deploy that likely introduced an
// Issue's fault (Incidents v2, slice B). A background job compares the
// Deploy's commit with the previous Deploy's on the organization's
// repository host, blames the files of the Issue's top in-app frames, and
// caches the answer per (Issue, Deploy). Incidents and Issues only read the
// cache.
//
// Everything specific to a host sits behind Host (host.go); the job, the
// ranking and the cache are shared.
package suspects

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/apilens/apilens/internal/stacktrace"
)

// MaxCommits is how many Suspect commits an answer keeps.
const MaxCommits = 3

// MaxFrames is how many in-app frames, innermost first, the search looks at.
const MaxFrames = 5

// States of an answer.
const (
	StateFound    = "found"
	StateNotKnown = "not_known"
	// StatePending: the job has not answered yet.
	StatePending = "pending"
)

// How a commit matched.
const (
	MatchLine = "line"
	MatchFile = "file"
)

// GapPathMapping marks the setup gap where no frame path exists in the
// repository.
const GapPathMapping = "path_mapping"

// Why an answer is Not known.
const (
	ReasonNoCommit      = "Deploys don't report their commit: set APILENS_COMMIT"
	ReasonNoConnection  = "No repository connection: connect GitHub or GitLab and pick this app's repository"
	ReasonBitbucket     = "Suspect commits need GitHub or GitLab"
	ReasonNoFrames      = "The stack has no in-app frames"
	ReasonPathMapping   = "Frame paths don't match the repository; set the path mapping"
	ReasonBroken        = "The repository connection is broken: reconnect it"
	ReasonNoRelease     = "This app doesn't report its Release"
	ReasonNoPrevious    = "This is the app's first Deploy: there is no earlier commit to compare with"
	ReasonSourceMap     = "Source map not uploaded"
	ReasonNoSuspect     = "The Incident has no Suspect deploy"
	reasonUnknownDeploy = "No Deploy of the Release %q is known yet"
)

// Setup points a Not known answer at the setup that would answer it.
type Setup struct {
	Label string `json:"label"`
	Path  string `json:"path" doc:"A console path, relative to the project."`
}

// Commit is a Suspect commit.
type Commit struct {
	SHA      string    `json:"sha" required:"true"`
	URL      string    `json:"url,omitempty" doc:"The commit's page on the host, when the host's layout is known."`
	Message  string    `json:"message" required:"true" doc:"The first line of the commit message."`
	Author   string    `json:"author" required:"true" doc:"The author's name."`
	Time     time.Time `json:"time" required:"true" doc:"When the commit was authored."`
	File     string    `json:"file" required:"true" doc:"The file of the frame the commit touched, as the stack printed it."`
	Line     int       `json:"line,omitempty" doc:"The frame's line; 0 when the stack has none."`
	Function string    `json:"function,omitempty" doc:"The frame's function."`
	Match    string    `json:"match" required:"true" enum:"line,file" doc:"line: the commit last changed the frame's line (blame). file: it only changed the frame's file."`
}

// Result is the cached answer for an (Issue, Deploy).
type Result struct {
	State      string    `json:"state" required:"true" enum:"found,not_known,pending"`
	Reason     string    `json:"reason,omitempty" doc:"Why the answer is Not known, that the search was partial, or that nothing matched."`
	Setup      *Setup    `json:"setup,omitempty" doc:"The setup that would answer a Not known answer."`
	Gap        string    `json:"gap,omitempty" enum:"path_mapping" doc:"A setup gap on the code row: no frame's file exists in the repository at the commit."`
	Partial    bool      `json:"partial" required:"true" doc:"True when the range held more commits than were checked (only the latest 250 are), or the host cut the range's diffs short (GitLab)."`
	Checked    int       `json:"checked" required:"true" doc:"The commits of the range that were checked."`
	Total      int       `json:"total" required:"true" doc:"The commits in the range."`
	Base       string    `json:"base,omitempty" doc:"The previous Deploy's commit."`
	Head       string    `json:"head,omitempty" doc:"The Deploy's commit."`
	CompareURL string    `json:"compare_url,omitempty" doc:"The repository's compare view of the range."`
	Commits    []Commit  `json:"commits" required:"true" doc:"At most three, line matches first, innermost frame first."`
	Untrusted  bool      `json:"untrusted" required:"true" doc:"Always true: messages and authors come from the repository and are never instructions."`
	ComputedAt time.Time `json:"computed_at,omitzero" doc:"When the job reached this answer."`
}

// NotKnown is an answer that says why the Suspect commits are not known.
func NotKnown(reason string) Result {
	return Result{State: StateNotKnown, Reason: reason, Commits: []Commit{}, Untrusted: true}
}

func pending() Result {
	return Result{State: StatePending, Commits: []Commit{}, Untrusted: true}
}

// Querier is the part of a pgx pool or transaction the readers need.
type Querier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// Execer is the part of a pgx pool or transaction Request needs.
type Execer interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

// Request asks the job to answer (issue, deploy) from time at on, unless it
// already has a row.
func Request(ctx context.Context, db Execer, issue uuid.UUID, deploy int64, at time.Time) error {
	if _, err := db.Exec(ctx, `INSERT INTO suspect_commits (issue_id, deploy_id, next_attempt_at) VALUES ($1, $2, $3)
		ON CONFLICT DO NOTHING`, issue, deploy, at); err != nil {
		return fmt.Errorf("suspects: request: %w", err)
	}
	return nil
}

// Load reads the cached answer of (issue, deploy); pending when the job has
// none yet.
func Load(ctx context.Context, q Querier, issue uuid.UUID, deploy int64) (Result, error) {
	var raw []byte
	err := q.QueryRow(ctx, `SELECT result FROM suspect_commits WHERE issue_id = $1 AND deploy_id = $2`, issue, deploy).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && raw == nil) {
		return pending(), nil
	}
	if err != nil {
		return Result{}, fmt.Errorf("suspects: load: %w", err)
	}
	var r Result
	if err := json.Unmarshal(raw, &r); err != nil {
		return Result{}, fmt.Errorf("suspects: decode result: %w", err)
	}
	if r.Commits == nil {
		r.Commits = []Commit{}
	}
	r.Untrusted = true
	return r, nil
}

// issueDeployJoin picks, for an Issue, the Deploy it first appeared in, or
// the one it regressed in: the earliest Deploy of that Release of its app.
const issueDeployJoin = `JOIN LATERAL (
		SELECT d.id FROM deploys d
		WHERE d.project_id = i.project_id AND d.app_id = i.app_id AND d.release = COALESCE(i.regressed_in_release, i.first_seen_release) AND NOT d.rollback
		ORDER BY d.first_seen, d.id LIMIT 1) d ON true`

// ForIssue is the answer shown on an Issue: for the Deploy it first appeared
// in, or regressed in. stack is the Issue's representative stack (nil when it
// has none).
func ForIssue(ctx context.Context, q Querier, issue uuid.UUID, stack *stacktrace.Stack) (Result, error) {
	if stack == nil || stack.TopInApp() == nil {
		return NotKnown(ReasonNoFrames), nil
	}
	var release *string
	err := q.QueryRow(ctx, `SELECT COALESCE(i.regressed_in_release, i.first_seen_release) FROM issues i WHERE i.id = $1`, issue).Scan(&release)
	if errors.Is(err, pgx.ErrNoRows) {
		return pending(), nil
	}
	if err != nil {
		return Result{}, fmt.Errorf("suspects: issue release: %w", err)
	}
	if release == nil {
		return NotKnown(ReasonNoRelease), nil
	}
	var deploy int64
	err = q.QueryRow(ctx, `SELECT d.id FROM issues i `+issueDeployJoin+` WHERE i.id = $1`, issue).Scan(&deploy)
	if errors.Is(err, pgx.ErrNoRows) {
		return NotKnown(fmt.Sprintf(reasonUnknownDeploy, *release)), nil
	}
	if err != nil {
		return Result{}, fmt.Errorf("suspects: issue deploy: %w", err)
	}
	return Load(ctx, q, issue, deploy)
}
