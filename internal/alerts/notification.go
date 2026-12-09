package alerts

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/email"
)

// NotificationKind is what a notification announces.
type NotificationKind string

// The notifications an event sends: one when it triggers, one when it
// resolves.
const (
	NotifyTriggered NotificationKind = "triggered"
	NotifyResolved  NotificationKind = "resolved"
)

// Valid reports whether k is a known kind.
func (k NotificationKind) Valid() bool {
	return k == NotifyTriggered || k == NotifyResolved || k.IsIncident()
}

// Notification is what every channel says about an alert event. Value is
// the metric value that triggered the event, or for a resolved event the
// latest evaluated value (nil when the window had no data).
type Notification struct {
	Kind        NotificationKind
	EventID     uuid.UUID
	RuleID      uuid.UUID
	RuleName    string
	ProjectSlug string
	AppID       uuid.UUID
	AppName     string
	Environment string
	Metric      Metric
	Condition   Condition
	Threshold   float64
	WindowS     int32
	Value       *float64
	StartedAt   time.Time
	EndedAt     *time.Time
	// URL is the incident's page in the UI.
	URL string
	// Incident is set for an Incident notification (EventID is the
	// Incident's id; StartedAt and EndedAt are when it started and, once
	// resolved, resolved).
	Incident *IncidentDetails
}

// formatDuration formats a duration of whole seconds for people: "3
// minutes", "1 hour".
func formatDuration(d time.Duration) string { return FormatWindow(int32(d / time.Second)) }

// scope is the app and environment for people: "storefront (production)".
func (n Notification) scope() string { return n.AppName + " (" + n.Environment + ")" }

// IncidentURL is the UI page of an event.
func IncidentURL(uiURL, projectSlug string, event uuid.UUID) string {
	return strings.TrimSuffix(uiURL, "/") + "/" + url.PathEscape(projectSlug) + "/incidents?" +
		url.Values{"event": {event.String()}}.Encode()
}

// metricLabels are the metrics' display names.
var metricLabels = map[Metric]string{
	MetricTraffic:         "Traffic",
	MetricErrors:          "Errors (4xx + 5xx)",
	MetricErrorRate:       "Error rate (4xx + 5xx)",
	MetricServerErrors:    "Server errors (5xx)",
	MetricServerErrorRate: "Server error rate (5xx)",
	MetricClientErrors:    "Client errors (4xx)",
	MetricClientErrorRate: "Client error rate (4xx)",
	MetricP50:             "p50 response time",
	MetricP75:             "p75 response time",
	MetricP95:             "p95 response time",
	MetricApdex:           "Apdex",
	MetricUniqueConsumers: "Unique consumers",

	MetricCPUPctOfLimit:     "CPU (% of limit)",
	MetricMemoryPctOfLimit:  "Memory (% of limit)",
	MetricCPUThrottledRatio: "CPU throttling",
	MetricEventLoopP99:      "Event-loop delay p99",
	MetricGCPausePct:        "GC pause time",
	MetricOOMKills:          "OOM kills",
	MetricRestarts:          "Restarts",

	MetricAISpendUSD:        "AI spend",
	MetricAICallsPerRequest: "AI calls per request",
	MetricAIErrorRate:       "AI error rate",
	MetricAITTFTP95:         "AI time to first token p95",

	MetricDependencyP95:       "Dependency time per request p95",
	MetricDependencyErrorRate: "Dependency error rate",
	MetricDBTimePerRequest:    "DB time per request",
	MetricLogErrors:           "Error logs",
	MetricLogWarnings:         "Warning logs",
}

// Label is the metric's display name.
func (m Metric) Label() string {
	if l, ok := metricLabels[m]; ok {
		return l
	}
	return string(m)
}

// Symbol is the condition as a comparison sign.
func (c Condition) Symbol() string {
	switch c {
	case ConditionGT:
		return ">"
	case ConditionGTE:
		return "≥"
	case ConditionLT:
		return "<"
	case ConditionLTE:
		return "≤"
	}
	return string(c)
}

// FormatValue formats a value of metric m for people: error rates, CPU
// throttling and the resource percents as a percentage, response times,
// event-loop delay, time to first token and dependency time in ms, AI spend
// in dollars, Apdex with two decimals, counts as integers. nil is "no data".
func FormatValue(m Metric, v *float64) string {
	if v == nil {
		return "no data"
	}
	x := *v
	switch {
	case m.IsRate():
		return trimFloat(x*100, 2) + "%"
	case m.IsPercent():
		return trimFloat(x, 1) + "%"
	case m == MetricP50, m == MetricP75, m == MetricP95, m == MetricEventLoopP99, m == MetricAITTFTP95,
		m == MetricDependencyP95, m == MetricDBTimePerRequest:
		return trimFloat(x, 1) + " ms"
	case m == MetricAISpendUSD:
		return "$" + strconv.FormatFloat(x, 'f', 2, 64)
	case m == MetricAICallsPerRequest, m.IsLog():
		return strconv.FormatFloat(x, 'f', 0, 64)
	case m == MetricApdex:
		return strconv.FormatFloat(x, 'f', 2, 64)
	default:
		return trimFloat(x, 2)
	}
}

