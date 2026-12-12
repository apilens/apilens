package alerts

import (
	"encoding/json"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/incidents"
)

// The notifications an Incident sends besides "resolved" (NotifyResolved):
// when it opens and when it reopens. A notification whose kind is one of
// these three (see Kind.IsIncident) is about an Incident, and the job's
// EventID is the Incident's id.
const (
	NotifyOpened   NotificationKind = "opened"
	NotifyReopened NotificationKind = "reopened"
	// NotifySeverityRaised announces that an Incident's Severity rose.
	NotifySeverityRaised NotificationKind = "severity_raised"
)

// IsIncident reports whether the kind announces an Incident transition.
func (k NotificationKind) IsIncident() bool {
	return k == NotifyOpened || k == NotifyReopened || k == NotifySeverityRaised
}

// IncidentDetails is what a notification says about an Incident.
type IncidentDetails struct {
	Ref      int32
	Title    string
	State    string // open, or resolved for a resolved notification
	Severity string
	Apps     []IncidentApp
	// UpdatedAt is when the Incident last changed.
	UpdatedAt time.Time
	// AsOf is when the notified transition happened; an unresolved
	// Incident's duration runs to it.
	AsOf   time.Time
	Alerts []IncidentAlert
	// Impact is the Incident's cached Impact summary; nil until computed.
	Impact *incidents.ImpactSummary
	// Breakdowns are what the Incident's failures are over-represented in;
	// nil until computed.
	Breakdowns *incidents.Breakdowns
	// Diagnosis is the Diagnosis the opened notification (its first) or the
	// resolved one (its frozen) carries; nil for any other, or when none
	// was captured in time.
	Diagnosis *incidents.Diagnosis
}

// IncidentApp is an app an Incident covers.
type IncidentApp struct {
	ID   uuid.UUID
	Name string
}

// IncidentAlert is one of an Incident's Alerts.
type IncidentAlert struct {
	ID         uuid.UUID
	SourceKind incidents.SourceKind
	SourceID   *uuid.UUID // nil once the source is deleted
	SourceName string
	State      string
	Value      float64
	StartedAt  time.Time
	EndedAt    *time.Time
}

// IncidentNotificationFromRow builds the notification of kind (NotifyOpened,
// NotifyResolved or NotifyReopened) about the Incident in row at asOf. apps
// are the names of the Incident's apps and alerts its Alerts.
func IncidentNotificationFromRow(kind NotificationKind, row db.GetIncidentNotificationRow, apps []db.ListAppNamesRow,
	alerts []db.ListIncidentAlertsRow, asOf time.Time, uiURL string) Notification {
	state := "open"
	if kind == NotifyResolved {
		state = "resolved"
	}
	d := &IncidentDetails{
		Ref: row.Ref, Title: row.Title, State: state, Severity: row.Severity,
		UpdatedAt: row.UpdatedAt.UTC(), AsOf: asOf.UTC(),
	}
	if row.AffectedConsumers != nil && row.EndpointCount != nil && row.AnonymousShare != nil && row.PeakFailingShare != nil {
		d.Impact = &incidents.ImpactSummary{
			AffectedConsumers: int(*row.AffectedConsumers), AnonymousShare: *row.AnonymousShare,
			EndpointCount: int(*row.EndpointCount), PeakFailingShare: *row.PeakFailingShare,
		}
	}
	if row.Breakdowns != nil {
		var b incidents.Breakdowns
		if json.Unmarshal(row.Breakdowns, &b) == nil {
			d.Breakdowns = &b
		}
	}
	byID := map[uuid.UUID]string{}
	for _, a := range apps {
		byID[a.ID] = a.Name
	}
	for _, id := range row.AppIds {
		if name, ok := byID[id]; ok {
			d.Apps = append(d.Apps, IncidentApp{ID: id, Name: name})
		}
	}
	for _, a := range alerts {
		kind, id := incidents.SourceOf(a.Kind, a.RuleID, a.HealthCheckID, a.MonitorAppID)
		al := IncidentAlert{
			ID: a.ID, SourceKind: kind, SourceID: id, SourceName: a.SourceName,
			State: a.State, Value: a.Value, StartedAt: a.StartedAt.UTC(),
		}
		if a.EndedAt != nil {
			t := a.EndedAt.UTC()
			al.EndedAt = &t
		}
		d.Alerts = append(d.Alerts, al)
	}
	n := Notification{
		Kind: kind, EventID: row.ID, ProjectSlug: row.ProjectSlug, Environment: row.Environment,
		StartedAt: row.StartedAt.UTC(), URL: IncidentPageURL(uiURL, row.ProjectSlug, row.Ref), Incident: d,
	}
	if kind == NotifyResolved && row.ResolvedAt != nil {
		t := row.ResolvedAt.UTC()
		n.EndedAt = &t
	}
	return n
}

