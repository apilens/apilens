package incidents

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// The Cause and the Related issues of an Incident (ADR 0017): the Fingerprint
// Breakdown of the Incident's failing requests says which Issues explain it.
const (
	// CauseShare is the least share of the failures an Issue is behind to be
	// the Incident's Cause.
	CauseShare = 0.5
	// RelatedShare is the least share of the failures an Issue is behind to
	// be a Related issue.
	RelatedShare = 0.1
	// CauseEvery is how old the Cause may get before it is looked for again.
	CauseEvery = 5 * time.Minute
)

// TimelineCauseChanged is a person choosing another Cause.
const TimelineCauseChanged TimelineKind = "cause_changed"

// FingerprintShare is the part of an Incident's failures one Fingerprint is
// behind.
type FingerprintShare struct {
	Fingerprint string
	Failures    int64
	// Share is the fraction, 0 to 1, of all the failures.
	Share float64
	// Endpoints is how many endpoints the Fingerprint failed on.
	Endpoints int
}

// SplitCause divides the shares, largest first, into the Cause (the Issue
// behind at least CauseShare of the failures) and the Related issues (each
// behind RelatedShare up to CauseShare). With fixed, a Fingerprint a person
// chose or an earlier Cause kept, nothing else is the Cause and fixed is
// neither Cause nor Related.
func SplitCause(shares []FingerprintShare, fixed string) (cause *FingerprintShare, related []FingerprintShare) {
	for i, s := range shares {
		switch {
		case s.Fingerprint == fixed:
		case fixed == "" && cause == nil && s.Share >= CauseShare:
			cause = &shares[i]
		case s.Share >= RelatedShare:
			related = append(related, s)
		}
	}
	return cause, related
}

// CauseTitle is the generated title of an Incident with a Cause, for example
// "412 Insufficient disk space on backend · 4 endpoints".
func CauseTitle(issue, app string, endpoints int) string {
	t := issue + " on " + app
	if endpoints > 0 {
		t += " · " + plural(endpoints, "endpoint")
	}
	r := []rune(t)
	if len(r) > maxTitle {
		r = r[:maxTitle]
	}
	return string(r)
}

// CauseStore is the control-plane subset applying a Cause uses; a *db.Queries
// bound to a transaction satisfies it.
type CauseStore interface {
	LockIncidentCause(ctx context.Context, id uuid.UUID) (db.LockIncidentCauseRow, error)
	ListIssuesByFingerprints(ctx context.Context, arg db.ListIssuesByFingerprintsParams) ([]db.ListIssuesByFingerprintsRow, error)
	ListAppNames(ctx context.Context, arg db.ListAppNamesParams) ([]db.ListAppNamesRow, error)
	SetDetectedIncidentCause(ctx context.Context, arg db.SetDetectedIncidentCauseParams) error
	MarkIncidentCauseChecked(ctx context.Context, arg db.MarkIncidentCauseCheckedParams) error
	DeleteIncidentRelatedIssues(ctx context.Context, incidentID uuid.UUID) error
	AddIncidentRelatedIssue(ctx context.Context, arg db.AddIncidentRelatedIssueParams) error
	SetGeneratedIncidentTitle(ctx context.Context, arg db.SetGeneratedIncidentTitleParams) (db.Incident, error)
}

// ApplyCause records what the Fingerprint Breakdown found for an Incident, in
// one transaction: the Cause (unless a person chose one), the Related issues,
// and a title naming the Cause (unless a person edited the title). Only
// Fingerprints that have an Issue in the Incident's apps count. An Incident
// whose Breakdown has no Cause keeps the Cause it had.
func ApplyCause(ctx context.Context, s CauseStore, id uuid.UUID, shares []FingerprintShare, at time.Time) error {
	row, err := s.LockIncidentCause(ctx, id)
	if err != nil {
		return fmt.Errorf("incidents: lock cause: %w", err)
	}
	fps := make([]string, len(shares))
	for i, sh := range shares {
		fps[i] = sh.Fingerprint
	}
	issues, err := s.ListIssuesByFingerprints(ctx, db.ListIssuesByFingerprintsParams{ProjectID: row.ProjectID, Fingerprints: fps, AppIds: row.AppIds})
	if err != nil {
		return fmt.Errorf("incidents: list issues: %w", err)
	}
	titles := map[string]string{}
	for _, is := range issues {
		if _, ok := titles[is.Fingerprint]; !ok {
			titles[is.Fingerprint] = is.Title
		}
	}
	known := shares[:0:0]
	for _, sh := range shares {
		if _, ok := titles[sh.Fingerprint]; ok {
			known = append(known, sh)
		}
	}
	current := ""
	if row.CauseFingerprint != nil {
		current = *row.CauseFingerprint
	}
	var cause *FingerprintShare
	var related []FingerprintShare
	if row.CauseEdited {
		_, related = SplitCause(known, current)
	} else if cause, related = SplitCause(known, ""); cause == nil && current != "" {
		_, related = SplitCause(known, current)
	}
	if cause != nil {
		current = cause.Fingerprint
		if err := s.SetDetectedIncidentCause(ctx, db.SetDetectedIncidentCauseParams{ID: id, Fingerprint: cause.Fingerprint, Share: cause.Share, At: at}); err != nil {
			return fmt.Errorf("incidents: set cause: %w", err)
		}
	} else if err := s.MarkIncidentCauseChecked(ctx, db.MarkIncidentCauseCheckedParams{ID: id, At: at}); err != nil {
		return fmt.Errorf("incidents: mark cause checked: %w", err)
	}
	if err := s.DeleteIncidentRelatedIssues(ctx, id); err != nil {
		return fmt.Errorf("incidents: clear related issues: %w", err)
	}
	for _, r := range related {
		if err := s.AddIncidentRelatedIssue(ctx, db.AddIncidentRelatedIssueParams{IncidentID: id, Fingerprint: r.Fingerprint, Share: r.Share}); err != nil {
			return fmt.Errorf("incidents: add related issue: %w", err)
		}
	}
	return regenerateCauseTitle(ctx, s, id, row, current, known, titles)
}

