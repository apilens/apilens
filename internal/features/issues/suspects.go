package issues

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/ingest/fingerprint"
)

// Suspect commits (ADR 0026). The suspect of an exception Issue is the commit
// most likely to have introduced it, found from the top in-app frame of a
// sample occurrence (file and line) and the Issue's release:
//
//  1. blame, with a GitHub connection: the commit that last changed the
//     frame's line as of the release's head commit;
//  2. otherwise the newest commit of the release (release_commits, as CI
//     sent them or the GitHub compare filled them) that changed the frame's
//     file; when none did, the same in the one or two releases before it.
//
// The release is the Issue's first release, or for a regressed Issue the
// release it came back in. Suspects are worked out by the issues upkeep,
// after the counts, for Issues without one yet or whose release changed, and
// stored in issue_suspects: the work reads a sample from ClickHouse and may
// call GitHub, which does not belong on the read path. A dismissed commit
// ("not the cause") is skipped.

const (
	// SuspectSourceReleaseCommits is a suspect found in release_commits.
	SuspectSourceReleaseCommits = "release_commits"
	// SuspectSourceBlame is a suspect found by blaming the frame's line.
	SuspectSourceBlame = "blame"

	// suspectBatch bounds the Issues one upkeep run looks at per project.
	suspectBatch = 20
	// suspectReleasesBack is how many releases before the Issue's release
	// are searched when its own commits do not touch the file.
	suspectReleasesBack = 2
	// suspectRetry is how long an Issue with no suspect found waits before
	// it is looked at again (commits may arrive after the first occurrence),
	// and suspectRetryFor how long after it appeared that goes on.
	suspectRetry    = 15 * time.Minute
	suspectRetryFor = 24 * time.Hour
)

// ErrNoBlame is a Blamer that cannot blame: no connection, or the file or
// line is not in the repository at that commit.
var ErrNoBlame = errors.New("issues: no blame")

// BlamedCommit is the commit blame names for a line.
type BlamedCommit struct {
	SHA, Repository, Message, AuthorName, AuthorEmail string
	CommittedAt                                       *time.Time
}

// Blamer blames a line of a file in a project's connected repository as of
// ref; ErrNoBlame when it cannot.
type Blamer interface {
	Blame(ctx context.Context, project uuid.UUID, ref, path string, line int) (BlamedCommit, error)
}

// ReleaseCommit is one commit of a release as the suspect search reads it.
type ReleaseCommit struct {
	SHA, Repository, Message, AuthorName, AuthorEmail string
	CommittedAt                                       *time.Time
	Files                                             []CommitFile
}

// CommitFile is a file a commit changed.
type CommitFile struct {
	Path   string `json:"path"`
	Change string `json:"change"`
}

// FileMatch is the commit of commits (newest first) that changed the file
// best matching framePath (see PathMatch), skipping deleted files and the
// commits in dismissed; ties go to the newest. The path is the commit's own.
func FileMatch(commits []ReleaseCommit, framePath string, dismissed map[string]bool) (ReleaseCommit, string, bool) {
	var (
		best      ReleaseCommit
		bestPath  string
		bestScore int
	)
	for _, c := range commits {
		if dismissed[c.SHA] {
			continue
		}
		for _, f := range c.Files {
			if f.Change == "D" {
				continue
			}
			p := NormalizeRepoPath(f.Path)
			if s := PathMatch(framePath, p); s > bestScore {
				best, bestPath, bestScore = c, p, s
			}
		}
	}
	return best, bestPath, bestScore > 0
}

// Suspect is a found suspect, before it is stored.
type Suspect struct {
	ReleaseID      *uuid.UUID
	ReleaseVersion string
	Commit         ReleaseCommit
	FilesChanged   int
	CommitPath     string
	Source         string
}

type suspectCandidate struct {
	id, app      uuid.UUID
	fingerprint  string
	version      int16
	lastSeen     time.Time
	basis        string
	priorRelease string // the release the stored suspect was searched from
}