// IncidentPageURL is the UI page of an Incident.
func IncidentPageURL(uiURL, projectSlug string, ref int32) string {
	return strings.TrimSuffix(uiURL, "/") + "/project/" + url.PathEscape(projectSlug) + "/incidents/" + strconv.Itoa(int(ref))
}

func (n Notification) incidentReference() string { return incidents.Reference(n.Incident.Ref) }

// incidentEvent is what happened to the Incident, for people.
func (n Notification) incidentEvent() string {
	switch n.Kind {
	case NotifyResolved:
		return "resolved"
	case NotifyReopened:
		return "reopened"
	case NotifySeverityRaised:
		return "severity raised"
	}
	return "opened"
}

func (n Notification) incidentApps() string {
	names := make([]string, len(n.Incident.Apps))
	for i, a := range n.Incident.Apps {
		names[i] = a.Name
	}
	return strings.Join(names, ", ")
}

// incidentDuration is how long the Incident ran: to its resolution, or for
// an unresolved one to the notified transition.
func (n Notification) incidentDuration() string {
	end := n.Incident.AsOf
	if n.EndedAt != nil {
		end = *n.EndedAt
	}
	return formatDuration(max(end.Sub(n.StartedAt), 0).Truncate(time.Second))
}

// incidentImpactLine is the Impact line, or empty before the Impact is
// computed.
func (n Notification) incidentImpactLine() string {
	if n.Incident.Impact == nil {
		return ""
	}
	return n.Incident.Impact.Line()
}

// incidentBreakdownLine is the most over-represented value of the Incident's
// failures, or empty when none stands out.
func (n Notification) incidentBreakdownLine() string {
	if n.Incident.Breakdowns == nil {
		return ""
	}
	return n.Incident.Breakdowns.Top()
}

// incidentThrottled names the Consumers a 429 burst throttled.
func (n Notification) incidentThrottled() []string {
	if n.Incident.Breakdowns == nil {
		return nil
	}
	return n.Incident.Breakdowns.Throttled()
}

func (n Notification) incidentTitle() string {
	return n.incidentReference() + " " + n.incidentEvent() + ": " + n.Incident.Title
}

func (n Notification) incidentSummary() string {
	lead := fmt.Sprintf("%s severity in %s", capitalize(n.Incident.Severity), n.Environment)
	if apps := n.incidentApps(); apps != "" {
		lead += " on " + apps
	}
	if n.Kind == NotifyResolved {
		return fmt.Sprintf("%s. It lasted %s.", lead, n.incidentDuration())
	}
	if n.Kind == NotifyReopened {
		return fmt.Sprintf("%s. It reopened after it had resolved and has run for %s.", lead, n.incidentDuration())
	}
	return fmt.Sprintf("%s. It has been open for %s.", lead, n.incidentDuration())
}

func (n Notification) incidentFacts() []fact {
	f := []fact{
		{"Severity", capitalize(n.Incident.Severity)},
		{"State", capitalize(n.Incident.State)},
		{"Environment", n.Environment},
	}
	if apps := n.incidentApps(); apps != "" {
		f = append(f, fact{"Apps", apps})
	}
	if line := n.incidentImpactLine(); line != "" {
		f = append(f, fact{"Impact", line})
	}
	if line := n.incidentBreakdownLine(); line != "" {
		f = append(f, fact{"Biggest change", line})
	}
	if names := n.incidentThrottled(); len(names) > 0 {
		f = append(f, fact{"Throttled consumers", strings.Join(names, ", ")})
	}
	if lines := n.Incident.Diagnosis.Lines(); len(lines) > 0 {
		f = append(f, fact{"Diagnosis", strings.Join(lines, "\n")})
	}
	f = append(f, fact{"Duration", n.incidentDuration()}, fact{"Started", n.StartedAt.Format(time.RFC1123)})
	if n.EndedAt != nil {
		f = append(f, fact{"Resolved", n.EndedAt.Format(time.RFC1123)})
	}
	return f
}

func (n Notification) incidentEmailData() map[string]any {
	d := map[string]any{
		"reference":   n.incidentReference(),
		"event":       n.incidentEvent(),
		"title":       n.Incident.Title,
		"severity":    capitalize(n.Incident.Severity),
		"state":       capitalize(n.Incident.State),
		"environment": n.Environment,
		"apps":        n.incidentApps(),
		"duration":    n.incidentDuration(),
		"impact":      n.incidentImpactLine(),
		"breakdown":   n.incidentBreakdownLine(),
		"throttled":   strings.Join(n.incidentThrottled(), ", "),
		"started_at":  n.StartedAt.Format(time.RFC3339),
		"project":     n.ProjectSlug,
		"ref":         strconv.Itoa(int(n.Incident.Ref)),
		"ended_at":    "",
	}
	if n.EndedAt != nil {
		d["ended_at"] = n.EndedAt.Format(time.RFC3339)
	}
	if lines := n.Incident.Diagnosis.Lines(); len(lines) > 0 {
		d["diagnosis"] = lines
	}
	return d
}