// regenerateCauseTitle names the Cause in a generated title.
func regenerateCauseTitle(ctx context.Context, s CauseStore, id uuid.UUID, row db.LockIncidentCauseRow, cause string, shares []FingerprintShare, titles map[string]string) error {
	title, ok := titles[cause]
	if cause == "" || !ok {
		return nil
	}
	endpoints := 0
	if i := slices.IndexFunc(shares, func(sh FingerprintShare) bool { return sh.Fingerprint == cause }); i >= 0 {
		endpoints = shares[i].Endpoints
	}
	names, err := s.ListAppNames(ctx, db.ListAppNamesParams{ProjectID: row.ProjectID, Ids: row.AppIds})
	if err != nil || len(names) == 0 {
		return err
	}
	_, err = s.SetGeneratedIncidentTitle(ctx, db.SetGeneratedIncidentTitleParams{ID: id, Title: CauseTitle(title, names[0].Name, endpoints)})
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("incidents: cause title: %w", err)
	}
	return nil
}

// ChosenCause is the Issue a person picked as the Cause.
type ChosenCause struct {
	Fingerprint string
	Title       string
}

// ChooseStore is the control-plane subset ChooseCause uses.
type ChooseStore interface {
	SetChosenIncidentCause(ctx context.Context, arg db.SetChosenIncidentCauseParams) (db.Incident, error)
	AddIncidentRelatedIssue(ctx context.Context, arg db.AddIncidentRelatedIssueParams) error
	ListAppNames(ctx context.Context, arg db.ListAppNamesParams) ([]db.ListAppNamesRow, error)
	SetGeneratedIncidentTitle(ctx context.Context, arg db.SetGeneratedIncidentTitleParams) (db.Incident, error)
	AddIncidentTimelineEntry(ctx context.Context, arg db.AddIncidentTimelineEntryParams) (db.IncidentTimeline, error)
}

type causeChangedPayload struct {
	Fingerprint         string  `json:"fingerprint"`
	Title               string  `json:"title"`
	PreviousFingerprint *string `json:"previous_fingerprint"`
}

// ChooseCause makes the Issue the Cause by a person's choice: no refresh
// replaces it, the Timeline records who chose, and the Cause it replaces
// becomes a Related issue. Run it in one transaction with inc locked.
func ChooseCause(ctx context.Context, s ChooseStore, inc db.Incident, by Actor, cause ChosenCause) (db.Incident, error) {
	if inc.CauseFingerprint != nil && *inc.CauseFingerprint == cause.Fingerprint && inc.CauseEdited {
		return inc, nil
	}
	now := time.Now().UTC()
	updated, err := s.SetChosenIncidentCause(ctx, db.SetChosenIncidentCauseParams{ID: inc.ID, Fingerprint: cause.Fingerprint, At: now})
	if err != nil {
		return db.Incident{}, fmt.Errorf("incidents: choose cause: %w", err)
	}
	if prev := inc.CauseFingerprint; prev != nil && *prev != cause.Fingerprint && inc.CauseShare != nil {
		if err := s.AddIncidentRelatedIssue(ctx, db.AddIncidentRelatedIssueParams{IncidentID: inc.ID, Fingerprint: *prev, Share: *inc.CauseShare}); err != nil {
			return db.Incident{}, fmt.Errorf("incidents: relate previous cause: %w", err)
		}
	}
	endpoints := 0
	if inc.EndpointCount != nil {
		endpoints = int(*inc.EndpointCount)
	}
	if names, err := s.ListAppNames(ctx, db.ListAppNamesParams{ProjectID: inc.ProjectID, Ids: inc.AppIds}); err != nil {
		return db.Incident{}, fmt.Errorf("incidents: app names: %w", err)
	} else if len(names) > 0 {
		if _, err := s.SetGeneratedIncidentTitle(ctx, db.SetGeneratedIncidentTitleParams{ID: inc.ID, Title: CauseTitle(cause.Title, names[0].Name, endpoints)}); err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return db.Incident{}, fmt.Errorf("incidents: cause title: %w", err)
		}
	}
	raw, err := json.Marshal(causeChangedPayload{Fingerprint: cause.Fingerprint, Title: cause.Title, PreviousFingerprint: inc.CauseFingerprint})
	if err != nil {
		return db.Incident{}, err
	}
	user := by.UserID
	if _, err := s.AddIncidentTimelineEntry(ctx, db.AddIncidentTimelineEntryParams{
		IncidentID: inc.ID, At: now, Kind: string(TimelineCauseChanged), ActorKind: string(ActorUser), ActorUserID: &user, ActorLabel: by.Label, Payload: raw,
	}); err != nil {
		return db.Incident{}, fmt.Errorf("incidents: timeline: %w", err)
	}
	return updated, nil
}
