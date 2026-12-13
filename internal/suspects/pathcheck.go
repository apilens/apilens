package suspects

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/repoconn"
	"github.com/apilens/apilens/internal/sourcelinks"
	"github.com/apilens/apilens/internal/sourcemaps"
	"github.com/apilens/apilens/internal/stacktrace"
)

// The states of a path mapping check.
const (
	PathMatches   = "match"
	PathMismatch  = "mismatch"
	PathUnchecked = "not_checked"
)

// PathCheck is what checking an app's path mapping against its connected
// repository found (story 68).
type PathCheck struct {
	State  string `json:"state" required:"true" enum:"match,mismatch,not_checked" doc:"match: the top in-app frame's file exists in the repository at its commit; mismatch: it does not, so frames don't match this mapping; not_checked: there was nothing to check, or the host could not be asked."`
	Reason string `json:"reason,omitempty" doc:"What was found, in a sentence."`
	File   string `json:"file,omitempty" doc:"The repository path the mapping gave the frame."`
	Commit string `json:"commit,omitempty" doc:"The commit the file was looked up at: the one the latest Issue's occurrence ran."`
}

// CheckPathMapping looks up the top in-app frame of the app's latest Issue
// with a stack, through the app's path mapping, at the commit it ran, in the
// repository the app picked from its organization's Repository connection.
// It is nil when the app has no repository from a connection.
func (j *Job) CheckPathMapping(ctx context.Context, app uuid.UUID) (*PathCheck, error) {
	var org, project uuid.UUID
	var connected string
	err := j.pool.QueryRow(ctx, `SELECT p.org_id, a.project_id, COALESCE(a.connected_repository, '')
		FROM apps a JOIN projects p ON p.id = a.project_id WHERE a.id = $1`, app).Scan(&org, &project, &connected)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && connected == "") {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("suspects: path check app: %w", err)
	}
	host, err := j.hosts.For(ctx, org)
	switch {
	case errors.Is(err, repoconn.ErrNotConnected):
		return nil, nil
	case errors.Is(err, repoconn.ErrBroken):
		return &PathCheck{State: PathUnchecked, Reason: "The Repository connection is broken; connect again to check the mapping"}, nil
	case err != nil:
		return nil, err
	}
	var frames []byte
	var commit string
	err = j.pool.QueryRow(ctx, `SELECT stack_frames, stack_commit FROM issues
		WHERE app_id = $1 AND stack_frames IS NOT NULL AND stack_commit <> ''
		ORDER BY last_seen DESC, id LIMIT 1`, app).Scan(&frames, &commit)
	if errors.Is(err, pgx.ErrNoRows) {
		return &PathCheck{State: PathUnchecked, Reason: "No Issue with frames and a commit to check the mapping against yet"}, nil
	}
	if err != nil {
		return nil, fmt.Errorf("suspects: path check issue: %w", err)
	}
	var stack stacktrace.Stack
	if json.Unmarshal(frames, &stack) != nil {
		return &PathCheck{State: PathUnchecked, Reason: "The latest Issue's frames can't be read"}, nil
	}
	if j.opts.SourceMaps != nil {
		sourcemaps.Apply(ctx, j.opts.SourceMaps, project, &stack)
	}
	tmpl, err := sourcelinks.Load(ctx, j.pool, app, commit)
	if err != nil {
		return nil, err
	}
	top := topFrames(stack, tmpl)
	if len(top) == 0 || !refPattern.MatchString(commit) {
		return &PathCheck{State: PathUnchecked, Reason: "The latest Issue has no in-app frame to check"}, nil
	}
	found, err := host.HasFile(ctx, connected, commit, top[0].path)
	if err != nil {
		j.logger.WarnContext(ctx, "suspects: path check", "app", app, "error", err)
		return &PathCheck{State: PathUnchecked, Reason: "The repository host could not be asked", File: top[0].path, Commit: commit}, nil
	}
	if !found {
		return &PathCheck{State: PathMismatch, File: top[0].path, Commit: commit,
			Reason: fmt.Sprintf("%s isn't in %s at %s: frames don't match this mapping", top[0].path, connected, shortSHA(commit))}, nil
	}
	return &PathCheck{State: PathMatches, File: top[0].path, Commit: commit, Reason: "Frames match this mapping"}, nil
}

func shortSHA(sha string) string { return sha[:min(len(sha), 12)] }
