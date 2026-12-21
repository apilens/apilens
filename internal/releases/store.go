package releases

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// Limits of one POST /v1/releases call.
const (
	MaxCommits        = 1000 // commits per call
	MaxFilesPerCommit = 500  // files per commit
	MaxCommitChars    = 64   // a sha or head commit
	MaxURLChars       = 2048
	maxRepoChars      = 512
	maxMessageChars   = 4096
	maxAuthorChars    = 256
	maxPathChars      = 1024
)

// ErrInvalid is a POST /v1/releases body the Store refuses; its message
// says why.
var ErrInvalid = errors.New("invalid release")

func invalid(format string, args ...any) error {
	return fmt.Errorf("%w: %s", ErrInvalid, fmt.Sprintf(format, args...))
}

// File is one file a commit touched; Change is A (added), M (modified), D
// (deleted) or R (renamed).
type File struct {
	Path   string `json:"path"`
	Change string `json:"change"`
}

// Commit is one commit of a release as CI sends it.
type Commit struct {
	SHA         string
	Repository  string
	Message     string
	AuthorName  string
	AuthorEmail string
	CommittedAt *time.Time
	Files       []File
}

// Input is a release as CI reports it.
type Input struct {
	// AppID is the app; uuid.Nil for a project-wide release.
	AppID   uuid.UUID
	Version string
	// Environment, when set, is where the release was deployed (at
	// DeployedAt): its first_deploy_at moves.
	Environment    string
	Commit         string
	PreviousCommit string
	URL            string
	DeployedAt     time.Time
	Commits        []Commit
}

// Recorded is what Record stored.
type Recorded struct {
	ID          uuid.UUID
	Version     string
	Commit      string
	CommitCount int
	Created     bool
	FirstSeen   time.Time
}

// Head is the newest release with a known head commit.
type Head struct {
	ID        uuid.UUID
	Version   string
	Commit    string
	FirstSeen time.Time
}

// Beginner starts transactions; *pgxpool.Pool satisfies it.
type Beginner interface {
	Begin(ctx context.Context) (pgx.Tx, error)
}

// Store writes what CI reports and answers where CI's commit range starts.
type Store struct {
	pool Beginner
	now  func() time.Time
}

// NewStore returns a Store over the Postgres pool.
func NewStore(pool Beginner) *Store { return &Store{pool: pool, now: time.Now} }

// Validate checks and normalises in: a version of 1 to 128 characters,
// commits within the limits, each with a sha and files with a path and a
// change of A, M, D or R.
func Validate(in *Input) error {
	in.Version = strings.TrimSpace(in.Version)
	switch {
	case in.Version == "":
		return invalid("version is required")
	case len(in.Version) > MaxVersionChars:
		return invalid("version must be at most %d characters", MaxVersionChars)
	}
	in.Environment = strings.TrimSpace(in.Environment)
	in.Commit, in.PreviousCommit = strings.TrimSpace(in.Commit), strings.TrimSpace(in.PreviousCommit)
	if len(in.Commit) > MaxCommitChars || len(in.PreviousCommit) > MaxCommitChars {
		return invalid("commit and previous_commit must be at most %d characters", MaxCommitChars)
	}
	in.URL = strings.TrimSpace(in.URL)
	if len(in.URL) > MaxURLChars {
		return invalid("url must be at most %d characters", MaxURLChars)
	}
	if len(in.Commits) > MaxCommits {
		return invalid("at most %d commits per call (got %d); send the rest in another call", MaxCommits, len(in.Commits))
	}
	seen := map[string]bool{}
	for i := range in.Commits {
		c := &in.Commits[i]
		c.SHA = strings.TrimSpace(c.SHA)
		if n := len(c.SHA); n < 4 || n > MaxCommitChars {
			return invalid("commits[%d].sha must be 4 to %d characters", i, MaxCommitChars)
		}
		if seen[c.SHA] {
			return invalid("commits[%d].sha %s is listed twice", i, c.SHA)
		}
		seen[c.SHA] = true
		if len(c.Files) > MaxFilesPerCommit {
			return invalid("commits[%d] has %d files; at most %d per commit", i, len(c.Files), MaxFilesPerCommit)
		}
		for j := range c.Files {
			f := &c.Files[j]
			f.Path, f.Change = strings.TrimSpace(f.Path), strings.ToUpper(strings.TrimSpace(f.Change))
			if f.Path == "" || len(f.Path) > maxPathChars {
				return invalid("commits[%d].files[%d].path must be 1 to %d characters", i, j, maxPathChars)
			}
			if f.Change == "" {
				f.Change = "M"
			}
			if !strings.Contains("AMDR", f.Change) || len(f.Change) != 1 {
				return invalid("commits[%d].files[%d].change must be A, M, D or R", i, j)
			}
		}
		c.Repository = cut(c.Repository, maxRepoChars)
		c.Message = cut(c.Message, maxMessageChars)
		c.AuthorName = cut(c.AuthorName, maxAuthorChars)
		c.AuthorEmail = cut(c.AuthorEmail, maxAuthorChars)
	}
	if in.Commit == "" && len(in.Commits) > 0 {
		in.Commit = in.Commits[0].SHA // the head comes first
	}
	return nil
}

