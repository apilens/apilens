package privacy

import (
	"context"
	"errors"
	"fmt"
	"log/slog"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/identity/audit"
)

// ContentPolicy is whether the prompt and reply content of a project's LLM
// calls may be stored (plan P8.3, spec D9). SDKs capture content only when
// opted in; the ingest edge then stores it only when both switches allow it.
type ContentPolicy struct {
	// Project is the project's own switch (Project settings › Privacy).
	Project bool
	// Org is false when the organization never stores content, whatever
	// its projects say.
	Org bool
	// Epoch counts the switch-offs that reached the project.
	Epoch int64
}

// Stored reports whether the edge keeps content the SDKs send.
func (c ContentPolicy) Stored() bool { return c.Project && c.Org }

// ErrOrgNotFound: no active organization has the id.
var ErrOrgNotFound = errors.New("privacy: organization not found")

// WithKeyInvalidation makes content switch changes drop the affected keys
// from every verifier cache through invalidate (an apikeys.Invalidator), so
// the edge, which reads the switches with the key, applies them at once
// rather than within the key cache TTL. It returns s.
func (s *Service) WithKeyInvalidation(invalidate func(ctx context.Context, hash string) error) *Service {
	s.invalidate = invalidate
	return s
}

// WithContentPurge makes a switch-off delete the content already stored:
// purge enqueues, in the switch's transaction, the deletion of the projects'
// LLM content (purge.ContentArgs). It returns s.
func (s *Service) WithContentPurge(purge func(ctx context.Context, tx pgx.Tx, projects []uuid.UUID) error) *Service {
	s.purgeContent = purge
	return s
}

// Content returns the content switches of the project projectID.
func (s *Service) Content(ctx context.Context, projectID uuid.UUID) (ContentPolicy, error) {
	row, err := db.New(s.pool).GetLlmContentPolicy(ctx, projectID)
	if errors.Is(err, pgx.ErrNoRows) {
		return ContentPolicy{}, ErrNotFound
	}
	if err != nil {
		return ContentPolicy{}, fmt.Errorf("privacy: get content policy: %w", err)
	}
	return ContentPolicy{Project: row.ProjectStore, Org: row.OrgStore, Epoch: row.LlmContentEpoch}, nil
}

