package github

import (
	"context"
	"errors"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/features/issues"
)

// Blamer blames lines in the repository a project connected; it is the
// issues upkeep's issues.Blamer.
type Blamer struct {
	app *App
	db  DB
}

// NewBlamer returns the Blamer of app over the Postgres pool.
func NewBlamer(app *App, db DB) *Blamer { return &Blamer{app: app, db: db} }

// Blame implements issues.Blamer: issues.ErrNoBlame when the project has no
// connection or GitHub has no such commit, file or line.
func (b *Blamer) Blame(ctx context.Context, project uuid.UUID, ref, path string, line int) (issues.BlamedCommit, error) {
	c, err := GetConnection(ctx, b.db, project)
	if errors.Is(err, ErrNoConnection) {
		return issues.BlamedCommit{}, issues.ErrNoBlame
	}
	if err != nil {
		return issues.BlamedCommit{}, err
	}
	got, err := b.app.Blame(ctx, c.InstallationID, c.Owner, c.Repo, ref, path, line)
	if errors.Is(err, ErrNotFound) {
		return issues.BlamedCommit{}, issues.ErrNoBlame
	}
	if err != nil {
		return issues.BlamedCommit{}, err
	}
	return issues.BlamedCommit{
		SHA: got.SHA, Repository: got.Repository, Message: got.Message, AuthorName: got.AuthorName, AuthorEmail: got.AuthorEmail, CommittedAt: got.CommittedAt,
	}, nil
}