// updateSuspects works out the suspects of the project's exception Issues
// that need one: no row yet, a basis release that changed (first release
// filled in, or a regression in another release), nothing found yet while
// the Issue is young, or a found-by-file suspect while a GitHub connection
// made after it can now blame.
func (u *Upkeep) updateSuspects(ctx context.Context, project uuid.UUID) error {
	now := u.opts.Now().UTC()
	rows, err := u.pool.Query(ctx, `
		WITH c AS (
			SELECT i.id, i.app_id, i.fingerprint, i.fingerprint_version, i.last_seen, i.first_seen, i.regressed_at,
				COALESCE(CASE WHEN i.regressed THEN i.regressed_in_release END, i.first_release) AS basis
			FROM issues i
			WHERE i.project_id = $1 AND i.source = 'exception' AND i.status <> 'ignored'
		)
		SELECT c.id, c.app_id, c.fingerprint, c.fingerprint_version, c.last_seen, c.basis, COALESCE(s.basis_release, '')
		FROM c LEFT JOIN issue_suspects s ON s.issue_id = c.id
		WHERE c.basis IS NOT NULL AND (
			s.issue_id IS NULL
			OR s.basis_release <> c.basis
			OR (s.sha IS NULL AND s.computed_at < $2 AND s.computed_at < COALESCE(c.regressed_at, c.first_seen) + $3::interval)
			OR (s.source IS DISTINCT FROM 'blame' AND EXISTS (
				SELECT 1 FROM repository_connections rc WHERE rc.project_id = $1 AND rc.created_at > s.computed_at)))
		ORDER BY c.last_seen DESC LIMIT $4`,
		project, now.Add(-suspectRetry), fmt.Sprintf("%d seconds", int(suspectRetryFor/time.Second)), suspectBatch)
	if err != nil {
		return fmt.Errorf("suspect candidates: %w", err)
	}
	cands, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (suspectCandidate, error) {
		var c suspectCandidate
		err := r.Scan(&c.id, &c.app, &c.fingerprint, &c.version, &c.lastSeen, &c.basis, &c.priorRelease)
		return c, err
	})
	if err != nil {
		return fmt.Errorf("suspect candidates: %w", err)
	}
	for _, c := range cands {
		if err := u.suspectFor(ctx, project, c); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			u.logger.WarnContext(ctx, "issues: suspect commit failed", "issue_id", c.id, "error", err)
		}
	}
	return nil
}

// RecomputeSuspect forgets the stored suspect of issue so the next upkeep
// run looks for it again (after a dismissal).
func RecomputeSuspect(ctx context.Context, q dbtx, issue uuid.UUID) error {
	_, err := q.Exec(ctx, `DELETE FROM issue_suspects WHERE issue_id = $1`, issue)
	return err
}

// suspectFor works out and stores the suspect of one Issue.
func (u *Upkeep) suspectFor(ctx context.Context, project uuid.UUID, c suspectCandidate) error {
	loc, err := u.sampleLocation(ctx, project, c)
	if err != nil {
		return err
	}
	var found *Suspect
	if loc.File != "" {
		if found, err = u.findSuspect(ctx, project, c, loc); err != nil {
			return err
		}
	}
	return storeSuspect(ctx, u.pool, project, c.id, c.basis, loc, found)
}

