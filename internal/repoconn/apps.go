package repoconn

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/identity/audit"
)

// App is an active app, the project it belongs to and the repository it
// picked from its organization's Repository connection.
type App struct {
	ID          uuid.UUID
	Slug        string
	ProjectID   uuid.UUID
	ProjectSlug string
	OrgID       uuid.UUID
	// Repository is the picked repository ("owner/name"); "" when none.
	Repository string
}

// AppByID returns the active app (of an active project) with the id.
func (s *Service) AppByID(ctx context.Context, id uuid.UUID) (App, error) {
	var a App
	err := s.pool.QueryRow(ctx, `SELECT a.id, a.slug, a.project_id, p.slug, p.org_id, COALESCE(a.connected_repository, '')
		FROM apps a JOIN projects p ON p.id = a.project_id
		WHERE a.id = $1 AND a.deleted_at IS NULL AND p.deleted_at IS NULL`, id).
		Scan(&a.ID, &a.Slug, &a.ProjectID, &a.ProjectSlug, &a.OrgID, &a.Repository)
	if errors.Is(err, pgx.ErrNoRows) {
		return App{}, ErrUnknownApp
	}
	if err != nil {
		return App{}, fmt.Errorf("repoconn: get app: %w", err)
	}
	return a, nil
}

// SelectRepository sets the repository (a full name such as "acme/shop")
// the app's source links point at, from the repositories its organization's
// connection grants; "" returns the app to its own or the project's
// repository.
func (s *Service) SelectRepository(ctx context.Context, actor uuid.UUID, app App, fullName string) error {
	if fullName != "" {
		repos, err := s.Repositories(ctx, app.OrgID)
		if err != nil {
			return err
		}
		if !slices.ContainsFunc(repos, func(r Repository) bool { return r.FullName == fullName }) {
			return ErrRepositoryNotConnected
		}
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("repoconn: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var previous string
	err = tx.QueryRow(ctx, `SELECT COALESCE(connected_repository, '') FROM apps WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, app.ID).Scan(&previous)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrUnknownApp
	}
	if err != nil {
		return fmt.Errorf("repoconn: lock app: %w", err)
	}
	var next *string
	if fullName != "" {
		next = &fullName
	}
	if _, err := tx.Exec(ctx, `UPDATE apps SET connected_repository = $2 WHERE id = $1`, app.ID, next); err != nil {
		return fmt.Errorf("repoconn: select repository: %w", err)
	}
	if changes := audit.Diff(map[string]any{"connected_repository": previous}, map[string]any{"connected_repository": fullName}); changes != nil && previous != fullName {
		if err := s.audit.Record(audit.WithTx(ctx, tx), audit.Event{
			User: &actor, Actor: &actor, Org: &app.OrgID, Project: &app.ProjectID, Kind: audit.AppSettingsUpdated,
			Target:  audit.Target{Type: "app", ID: app.ID.String(), Label: app.Slug},
			Changes: changes,
		}); err != nil {
			return err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("repoconn: commit: %w", err)
	}
	return nil
}