// cut trims s and cuts it to n bytes on a rune boundary.
func cut(s string, n int) string {
	s = strings.ToValidUTF8(strings.TrimSpace(s), "�")
	if len(s) <= n {
		return s
	}
	for n > 0 && !isRuneStart(s[n]) {
		n--
	}
	return s[:n]
}

func isRuneStart(b byte) bool { return b&0xC0 != 0x80 }

// Record creates or updates the release in projectID, adds its commits and,
// with an environment, records the deploy there; one transaction. in must
// have passed Validate.
func (s *Store) Record(ctx context.Context, projectID uuid.UUID, in Input) (Recorded, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Recorded{}, fmt.Errorf("releases: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := db.New(tx)
	now := s.now().UTC()
	seen := now
	if !in.DeployedAt.IsZero() && in.DeployedAt.Before(now) {
		seen = in.DeployedAt.UTC()
	}
	var app *uuid.UUID
	if in.AppID != uuid.Nil {
		a := in.AppID
		app = &a
	}
	p := ParseColumns(in.Version)
	row, err := q.UpsertAPIRelease(ctx, db.UpsertAPIReleaseParams{
		ProjectID: projectID, AppID: app, Version: in.Version,
		SemverMajor: p.Major, SemverMinor: p.Minor, SemverPatch: p.Patch, SemverPrerelease: p.Prerelease, SemverBuild: p.Build,
		Commit: in.Commit, PreviousCommit: in.PreviousCommit, Url: in.URL, SeenAt: seen,
	})
	if err != nil {
		return Recorded{}, fmt.Errorf("releases: upsert: %w", err)
	}
	for i, c := range in.Commits {
		files := c.Files
		if files == nil {
			files = []File{}
		}
		raw, err := json.Marshal(files)
		if err != nil {
			return Recorded{}, fmt.Errorf("releases: files: %w", err)
		}
		if err := q.UpsertReleaseCommit(ctx, db.UpsertReleaseCommitParams{
			ReleaseID: row.ID, Sha: c.SHA, Position: int32(i), Repository: c.Repository, Message: c.Message,
			AuthorName: c.AuthorName, AuthorEmail: c.AuthorEmail, CommittedAt: c.CommittedAt, Files: raw,
		}); err != nil {
			return Recorded{}, fmt.Errorf("releases: commit %s: %w", c.SHA, err)
		}
	}
	count := row.CommitCount
	if len(in.Commits) > 0 {
		if count, err = q.RefreshReleaseCommitCount(ctx, row.ID); err != nil {
			return Recorded{}, fmt.Errorf("releases: commit count: %w", err)
		}
	}
	if in.Environment != "" {
		deployed := in.DeployedAt.UTC()
		if deployed.IsZero() {
			deployed = now
		}
		if _, err := q.TouchRelease(ctx, db.TouchReleaseParams{
			ProjectID: projectID, AppID: app, Version: in.Version, Environment: in.Environment,
			SemverMajor: p.Major, SemverMinor: p.Minor, SemverPatch: p.Patch, SemverPrerelease: p.Prerelease, SemverBuild: p.Build,
			Commit: in.Commit, SeenAt: seen, DeployedAt: &deployed, Source: SourceAPI,
		}); err != nil {
			return Recorded{}, fmt.Errorf("releases: environment: %w", err)
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return Recorded{}, fmt.Errorf("releases: commit: %w", err)
	}
	return Recorded{ID: row.ID, Version: row.Version, Commit: row.Commit, CommitCount: int(count), Created: row.Created, FirstSeen: row.FirstSeen}, nil
}

// Latest returns the newest release of the app (uuid.Nil: the project-wide
// releases) with a known head commit, in the project's release ordering;
// environment, when set, keeps the releases seen or deployed there. false
// when there is none.
func (s *Store) Latest(ctx context.Context, projectID, appID uuid.UUID, environment string) (Head, bool, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Head{}, false, fmt.Errorf("releases: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := db.New(tx)
	ordering, err := q.GetProjectReleaseOrdering(ctx, projectID)
	if err != nil {
		return Head{}, false, fmt.Errorf("releases: ordering: %w", err)
	}
	var app *uuid.UUID
	if appID != uuid.Nil {
		app = &appID
	}
	rows, err := q.ListReleaseHeads(ctx, db.ListReleaseHeadsParams{ProjectID: projectID, AppID: app, Environment: strings.TrimSpace(environment)})
	if err != nil {
		return Head{}, false, fmt.Errorf("releases: heads: %w", err)
	}
	es := make([]Entry, len(rows))
	heads := make(map[uuid.UUID]Head, len(rows))
	for i, r := range rows {
		es[i] = NewEntry(r.ID, r.Version, r.FirstSeen)
		heads[r.ID] = Head{ID: r.ID, Version: r.Version, Commit: r.Commit, FirstSeen: r.FirstSeen}
	}
	e, ok := Latest(es, ordering)
	if !ok {
		return Head{}, false, nil
	}
	return heads[e.ID], true, nil
}
