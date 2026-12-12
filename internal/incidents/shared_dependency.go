package incidents

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// SharedDependency is the combined harm of the Incidents that share a failing
// Dependency (ADR 0020).
type SharedDependency struct {
	Host      string           `json:"host" required:"true" doc:"The normalised host of the shared Dependency."`
	Incidents int              `json:"incidents" required:"true" doc:"How many Incidents share it, this one included."`
	Consumers int              `json:"consumers" required:"true" doc:"The identified Consumers affected across those Incidents, each counted once."`
	Anonymous AnonymousTraffic `json:"anonymous" required:"true" doc:"The anonymous traffic across those Incidents, one bucket however many Incidents it falls in."`
}

type sharedPeer struct {
	LinkedIncident
	Impact Impact
}

// sharedPeers lists the Incidents that share the caller's Dependency Origin
// with their Impact. An open caller looks for them among the overlapping
// Incidents of its project and environment; a resolved caller keeps the peers
// it has linked.
func (c *Capturer) sharedPeers(ctx context.Context, inc dueEvidence, host string, to time.Time) ([]sharedPeer, error) {
	if inc.ResolvedAt == nil && host == "" {
		return nil, nil
	}
	const columns = `o.id, o.project_id, o.environment, o.app_ids, o.started_at, o.resolved_at, o.ref, o.title, o.state, COALESCE((SELECT a.name FROM apps a WHERE a.id = o.app_ids[1]), '')`
	var rows pgx.Rows
	var err error
	if inc.ResolvedAt != nil {
		rows, err = c.pool.Query(ctx, `SELECT `+columns+` FROM incident_links l
			JOIN incidents o ON o.id = CASE WHEN l.incident_id = $1 THEN l.related_incident_id ELSE l.incident_id END
			WHERE l.kind = $2 AND (l.incident_id = $1 OR l.related_incident_id = $1) ORDER BY l.id`, inc.ID, LinkSharedDependency)
	} else {
		rows, err = c.pool.Query(ctx, `SELECT `+columns+` FROM incidents o
			WHERE o.project_id = $1 AND o.environment = $2 AND o.id <> $3 AND cardinality(o.app_ids) > 0
			  AND o.started_at <= $4 AND COALESCE(o.resolved_at, 'infinity') >= $5
			ORDER BY o.started_at, o.id`, inc.ProjectID, inc.Environment, inc.ID, to, inc.StartedAt)
	}
	if err != nil {
		return nil, fmt.Errorf("incidents: list shared dependency candidates: %w", err)
	}
	type candidate struct {
		due    dueEvidence
		linked LinkedIncident
	}
	var candidates []candidate
	for rows.Next() {
		var cd candidate
		cd.linked = LinkedIncident{Kind: LinkSharedDependency, Direction: LinkPeer}
		if err := rows.Scan(&cd.due.ID, &cd.due.ProjectID, &cd.due.Environment, &cd.due.AppIDs, &cd.due.StartedAt, &cd.due.ResolvedAt,
			&cd.linked.Ref, &cd.linked.Title, &cd.linked.State, &cd.linked.App); err != nil {
			rows.Close()
			return nil, fmt.Errorf("incidents: scan shared dependency candidate: %w", err)
		}
		cd.linked.ID, cd.linked.Reference = cd.due.ID, Reference(cd.linked.Ref)
		candidates = append(candidates, cd)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("incidents: list shared dependency candidates: %w", err)
	}

	var peers []sharedPeer
	for _, cd := range candidates {
		end := to
		if cd.due.ResolvedAt != nil && cd.due.ResolvedAt.Before(end) {
			end = cd.due.ResolvedAt.UTC()
		}
		failure, err := FailureForIncident(ctx, db.New(c.pool), cd.due.ID, cd.due.ProjectID, cd.due.AppIDs)
		if err != nil {
			return nil, err
		}
		scope := Scope{ProjectID: cd.due.ProjectID, Environment: cd.due.Environment, AppIDs: cd.due.AppIDs, From: cd.due.StartedAt, To: end, Failure: failure}
		if inc.ResolvedAt == nil {
			walk, err := c.walkOrigin(ctx, cd.due, scope)
			if err != nil {
				return nil, err
			}
			if !walk.Verdict.Found || walk.Ref().Host != host {
				continue
			}
		}
		impact, err := c.reader.Compute(ctx, scope)
		if err != nil {
			return nil, err
		}
		peers = append(peers, sharedPeer{LinkedIncident: cd.linked, Impact: impact})
	}
	return peers, nil
}

// combineImpact adds the Impact of the caller and its peers: each Consumer
// once, and the anonymous traffic as the one bucket it is.
func combineImpact(host string, own Impact, peers []sharedPeer) *SharedDependency {
	if len(peers) == 0 {
		return nil
	}
	seen := map[string]bool{}
	var anonymous AnonymousTraffic
	var failures int64
	for _, i := range append([]Impact{own}, peerImpacts(peers)...) {
		for _, c := range i.Consumers {
			seen[c.ID] = true
			failures += c.Failures
		}
		anonymous.Requests += i.Anonymous.Requests
		anonymous.Failures += i.Anonymous.Failures
		failures += i.Anonymous.Failures
	}
	if failures > 0 {
		anonymous.Share = float64(anonymous.Failures) / float64(failures)
	}
	return &SharedDependency{Host: host, Incidents: 1 + len(peers), Consumers: len(seen), Anonymous: anonymous}
}

func peerImpacts(peers []sharedPeer) []Impact {
	out := make([]Impact, len(peers))
	for i, p := range peers {
		out[i] = p.Impact
	}
	return out
}

// syncSharedLinks makes the caller's shared_dependency links the peers', one
// row per pair. It does nothing for a resolved caller.
func (c *Capturer) syncSharedLinks(ctx context.Context, inc dueEvidence, peers []sharedPeer) error {
	if inc.ResolvedAt != nil {
		return nil
	}
	keep := make([]uuid.UUID, len(peers))
	for i, p := range peers {
		keep[i] = p.ID
	}
	return pgx.BeginFunc(ctx, c.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `DELETE FROM incident_links WHERE kind = $1 AND (incident_id = $2 AND NOT related_incident_id = ANY($3) OR related_incident_id = $2 AND NOT incident_id = ANY($3))`,
			LinkSharedDependency, inc.ID, keep); err != nil {
			return fmt.Errorf("incidents: unlink shared dependency: %w", err)
		}
		for _, p := range peers {
			a, b := inc.ID, p.ID
			if strings.Compare(a.String(), b.String()) > 0 {
				a, b = b, a
			}
			if _, err := tx.Exec(ctx, `INSERT INTO incident_links (kind, incident_id, related_incident_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, LinkSharedDependency, a, b); err != nil {
				return fmt.Errorf("incidents: link shared dependency: %w", err)
			}
		}
		return nil
	})
}
