package github

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// DB is the part of a pool or transaction the store uses.
type DB interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

// Connection is a project's GitHub connection (repository_connections).
type Connection struct {
	ProjectID      uuid.UUID
	InstallationID int64
	Owner          string
	Repo           string
	ConnectedBy    *uuid.UUID
	CreatedAt      time.Time
}

// ErrNoConnection is a project without a GitHub connection.
var ErrNoConnection = errors.New("github: project not connected")

// GetConnection reads the project's GitHub connection; ErrNoConnection when
// it has none.
func GetConnection(ctx context.Context, q DB, project uuid.UUID) (Connection, error) {
	c := Connection{ProjectID: project}
	err := q.QueryRow(ctx, `SELECT installation_id, owner, repo, connected_by, created_at FROM repository_connections WHERE project_id = $1 AND provider = $2`,
		project, Provider).Scan(&c.InstallationID, &c.Owner, &c.Repo, &c.ConnectedBy, &c.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return Connection{}, ErrNoConnection
	}
	if err != nil {
		return Connection{}, fmt.Errorf("github: get connection: %w", err)
	}
	c.CreatedAt = c.CreatedAt.UTC()
	return c, nil
}

// SaveConnection creates or replaces the project's GitHub connection.
func SaveConnection(ctx context.Context, q DB, c Connection) (Connection, error) {
	err := q.QueryRow(ctx, `
		INSERT INTO repository_connections (project_id, provider, installation_id, owner, repo, connected_by)
		VALUES ($1, $2, $3, $4, $5, $6)
		ON CONFLICT (project_id, provider) DO UPDATE SET
			installation_id = EXCLUDED.installation_id, owner = EXCLUDED.owner, repo = EXCLUDED.repo,
			connected_by = EXCLUDED.connected_by, created_at = now()
		RETURNING created_at`, c.ProjectID, Provider, c.InstallationID, c.Owner, c.Repo, c.ConnectedBy).Scan(&c.CreatedAt)
	if err != nil {
		return Connection{}, fmt.Errorf("github: save connection: %w", err)
	}
	c.CreatedAt = c.CreatedAt.UTC()
	return c, nil
}

// DeleteConnection removes the project's GitHub connection; false when it had
// none.
func DeleteConnection(ctx context.Context, q DB, project uuid.UUID) (Connection, bool, error) {
	c := Connection{ProjectID: project}
	err := q.QueryRow(ctx, `DELETE FROM repository_connections WHERE project_id = $1 AND provider = $2 RETURNING installation_id, owner, repo`,
		project, Provider).Scan(&c.InstallationID, &c.Owner, &c.Repo)
	if errors.Is(err, pgx.ErrNoRows) {
		return Connection{}, false, nil
	}
	if err != nil {
		return Connection{}, false, fmt.Errorf("github: delete connection: %w", err)
	}
	return c, true, nil
}

// RepositoryOf is the owner and name of a project repository link on
// github.com (https://github.com/acme/shop); false for any other link.
// webURL is the GitHub origin the App lives on (https://github.com or an
// Enterprise Server).
func RepositoryOf(link *string, webURL string) (Repository, bool) {
	if link == nil || *link == "" {
		return Repository{}, false
	}
	u, err := url.Parse(*link)
	w, err2 := url.Parse(webURL)
	if err != nil || err2 != nil || !strings.EqualFold(u.Host, w.Host) {
		return Repository{}, false
	}
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return Repository{}, false
	}
	return Repository{Owner: parts[0], Name: strings.TrimSuffix(parts[1], ".git")}, true
}

// WebURL is the GitHub origin people install the App on.
func (a *App) WebURL() string { return a.web }

// CommitURL is the web URL of a commit of the connection's repository.
func (a *App) CommitURL(c Connection, sha string) string {
	return a.web + "/" + url.PathEscape(c.Owner) + "/" + url.PathEscape(c.Repo) + "/commit/" + url.PathEscape(sha)
}