// sampleLocation is the top in-app frame of the Issue's latest occurrence,
// one in its basis release preferred; an empty Location when no sample is
// kept or its stack has no in-app frame.
func (u *Upkeep) sampleLocation(ctx context.Context, project uuid.UUID, c suspectCandidate) (fingerprint.Location, error) {
	var payload string
	err := u.ch.QueryRow(ctx, `
		SELECT payload FROM api_logs
		WHERE project_id = ? AND app_id = ? AND fingerprint = ? AND fingerprint_version = ? AND timestamp >= ? AND timestamp <= ?
		ORDER BY release = ? DESC, timestamp DESC LIMIT 1`,
		project, c.app, c.fingerprint, c.version, c.lastSeen.Add(-24*time.Hour), c.lastSeen.Add(2*time.Minute), c.basis).Scan(&payload)
	if errors.Is(err, sql.ErrNoRows) {
		return fingerprint.Location{}, nil // the samples aged out: nothing to search from
	}
	if err != nil {
		return fingerprint.Location{}, fmt.Errorf("suspect sample: %w", err)
	}
	loc, _ := fingerprint.TopLocation(payload)
	return loc, nil
}

type suspectRelease struct {
	id      uuid.UUID
	version string
	head    string
}

// findSuspect searches blame, then the commits of the basis release and the
// releases before it.
func (u *Upkeep) findSuspect(ctx context.Context, project uuid.UUID, c suspectCandidate, loc fingerprint.Location) (*Suspect, error) {
	dismissed, err := dismissedShas(ctx, u.pool, c.id)
	if err != nil {
		return nil, err
	}
	order, err := AppOrder(ctx, u.pool, project, c.app)
	if err != nil {
		return nil, err
	}
	framePath := NormalizeFramePath(loc.File)
	var basis *suspectRelease
	var byFile *Suspect
	version := c.basis
	for i := 0; i <= suspectReleasesBack && version != ""; i++ {
		r, ok, err := releaseRow(ctx, u.pool, project, c.app, version)
		if err != nil {
			return nil, err
		}
		if ok {
			if basis == nil {
				basis = &r
			}
			commits, err := ReadReleaseCommits(ctx, u.pool, r.id)
			if err != nil {
				return nil, err
			}
			if commit, path, ok := FileMatch(commits, framePath, dismissed); ok {
				id := r.id
				byFile = &Suspect{ReleaseID: &id, ReleaseVersion: r.version, Commit: commit, FilesChanged: len(commit.Files), CommitPath: path, Source: SuspectSourceReleaseCommits}
				break
			}
		} else if i == 0 {
			// The basis release has no row yet: nothing to search from.
			break
		}
		version = order.Before(version)
	}
	if u.opts.Blamer != nil && basis != nil && basis.head != "" {
		paths := []string{}
		if byFile != nil {
			paths = append(paths, byFile.CommitPath)
		}
		if framePath != "" && (byFile == nil || byFile.CommitPath != framePath) {
			paths = append(paths, framePath)
		}
		for _, p := range paths {
			b, err := u.opts.Blamer.Blame(ctx, project, basis.head, p, loc.Line)
			if errors.Is(err, ErrNoBlame) {
				continue
			}
			if err != nil {
				// GitHub unreachable: the suspect by file stands.
				u.logger.WarnContext(ctx, "issues: blame failed", "issue_id", c.id, "error", err)
				break
			}
			if dismissed[b.SHA] {
				break
			}
			id := basis.id
			s := &Suspect{ReleaseID: &id, ReleaseVersion: basis.version, CommitPath: p, Source: SuspectSourceBlame, Commit: ReleaseCommit{
				SHA: b.SHA, Repository: b.Repository, Message: b.Message, AuthorName: b.AuthorName, AuthorEmail: b.AuthorEmail, CommittedAt: b.CommittedAt,
			}}
			// The blamed commit may be one of the release's: it then has its files.
			if byFile != nil && byFile.Commit.SHA == b.SHA {
				s.FilesChanged = byFile.FilesChanged
			}
			return s, nil
		}
	}
	return byFile, nil
}

// releaseRow finds the release of version of the app, or a project-wide one.
func releaseRow(ctx context.Context, q querier, project, app uuid.UUID, version string) (suspectRelease, bool, error) {
	r := suspectRelease{version: version}
	err := q.QueryRow(ctx, `
		SELECT id, commit FROM releases WHERE project_id = $1 AND (app_id = $2 OR app_id IS NULL) AND version = $3
		ORDER BY app_id NULLS LAST LIMIT 1`, project, app, version).Scan(&r.id, &r.head)
	if errors.Is(err, pgx.ErrNoRows) {
		return r, false, nil
	}
	if err != nil {
		return r, false, fmt.Errorf("release %s: %w", version, err)
	}
	return r, true, nil
}