func trimFloat(x float64, prec int) string {
	if math.IsNaN(x) || math.IsInf(x, 0) {
		return strconv.FormatFloat(x, 'f', -1, 64)
	}
	s := strconv.FormatFloat(x, 'f', prec, 64)
	if strings.Contains(s, ".") {
		s = strings.TrimRight(strings.TrimRight(s, "0"), ".")
	}
	return s
}

// FormatWindow formats a window length: "90 seconds", "5 minutes", "1 hour".
func FormatWindow(s int32) string {
	plural := func(n int32, unit string) string {
		if n == 1 {
			return "1 " + unit
		}
		return fmt.Sprintf("%d %ss", n, unit)
	}
	switch {
	case s > 0 && s%3600 == 0:
		return plural(s/3600, "hour")
	case s > 0 && s%60 == 0:
		return plural(s/60, "minute")
	default:
		return plural(s, "second")
	}
}

// ValueText is the notification's value for people.
func (n Notification) ValueText() string { return FormatValue(n.Metric, n.Value) }

// ThresholdText is the rule's condition for people, for example "> 5%".
func (n Notification) ThresholdText() string {
	t := n.Threshold
	return n.Condition.Symbol() + " " + FormatValue(n.Metric, &t)
}

// Title is the one-line summary every channel leads with.
func (n Notification) Title() string {
	if n.Incident != nil {
		return n.incidentTitle()
	}
	if n.Kind == NotifyResolved {
		return "Resolved: " + n.RuleName
	}
	return "Triggered: " + n.RuleName
}

// Summary is one sentence on what happened.
func (n Notification) Summary() string {
	if n.Incident != nil {
		return n.incidentSummary()
	}
	scope := n.scope()
	window := FormatWindow(n.WindowS)
	if n.Kind == NotifyResolved {
		return fmt.Sprintf("%s on %s is no longer %s over the last %s.", n.Metric.Label(), scope, n.ThresholdText(), window)
	}
	return fmt.Sprintf("%s on %s is %s, %s over the last %s.", n.Metric.Label(), scope, n.ValueText(), n.ThresholdText(), window)
}

// fact is one labelled value of a notification.
type fact struct{ title, value string }

func (n Notification) facts() []fact {
	if n.Incident != nil {
		return n.incidentFacts()
	}
	valueTitle := "Value"
	if n.Kind == NotifyResolved {
		valueTitle = "Latest value"
	}
	f := []fact{
		{"App", n.AppName},
		{"Environment", n.Environment},
		{"Metric", n.Metric.Label()},
		{valueTitle, n.ValueText()},
		{"Threshold", n.ThresholdText()},
		{"Window", FormatWindow(n.WindowS)},
		{"Started", n.StartedAt.Format(time.RFC1123)},
	}
	if n.EndedAt != nil {
		f = append(f, fact{"Resolved", n.EndedAt.Format(time.RFC1123)})
	}
	return f
}

// EmailTemplate is the email.send template for the notification.
func (n Notification) EmailTemplate() string {
	if n.Incident != nil {
		return email.TemplateIncident
	}
	if n.Kind == NotifyResolved {
		return email.TemplateAlertResolved
	}
	return email.TemplateAlertTriggered
}

// EmailData is the email.send job data for the notification's template.
// The template builds the link from project and event, so the job carries
// no URL.
func (n Notification) EmailData() map[string]any {
	if n.Incident != nil {
		return n.incidentEmailData()
	}
	d := map[string]any{
		"rule":        n.RuleName,
		"app":         n.AppName,
		"environment": n.Environment,
		"metric":      n.Metric.Label(),
		"value":       n.ValueText(),
		"threshold":   n.ThresholdText(),
		"window":      FormatWindow(n.WindowS),
		"started_at":  n.StartedAt.Format(time.RFC3339),
		"project":     n.ProjectSlug,
		"event":       n.EventID.String(),
	}
	if n.Kind == NotifyResolved {
		ended := n.StartedAt
		if n.EndedAt != nil {
			ended = *n.EndedAt
		}
		d["ended_at"] = ended.Format(time.RFC3339)
	}
	return d
}

// SlackPayload is the Block Kit message posted to a Slack incoming webhook.
// text is the fallback shown in notifications.
func (n Notification) SlackPayload() ([]byte, error) {
	emoji := ":rotating_light:"
	if n.Kind == NotifyResolved {
		emoji = ":white_check_mark:"
	}
	fields := []map[string]any{}
	for _, f := range n.facts() {
		if f.title == "Started" || f.title == "Resolved" {
			continue
		}
		// Slack refuses a field over 2000 characters (a health check's
		// response body, once escaped, can be).
		fields = append(fields, map[string]any{"type": "mrkdwn", "text": truncate("*"+f.title+"*\n"+slackEscape(f.value), 2000)})
	}
	context := "Started " + slackDate(n.StartedAt)
	if n.EndedAt != nil {
		context += " · Resolved " + slackDate(*n.EndedAt)
	}
	msg := map[string]any{
		"text": slackEscape(n.Title() + " — " + n.Summary()),
		"blocks": []map[string]any{
			{"type": "header", "text": map[string]any{"type": "plain_text", "text": truncate(n.Title(), 150), "emoji": true}},
			{"type": "section", "text": map[string]any{"type": "mrkdwn", "text": emoji + " " + slackEscape(n.Summary())}},
			{"type": "section", "fields": fields},
			{"type": "context", "elements": []map[string]any{{"type": "mrkdwn", "text": context}}},
			{"type": "actions", "elements": []map[string]any{{
				"type": "button", "text": map[string]any{"type": "plain_text", "text": "View incident"},
				"url": n.URL, "action_id": "view_incident",
			}}},
		},
	}
	return marshalJSON(msg)
}