// WebhookIncident is the JSON body of an Incident's webhook delivery.
type WebhookIncident struct {
	// Type is incident.opened, incident.updated (the Incident reopened or its Severity rose) or
	// incident.resolved.
	Type     string          `json:"type"`
	Incident webhookIncident `json:"incident"`
	Alerts   []webhookAlert  `json:"alerts"`
	// Project is the project's slug.
	Project string `json:"project"`
}

type webhookIncident struct {
	ID          uuid.UUID    `json:"id"`
	Reference   string       `json:"reference"`
	Title       string       `json:"title"`
	State       string       `json:"state"`
	Severity    string       `json:"severity"`
	Environment string       `json:"environment"`
	Apps        []webhookApp `json:"apps"`
	StartedAt   time.Time    `json:"started_at"`
	ResolvedAt  *time.Time   `json:"resolved_at"`
	UpdatedAt   time.Time    `json:"updated_at"`
	// Impact is the cached Impact summary; null until it is computed.
	Impact *webhookImpact `json:"impact"`
	// Breakdown is the most over-represented value of the failures and, for a
	// 429 burst, the throttled Consumers; absent until computed.
	Breakdown *webhookBreakdown `json:"breakdown,omitempty"`
	// Diagnosis is where to look: set on opened (the first Diagnosis) and
	// resolved (the frozen one), absent otherwise.
	Diagnosis *incidents.Diagnosis `json:"diagnosis,omitempty"`
	URL       string               `json:"url"`
}

type webhookImpact struct {
	AffectedConsumers int     `json:"affected_consumers"`
	AnonymousShare    float64 `json:"anonymous_share"`
	EndpointCount     int     `json:"endpoint_count"`
	PeakFailingShare  float64 `json:"peak_failing_share"`
}

type webhookBreakdown struct {
	Top       string   `json:"top,omitempty"`
	Throttled []string `json:"throttled,omitempty"`
}

type webhookApp struct {
	ID   uuid.UUID `json:"id"`
	Name string    `json:"name"`
}

type webhookAlert struct {
	ID        uuid.UUID   `json:"id"`
	Source    alertSource `json:"source"`
	State     string      `json:"state"`
	Value     float64     `json:"value"`
	StartedAt time.Time   `json:"started_at"`
	EndedAt   *time.Time  `json:"ended_at"`
}

type alertSource struct {
	Kind incidents.SourceKind `json:"kind"`
	ID   *uuid.UUID           `json:"id"`
	Name string               `json:"name"`
}

func (n Notification) incidentWebhookType() string {
	switch n.Kind {
	case NotifyResolved:
		return "incident.resolved"
	case NotifyReopened, NotifySeverityRaised:
		return "incident.updated"
	}
	return "incident.opened"
}

func (n Notification) incidentWebhookPayload() ([]byte, error) {
	inc := n.Incident
	ev := WebhookIncident{
		Type: n.incidentWebhookType(), Project: n.ProjectSlug,
		Incident: webhookIncident{
			ID: n.EventID, Reference: n.incidentReference(), Title: inc.Title, State: inc.State, Severity: inc.Severity,
			Environment: n.Environment, Apps: make([]webhookApp, 0, len(inc.Apps)), StartedAt: n.StartedAt,
			ResolvedAt: n.EndedAt, UpdatedAt: inc.UpdatedAt, URL: n.URL,
		},
		Alerts: make([]webhookAlert, 0, len(inc.Alerts)),
	}
	if s := inc.Impact; s != nil {
		ev.Incident.Impact = &webhookImpact{
			AffectedConsumers: s.AffectedConsumers, AnonymousShare: s.AnonymousShare,
			EndpointCount: s.EndpointCount, PeakFailingShare: s.PeakFailingShare,
		}
	}
	if top, throttled := n.incidentBreakdownLine(), n.incidentThrottled(); top != "" || len(throttled) > 0 {
		ev.Incident.Breakdown = &webhookBreakdown{Top: top, Throttled: throttled}
	}
	ev.Incident.Diagnosis = inc.Diagnosis
	for _, a := range inc.Apps {
		ev.Incident.Apps = append(ev.Incident.Apps, webhookApp{ID: a.ID, Name: a.Name})
	}
	for _, a := range inc.Alerts {
		ev.Alerts = append(ev.Alerts, webhookAlert{
			ID: a.ID, Source: alertSource{Kind: a.SourceKind, ID: a.SourceID, Name: a.SourceName},
			State: a.State, Value: a.Value, StartedAt: a.StartedAt, EndedAt: a.EndedAt,
		})
	}
	return marshalJSON(ev)
}

func capitalize(s string) string {
	if s == "" {
		return s
	}
	return strings.ToUpper(s[:1]) + s[1:]
}