// SetProjectContent sets whether the project projectID stores LLM call
// content, on behalf of user, and records privacy_policy.updated when it
// changed. Turning it off also deletes the content already stored (with
// WithContentPurge).
func (s *Service) SetProjectContent(ctx context.Context, user, projectID uuid.UUID, store bool) (ContentPolicy, error) {
	var hashes []string
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ContentPolicy{}, fmt.Errorf("privacy: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := db.New(tx)
	p, err := q.LockActiveProject(ctx, projectID)
	if errors.Is(err, pgx.ErrNoRows) {
		return ContentPolicy{}, ErrNotFound
	}
	if err != nil {
		return ContentPolicy{}, fmt.Errorf("privacy: lock project: %w", err)
	}
	n, err := q.SetProjectLlmContent(ctx, db.SetProjectLlmContentParams{ID: p.ID, Store: store})
	if err != nil {
		return ContentPolicy{}, fmt.Errorf("privacy: set content: %w", err)
	}
	if n > 0 {
		if s.audit != nil {
			if err := s.audit.Record(audit.WithTx(ctx, tx), audit.Event{
				User: &user, Actor: &user, Kind: audit.PrivacyPolicyUpdated, Org: &p.OrgID, Project: &p.ID,
				Target:  audit.Target{Type: "project", ID: p.ID.String(), Label: p.Name},
				Changes: audit.Diff(map[string]any{"store_llm_content": !store}, map[string]any{"store_llm_content": store}),
			}); err != nil {
				return ContentPolicy{}, err
			}
		}
		if s.invalidate != nil {
			if hashes, err = q.ListProjectKeyHashes(ctx, p.ID); err != nil {
				return ContentPolicy{}, fmt.Errorf("privacy: list key hashes: %w", err)
			}
		}
		if !store && s.purgeContent != nil {
			if err := s.purgeContent(ctx, tx, []uuid.UUID{p.ID}); err != nil {
				return ContentPolicy{}, fmt.Errorf("privacy: enqueue content purge: %w", err)
			}
		}
	}
	row, err := q.GetLlmContentPolicy(ctx, p.ID)
	if err != nil {
		return ContentPolicy{}, fmt.Errorf("privacy: get content policy: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return ContentPolicy{}, fmt.Errorf("privacy: commit: %w", err)
	}
	s.invalidateKeys(ctx, hashes)
	return ContentPolicy{Project: row.ProjectStore, Org: row.OrgStore, Epoch: row.LlmContentEpoch}, nil
}

// OrgContent reports whether the organization orgID allows storing LLM call
// content (false: never store it, in any of its projects).
func (s *Service) OrgContent(ctx context.Context, orgID uuid.UUID) (bool, error) {
	row, err := db.New(s.pool).GetOrgLlmContent(ctx, orgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, ErrOrgNotFound
	}
	if err != nil {
		return false, fmt.Errorf("privacy: get org content: %w", err)
	}
	return row.StoreLlmContent, nil
}

// SetOrgContent sets whether the organization orgID allows storing LLM call
// content, on behalf of user, and records org.updated when it changed.
// Turning it off also deletes the content already stored in every project of
// the organization (with WithContentPurge).
func (s *Service) SetOrgContent(ctx context.Context, user, orgID uuid.UUID, store bool) (bool, error) {
	var hashes []string
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return false, fmt.Errorf("privacy: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := db.New(tx)
	org, err := q.GetOrgLlmContent(ctx, orgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, ErrOrgNotFound
	}
	if err != nil {
		return false, fmt.Errorf("privacy: get org content: %w", err)
	}
	n, err := q.SetOrgLlmContent(ctx, db.SetOrgLlmContentParams{ID: org.ID, Store: store})
	if err != nil {
		return false, fmt.Errorf("privacy: set org content: %w", err)
	}
	if n > 0 {
		if s.audit != nil {
			if err := s.audit.Record(audit.WithTx(ctx, tx), audit.Event{
				User: &user, Actor: &user, Kind: audit.OrgUpdated, Org: &org.ID,
				Target:  audit.Target{Type: "organization", ID: org.ID.String(), Label: org.Name},
				Changes: audit.Diff(map[string]any{"store_llm_content": !store}, map[string]any{"store_llm_content": store}),
			}); err != nil {
				return false, err
			}
		}
		if s.invalidate != nil {
			if hashes, err = q.ListOrgKeyHashes(ctx, org.ID); err != nil {
				return false, fmt.Errorf("privacy: list key hashes: %w", err)
			}
		}
		if !store {
			// Every project of the org, deleted ones too (a restore would bring their content back).
			ids, err := q.BumpOrgLlmContentEpoch(ctx, org.ID)
			if err != nil {
				return false, fmt.Errorf("privacy: record the switch-off on the projects: %w", err)
			}
			if s.purgeContent != nil && len(ids) > 0 {
				if err := s.purgeContent(ctx, tx, ids); err != nil {
					return false, fmt.Errorf("privacy: enqueue content purge: %w", err)
				}
			}
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return false, fmt.Errorf("privacy: commit: %w", err)
	}
	s.invalidateKeys(ctx, hashes)
	return store, nil
}

// invalidateKeys drops hashes from the verifier caches, after the commit so
// a verifier that reloads a key sees the change. A failed invalidation only
// delays the change to the key cache TTL.
func (s *Service) invalidateKeys(ctx context.Context, hashes []string) {
	for _, h := range hashes {
		if err := s.invalidate(ctx, h); err != nil {
			slog.WarnContext(ctx, "privacy: could not invalidate api keys after a content switch change", "error", err)
			return
		}
	}
}