// marshalJSON encodes v without HTML escaping (<, >, & stay as they are,
// which Slack and Teams render literally).
func marshalJSON(v any) ([]byte, error) {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(b.Bytes(), []byte("\n")), nil
}

// slackDate renders t in the reader's time zone, with a UTC fallback.
func slackDate(t time.Time) string {
	return fmt.Sprintf("<!date^%d^{date_short_pretty} {time}|%s>", t.Unix(), t.Format("2 Jan 2006 15:04 UTC"))
}

// slackEscape escapes the characters Slack's mrkdwn treats as control
// characters.
func slackEscape(s string) string {
	return strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;").Replace(s)
}

func truncate(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n-1]) + "…"
}

// TeamsPayload is the Adaptive Card message posted to a Microsoft Teams
// incoming webhook (Workflows "post to a channel when a webhook request is
// received", or a legacy connector).
func (n Notification) TeamsPayload() ([]byte, error) {
	color := "Attention"
	if n.Kind == NotifyResolved {
		color = "Good"
	}
	nf := n.facts()
	facts := make([]map[string]any, 0, len(nf))
	for _, f := range nf {
		facts = append(facts, map[string]any{"title": f.title, "value": f.value})
	}
	card := map[string]any{
		"$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
		"type":    "AdaptiveCard",
		"version": "1.4",
		"msteams": map[string]any{"width": "Full"},
		"body": []map[string]any{
			{"type": "TextBlock", "text": n.Title(), "size": "Large", "weight": "Bolder", "color": color, "wrap": true},
			{"type": "TextBlock", "text": n.Summary(), "wrap": true},
			{"type": "FactSet", "facts": facts},
		},
		"actions": []map[string]any{{"type": "Action.OpenUrl", "title": "View incident", "url": n.URL}},
	}
	msg := map[string]any{
		"type": "message",
		"attachments": []map[string]any{{
			"contentType": "application/vnd.microsoft.card.adaptive",
			"contentUrl":  nil,
			"content":     card,
		}},
	}
	return marshalJSON(msg)
}

// WebhookEvent is the JSON body of a generic webhook delivery.
type WebhookEvent struct {
	// Type is alert.triggered or alert.resolved.
	Type  string     `json:"type"`
	Event webhookEv  `json:"event"`
	Rule  *webhookRl `json:"rule,omitempty"`
	App   webhookAp  `json:"app"`
	// Project is the project's slug.
	Project     string `json:"project"`
	Environment string `json:"environment"`
	URL         string `json:"url"`
	Title       string `json:"title"`
	Summary     string `json:"summary"`
}

type webhookEv struct {
	ID        uuid.UUID  `json:"id"`
	State     string     `json:"state"`
	Value     *float64   `json:"value"`
	StartedAt time.Time  `json:"started_at"`
	EndedAt   *time.Time `json:"ended_at"`
}

type webhookRl struct {
	ID        uuid.UUID `json:"id"`
	Name      string    `json:"name"`
	Metric    Metric    `json:"metric"`
	Condition Condition `json:"condition"`
	Threshold float64   `json:"threshold"`
	WindowS   int32     `json:"window_s"`
}

type webhookAp struct {
	ID   uuid.UUID `json:"id"`
	Name string    `json:"name"`
}

// WebhookEventType is the type of the notification's webhook delivery.
func (n Notification) WebhookEventType() string {
	if n.Incident != nil {
		return n.incidentWebhookType()
	}
	return "alert." + string(n.Kind)
}

// WebhookPayload is the JSON body of the generic webhook delivery.
func (n Notification) WebhookPayload() ([]byte, error) {
	if n.Incident != nil {
		return n.incidentWebhookPayload()
	}
	state := "triggered"
	if n.Kind == NotifyResolved {
		state = "resolved"
	}
	ev := WebhookEvent{
		Type: n.WebhookEventType(),
		Event: webhookEv{
			ID: n.EventID, State: state, Value: n.Value, StartedAt: n.StartedAt, EndedAt: n.EndedAt,
		},
		App:     webhookAp{ID: n.AppID, Name: n.AppName},
		Project: n.ProjectSlug, Environment: n.Environment, URL: n.URL,
		Title: n.Title(), Summary: n.Summary(),
	}
	ev.Rule = &webhookRl{
		ID: n.RuleID, Name: n.RuleName, Metric: n.Metric, Condition: n.Condition,
		Threshold: n.Threshold, WindowS: n.WindowS,
	}
	return marshalJSON(ev)
}
