package incidents

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// Incident links (ADR 0020): Incidents of different apps stay separate and
// point at each other instead of merging.

// LinkKind is why two Incidents are linked.
type LinkKind string

// The kinds of link.
const (
	// LinkOrigin: the caller's Origin is the other Incident's app.
	LinkOrigin LinkKind = "origin"
	// LinkSharedDependency: both Incidents share a failing Dependency.
	LinkSharedDependency LinkKind = "shared_dependency"
)

// The Timeline entries an origin link writes on both Incidents.
const (
	TimelineOriginLinked   TimelineKind = "origin_linked"
	TimelineOriginUnlinked TimelineKind = "origin_unlinked"
)

// LinkDirection is how a linked Incident relates to the one asked about.
type LinkDirection string

// The directions of a link.
const (
	// LinkToOrigin: the linked Incident is this Incident's likely origin.
	LinkToOrigin LinkDirection = "origin"
	// LinkAffects: this Incident is the linked Incident's likely origin.
	LinkAffects LinkDirection = "affects"
	// LinkPeer: the two are equals (shared dependency).
	LinkPeer LinkDirection = "peer"
)

// LinkedIncident is the other end of an Incident link.
type LinkedIncident struct {
	ID        uuid.UUID     `json:"id" required:"true" format:"uuid"`
	Ref       int32         `json:"ref" required:"true"`
	Reference string        `json:"reference" required:"true" example:"INC-42"`
	Title     string        `json:"title" required:"true"`
	State     string        `json:"state" required:"true" enum:"open,acknowledged,resolved" doc:"The linked Incident's state when read."`
	App       string        `json:"app" required:"true" doc:"The linked Incident's first app."`
	Kind      LinkKind      `json:"kind" required:"true" enum:"origin,shared_dependency"`
	Direction LinkDirection `json:"direction" required:"true" enum:"origin,affects,peer" doc:"origin: the linked Incident is this one's likely origin. affects: this Incident is the linked one's likely origin. peer: they share a Dependency."`
}

// LoadLinks lists the links of an Incident in both directions, oldest first.
func LoadLinks(ctx context.Context, q db.DBTX, id uuid.UUID) ([]LinkedIncident, error) {
	rows, err := q.Query(ctx, `
		SELECT o.id, o.ref, o.title, o.state, COALESCE((SELECT a.name FROM apps a WHERE a.id = o.app_ids[1]), ''), l.kind, l.incident_id = $1
		FROM incident_links l
		JOIN incidents o ON o.id = CASE WHEN l.incident_id = $1 THEN l.related_incident_id ELSE l.incident_id END
		WHERE l.incident_id = $1 OR l.related_incident_id = $1
		ORDER BY l.id`, id)
	if err != nil {
		return nil, fmt.Errorf("incidents: list links: %w", err)
	}
	defer rows.Close()
	out := []LinkedIncident{}
	for rows.Next() {
		var l LinkedIncident
		var outgoing bool
		if err := rows.Scan(&l.ID, &l.Ref, &l.Title, &l.State, &l.App, &l.Kind, &outgoing); err != nil {
			return nil, fmt.Errorf("incidents: scan link: %w", err)
		}
		l.Reference = Reference(l.Ref)
		switch {
		case l.Kind == LinkSharedDependency:
			l.Direction = LinkPeer
		case outgoing:
			l.Direction = LinkToOrigin
		default:
			l.Direction = LinkAffects
		}
		out = append(out, l)
	}
	return out, rows.Err()
}