// ReadReleaseCommits reads a release's commits, newest (position 0) first.
func ReadReleaseCommits(ctx context.Context, q querier, release uuid.UUID) ([]ReleaseCommit, error) {
	rows, err := q.Query(ctx, `
		SELECT sha, repository, message, author_name, author_email, committed_at, files
		FROM release_commits WHERE release_id = $1 ORDER BY position, sha`, release)
	if err != nil {
		return nil, fmt.Errorf("release commits: %w", err)
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (ReleaseCommit, error) {
		var c ReleaseCommit
		var files []byte
		if err := r.Scan(&c.SHA, &c.Repository, &c.Message, &c.AuthorName, &c.AuthorEmail, &c.CommittedAt, &files); err != nil {
			return c, err
		}
		if err := json.Unmarshal(files, &c.Files); err != nil {
			return c, fmt.Errorf("commit %s files: %w", c.SHA, err)
		}
		return c, nil
	})
}

func dismissedShas(ctx context.Context, q querier, issue uuid.UUID) (map[string]bool, error) {
	rows, err := q.Query(ctx, `SELECT sha FROM issue_suspect_dismissals WHERE issue_id = $1`, issue)
	if err != nil {
		return nil, fmt.Errorf("dismissed suspects: %w", err)
	}
	shas, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, fmt.Errorf("dismissed suspects: %w", err)
	}
	out := make(map[string]bool, len(shas))
	for _, s := range shas {
		out[s] = true
	}
	return out, nil
}

// storeSuspect writes the Issue's suspect row; found nil records that none
// was found.
func storeSuspect(ctx context.Context, q dbtx, project, issue uuid.UUID, basis string, loc fingerprint.Location, found *Suspect) error {
	var (
		releaseID                                                 *uuid.UUID
		releaseVersion, repository, author, email, message, cpath string
		sha, source                                               *string
		committedAt                                               *time.Time
		files                                                     int
	)
	if found != nil {
		cm := found.Commit
		releaseID, releaseVersion, repository, author, email, message, cpath = found.ReleaseID, found.ReleaseVersion, cm.Repository, cm.AuthorName, cm.AuthorEmail, cm.Message, found.CommitPath
		sha, source, committedAt, files = &cm.SHA, &found.Source, cm.CommittedAt, found.FilesChanged
	}
	_, err := q.Exec(ctx, `
		INSERT INTO issue_suspects (issue_id, project_id, release_id, release_version, basis_release, sha, repository, author_name, author_email,
			message, committed_at, files_changed, path, line, function, commit_path, source, computed_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, now())
		ON CONFLICT (issue_id) DO UPDATE SET release_id = EXCLUDED.release_id, release_version = EXCLUDED.release_version,
			basis_release = EXCLUDED.basis_release, sha = EXCLUDED.sha, repository = EXCLUDED.repository, author_name = EXCLUDED.author_name,
			author_email = EXCLUDED.author_email, message = EXCLUDED.message, committed_at = EXCLUDED.committed_at,
			files_changed = EXCLUDED.files_changed, path = EXCLUDED.path, line = EXCLUDED.line, function = EXCLUDED.function,
			commit_path = EXCLUDED.commit_path, source = EXCLUDED.source, computed_at = now()`,
		issue, project, releaseID, releaseVersion, basis, sha, repository, author, email, message, committedAt, files,
		cut(loc.File, 1024), loc.Line, cut(loc.Function, 256), cpath, source)
	if err != nil {
		return fmt.Errorf("store suspect: %w", err)
	}
	return nil
}

// cut cuts s to n bytes.
func cut(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}