// findOriginIncident looks for the open Incident of the Origin app in the
// caller's project and environment that started by the end of the caller's
// window. A resolved caller keeps the link it has: links are frozen.
func (c *Capturer) findOriginIncident(ctx context.Context, inc dueEvidence, app uuid.UUID, to time.Time) (*LinkedIncident, error) {
	const columns = `o.id, o.ref, o.title, o.state, COALESCE((SELECT a.name FROM apps a WHERE a.id = o.app_ids[1]), '')`
	var row pgx.Row
	if inc.ResolvedAt != nil {
		row = c.pool.QueryRow(ctx, `SELECT `+columns+` FROM incident_links l JOIN incidents o ON o.id = l.related_incident_id
			WHERE l.kind = $1 AND l.incident_id = $2 AND $3 = ANY(o.app_ids) ORDER BY l.id LIMIT 1`, LinkOrigin, inc.ID, app)
	} else {
		row = c.pool.QueryRow(ctx, `SELECT `+columns+` FROM incidents o
			WHERE o.project_id = $1 AND o.environment = $2 AND o.state <> 'resolved' AND $3 = ANY(o.app_ids) AND o.started_at <= $4 AND o.id <> $5
			ORDER BY o.started_at, o.id LIMIT 1`, inc.ProjectID, inc.Environment, app, to, inc.ID)
	}
	l := LinkedIncident{Kind: LinkOrigin, Direction: LinkToOrigin}
	err := row.Scan(&l.ID, &l.Ref, &l.Title, &l.State, &l.App)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("incidents: find origin incident: %w", err)
	}
	l.Reference = Reference(l.Ref)
	return &l, nil
}

// syncOriginLink makes the caller's origin link the target's, or none, and
// records each change on both Timelines. It does nothing for a resolved caller.
func (c *Capturer) syncOriginLink(ctx context.Context, inc dueEvidence, target *LinkedIncident) error {
	if inc.ResolvedAt != nil {
		return nil
	}
	return pgx.BeginFunc(ctx, c.pool, func(tx pgx.Tx) error {
		var keep uuid.UUID
		if target != nil {
			keep = target.ID
		}
		gone, err := tx.Query(ctx, `DELETE FROM incident_links WHERE kind = $1 AND incident_id = $2 AND related_incident_id <> $3 RETURNING related_incident_id`, LinkOrigin, inc.ID, keep)
		if err != nil {
			return fmt.Errorf("incidents: unlink: %w", err)
		}
		var unlinked []uuid.UUID
		for gone.Next() {
			var id uuid.UUID
			if err := gone.Scan(&id); err != nil {
				gone.Close()
				return err
			}
			unlinked = append(unlinked, id)
		}
		gone.Close()
		if err := gone.Err(); err != nil {
			return err
		}
		for _, id := range unlinked {
			if err := c.linkEntries(ctx, tx, inc.ID, id, TimelineOriginUnlinked); err != nil {
				return err
			}
		}
		if target == nil {
			return nil
		}
		tag, err := tx.Exec(ctx, `INSERT INTO incident_links (kind, incident_id, related_incident_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, LinkOrigin, inc.ID, target.ID)
		if err != nil {
			return fmt.Errorf("incidents: link: %w", err)
		}
		if tag.RowsAffected() == 0 {
			return nil
		}
		return c.linkEntries(ctx, tx, inc.ID, target.ID, TimelineOriginLinked)
	})
}

// linkEntries writes the Timeline entry of a link change on the caller and on
// its Origin, each naming the other.
func (c *Capturer) linkEntries(ctx context.Context, tx pgx.Tx, caller, origin uuid.UUID, kind TimelineKind) error {
	for _, e := range []struct{ on, other uuid.UUID }{{caller, origin}, {origin, caller}} {
		var ref int32
		var app string
		if err := tx.QueryRow(ctx, `SELECT ref, COALESCE((SELECT a.name FROM apps a WHERE a.id = i.app_ids[1]), '') FROM incidents i WHERE i.id = $1`, e.other).Scan(&ref, &app); err != nil {
			return fmt.Errorf("incidents: read linked incident: %w", err)
		}
		direction := LinkToOrigin
		if e.on == origin {
			direction = LinkAffects
		}
		payload, err := json.Marshal(map[string]any{"kind": LinkOrigin, "direction": direction, "incident_id": e.other, "reference": Reference(ref), "app": app})
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO incident_timeline (incident_id, at, kind, actor_kind, payload) VALUES ($1, $2, $3, $4, $5)`,
			e.on, c.now().UTC(), kind, ActorSystem, payload); err != nil {
			return fmt.Errorf("incidents: link timeline: %w", err)
		}
	}
	return nil
}
