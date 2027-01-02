// Package rum declares the rum dataset: the rum_events rows (ADR 0019), one
// per event a person's browser reported (a page view, a web vital, a
// fetch/XHR call or an uncaught error), with every attribute as attr.<key>
// (the attribute convention of ClickHouse migration 00029).
//
// Sessions are sampled: every event carries sampling_weight, 1 / its
// session's sample rate, and every count here sums it, as the RUM overview
// does; stored_events counts what is stored. A vital is sent again under the
// same event_id when its value changes, so raw vital rows can repeat: the
// RUM overview's p75 takes each vital's last value, which a per-row measure
// cannot, and this dataset has no vital percentile.
package rum

import (
	"time"

	"github.com/apilens/apilens/internal/analytics/query/schema"
)

// Name is the dataset's name.
const Name = "rum"

const day = 24 * time.Hour

// Count is the estimated number of events: each stored event counts its
// session's weight.
const Count = "sum(sampling_weight)"

// Page names a view: its route template, else its path.
const Page = "if(view_name = '', view_path, view_name)"

var (
	textOps   = []schema.Op{schema.OpEq, schema.OpNeq, schema.OpContains, schema.OpNContains, schema.OpExists}
	exactOps  = []schema.Op{schema.OpEq, schema.OpNeq}
	numberOps = []schema.Op{schema.OpGt, schema.OpGte, schema.OpLt, schema.OpLte, schema.OpBetween}
)

const (
	resourceWeight = "sumIf(sampling_weight, type = 'resource')"
	failedCalls    = "sumIf(sampling_weight, type = 'resource' AND (status_code = 0 OR status_code >= 500))"
)

// Dataset returns the rum dataset. catalog lists the attribute keys seen;
// nil accepts attr.<key> without listing keys.
func Dataset(catalog schema.Catalog) schema.Dataset {
	return schema.Dataset{
		Name:  Name,
		Label: "Browser events",
		Description: "Every event your users' browsers reported (real user monitoring): page views, web vitals, fetch/XHR calls and uncaught errors, one row per event, with the page, session, browser and attributes (attr.<key>). " +
			"Sessions are sampled: counts are estimates weighted by sampling_weight; stored_events counts what is stored. Reads raw rows.",
		Tenant: "project_id",
		Sources: []schema.Source{
			{Table: "rum_events", Time: "timestamp", Retention: 30 * day, MaxSpan: 7 * day},
		},
		Implicit: "page",
		Order:    []string{"timestamp DESC", "event_id DESC"},
		Cursor:   []string{"timestamp", "event_id"},
		Default:  []string{"timestamp", "type", "page", "vital", "vital_value", "url_path", "status", "message", "session"},
		Fields:   rumFields,
		Measures: rumMeasures,
		Patterns: []schema.Pattern{schema.AttributePattern(catalog)},
		Count:    Count,
	}
}

var rumFields = []schema.Field{
	{Key: "timestamp", Label: "Time", Description: "When the browser saw the event.", Type: schema.TypeTime, Select: "timestamp"},
	{
		Key: "type", Label: "Type", Description: "The kind of event: view (a page as the user saw it), vital (a web vital), resource (a fetch/XHR call) or error (an uncaught error).",
		Synonyms: []string{"event_type", "kind"}, Type: schema.TypeEnum, Enum: []string{"view", "vital", "resource", "error"}, Ops: exactOps, Match: schema.MatchText,
		Columns: []string{"type"}, Group: "type", Select: "type", Facet: &schema.Facet{Value: "type"},
	},
	{
		Key: "page", Label: "Page", Description: "The page: its route template (/orders/{id}), else its path.", Synonyms: []string{"view", "route", "screen"},
		Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{Page}, Group: Page, Select: Page,
		Facet: &schema.Facet{Value: Page, NonEmpty: Page + " != ''", Search: Page + " ILIKE ?"},
	},
	{Key: "view_name", Label: "View template", Description: "The route template of the page, e.g. /orders/{id}.", Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"view_name"}, Group: "view_name", Select: "view_name"},
	{Key: "view_path", Label: "View path", Description: "The path of the page, e.g. /orders/42.", Synonyms: []string{"page_path"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"view_path"}, Select: "view_path"},
	{Key: "session", Label: "Session", Description: "The session: one person's visit in one tab, by id.", Synonyms: []string{"session_id", "visit"}, Type: schema.TypeUUID, Ops: exactOps, Match: schema.MatchUUID, Columns: []string{"session_id"}, Select: "toString(session_id)"},
	{Key: "view_id", Label: "View id", Description: "One page as the user saw it: a document load or a route change.", Type: schema.TypeUUID, Ops: exactOps, Match: schema.MatchUUID, Columns: []string{"view_id"}, Select: "toString(view_id)"},
	{Key: "event_id", Label: "Event id", Description: "The SDK's id of the event.", Type: schema.TypeString, Ops: exactOps, Match: schema.MatchText, Columns: []string{"event_id"}, Select: "event_id"},
	{
		Key: "navigation_type", Label: "Navigation", Description: "How the page was reached, for views and vitals: navigate, reload, back_forward, route_change and so on.",
		Type: schema.TypeString, Ops: exactOps, Match: schema.MatchText, Columns: []string{"navigation_type"}, Group: "navigation_type", Select: "navigation_type",
		Facet: &schema.Facet{Value: "navigation_type", NonEmpty: "navigation_type != ''"},
	},
	{
		Key: "referrer", Label: "Referrer", Description: "The host that referred a view.", Synonyms: []string{"referrer_host"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText,
		Columns: []string{"referrer_host"}, Group: "referrer_host", Select: "referrer_host", Facet: &schema.Facet{Value: "referrer_host", NonEmpty: "referrer_host != ''", Search: "referrer_host ILIKE ?"},
	},
	{
		Key: "vital", Label: "Vital", Description: "The web vital a vital event measured: LCP, INP, CLS, FCP or TTFB.", Synonyms: []string{"vital_name", "web_vital", "metric"},
		Type: schema.TypeEnum, Enum: []string{"LCP", "INP", "CLS", "FCP", "TTFB"}, Ops: exactOps, Match: schema.MatchUpper,
		Columns: []string{"vital_name"}, Group: "vital_name", Select: "vital_name", Facet: &schema.Facet{Value: "vital_name", NonEmpty: "vital_name != ''"},
	},
	{
		Key: "vital_value", Label: "Vital value", Description: "The vital's value: milliseconds, or the layout shift score for CLS.", Synonyms: []string{"value"},
		Type: schema.TypeNumber, Ops: numberOps, Match: schema.MatchNumber, Columns: []string{"vital_value"}, Select: "vital_value",
	},
	{
		Key: "method", Label: "Method", Description: "The HTTP method of a resource call.", Synonyms: []string{"http_method"}, Type: schema.TypeEnum,
		Enum: []string{"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"}, Ops: exactOps, Match: schema.MatchUpper,
		Columns: []string{"method"}, Group: "method", Select: "method", Facet: &schema.Facet{Value: "method", NonEmpty: "method != ''"},
	},
	{
		Key: "url_host", Label: "Called host", Description: "The host a resource call went to.", Synonyms: []string{"host"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText,
		Columns: []string{"url_host"}, Group: "url_host", Select: "url_host", Facet: &schema.Facet{Value: "url_host", NonEmpty: "url_host != ''", Search: "url_host ILIKE ?"},
	},
	{
		Key: "url_path", Label: "Called path", Description: "The path a resource call went to, without its query string.", Synonyms: []string{"url", "resource"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText,
		Columns: []string{"url_path"}, Group: "url_path", Select: "url_path", Facet: &schema.Facet{Value: "url_path", NonEmpty: "url_path != ''", Search: "url_path ILIKE ?"},
	},
	{
		Key: "status", Label: "Status", Description: "The HTTP status of a resource call: a code (404), a class (4xx) or a range (500-503). A call that got no response has none.",
		Synonyms: []string{"status_code", "http_status"}, Type: schema.TypeStatus, Ops: exactOps, Match: schema.MatchStatus, Columns: []string{"status_code"},
		Group: "toString(status_code)", Select: "status_code", Facet: &schema.Facet{Value: "toString(status_code)", NonEmpty: "type = 'resource'"}, Aliases: []string{"status_code"},
	},
	{
		Key: "duration", Label: "Duration", Description: "How long the page waited for a resource call, in milliseconds.", Synonyms: []string{"duration_ms", "latency"},
		Type: schema.TypeNumber, Unit: "ms", Ops: numberOps, Match: schema.MatchNumber, Columns: []string{"duration_ms"}, Select: "duration_ms",
	},
	{Key: "trace_id", Label: "Trace id", Description: "The trace of the API request a resource call caused.", Synonyms: []string{"trace"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"trace_id"}, Select: "trace_id"},
	{Key: "span_id", Label: "Span id", Description: "The span id sent with a resource call.", Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"span_id"}, Select: "span_id"},
	{
		Key: "error_type", Label: "Error type", Description: "The name of an error, e.g. TypeError.", Synonyms: []string{"exception", "error_name"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText,
		Columns: []string{"error_type"}, Group: "error_type", Select: "error_type", Facet: &schema.Facet{Value: "error_type", NonEmpty: "error_type != ''", Search: "error_type ILIKE ?"},
	},
	{Key: "message", Label: "Message", Description: "An error's message.", Synonyms: []string{"error_message", "msg"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"message"}, Select: "message"},
	{Key: "stack", Label: "Stack", Description: "An error's stack trace.", Synonyms: []string{"stacktrace"}, Type: schema.TypeString, Ops: []schema.Op{schema.OpContains, schema.OpNContains}, Match: schema.MatchText, Columns: []string{"stack"}, Select: "stack"},
	{Key: "handled", Label: "Handled", Description: "Whether the application caught the error and reported it itself.", Type: schema.TypeBool, Ops: []schema.Op{schema.OpEq}, Match: schema.MatchBool, Columns: []string{"handled"}, Select: "handled"},
	{
		Key: "browser", Label: "Browser", Description: "The browser, e.g. Chrome.", Synonyms: []string{"browser_name", "user_agent"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText,
		Columns: []string{"browser_name"}, Group: "browser_name", Select: "browser_name", Facet: &schema.Facet{Value: "browser_name", NonEmpty: "browser_name != ''", Search: "browser_name ILIKE ?"},
	},
	{
		Key: "browser_version", Label: "Browser version", Description: "The browser's major version.", Type: schema.TypeString, Ops: textOps, Match: schema.MatchText,
		Columns: []string{"browser_version"}, Group: "browser_version", Select: "browser_version", Facet: &schema.Facet{Value: "browser_version", NonEmpty: "browser_version != ''"},
	},
	{
		Key: "os", Label: "Operating system", Description: "The operating system, e.g. macOS.", Synonyms: []string{"os_name", "platform"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText,
		Columns: []string{"os_name"}, Group: "os_name", Select: "os_name", Facet: &schema.Facet{Value: "os_name", NonEmpty: "os_name != ''", Search: "os_name ILIKE ?"},
	},
	{
		Key: "device", Label: "Device", Description: "The device type: desktop, mobile or tablet.", Synonyms: []string{"device_type"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText,
		Columns: []string{"device_type"}, Group: "device_type", Select: "device_type", Facet: &schema.Facet{Value: "device_type", NonEmpty: "device_type != ''"},
	},
	{
		Key: "app", Label: "App", Description: "The front end that sent the event, by id.", Synonyms: []string{"app_id", "site"}, Type: schema.TypeUUID,
		Ops: exactOps, Match: schema.MatchUUID, Columns: []string{"app_id"}, Group: "toString(app_id)", Select: "toString(app_id)",
		Facet: &schema.Facet{Value: "toString(app_id)"},
	},
	{
		Key: "env", Label: "Environment", Description: "The environment of the page.", Synonyms: []string{"environment", "stage"}, Type: schema.TypeString,
		Ops: exactOps, Match: schema.MatchText, Columns: []string{"environment"}, Group: "environment", Select: "environment",
		Facet: &schema.Facet{Value: "environment"}, Aliases: []string{"environment"},
	},
	{
		Key: "release", Label: "Release", Description: "The release of the front end.", Synonyms: []string{"version", "deploy"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText,
		Columns: []string{"release"}, Group: "release", Select: "release", Facet: &schema.Facet{Value: "release", NonEmpty: "release != ''", Search: "release ILIKE ?"},
	},
	{
		Key: "origin", Label: "Origin", Description: "The page's origin, e.g. https://app.example.com.", Type: schema.TypeString, Ops: textOps, Match: schema.MatchText,
		Columns: []string{"origin"}, Group: "origin", Select: "origin", Facet: &schema.Facet{Value: "origin", NonEmpty: "origin != ''", Search: "origin ILIKE ?"},
	},
	{
		Key: "sampling_weight", Label: "Sampling weight", Description: "The events this stored event stands for: 1 / its session's sample rate.", Synonyms: []string{"weight"},
		Type: schema.TypeNumber, Ops: numberOps, Match: schema.MatchNumber, Columns: []string{"sampling_weight"}, Select: "sampling_weight",
	},
}

var rumMeasures = []schema.Measure{
	{Key: "events", Label: "Events", Description: "Estimated events: each stored event counts its session's sampling_weight.", Synonyms: []string{"count", "volume"}, Raw: Count},
	{Key: "stored_events", Label: "Stored events", Description: "Events stored, unweighted.", Synonyms: []string{"samples"}, Raw: "count()"},
	{Key: "views", Label: "Page views", Description: "Estimated page views.", Synonyms: []string{"page_views", "pageviews"}, Raw: "sumIf(sampling_weight, type = 'view')"},
	{Key: "errors", Label: "Errors", Description: "Estimated uncaught browser errors.", Synonyms: []string{"js_errors", "error_count"}, Raw: "sumIf(sampling_weight, type = 'error')"},
	{Key: "resources", Label: "Calls", Description: "Estimated fetch/XHR calls.", Synonyms: []string{"calls", "requests", "resource_count"}, Raw: resourceWeight},
	{Key: "failed_calls", Label: "Failed calls", Description: "Estimated fetch/XHR calls that got no response or a 5xx.", Synonyms: []string{"call_errors", "resource_errors"}, Raw: failedCalls},
	{Key: "call_error_rate", Label: "Call error rate", Description: "Share of fetch/XHR calls that got no response or a 5xx, 0 to 1.", Synonyms: []string{"resource_error_rate"}, Raw: "if(" + resourceWeight + " = 0, 0, " + failedCalls + " / " + resourceWeight + ")"},
	{Key: "avg_call_ms", Label: "Average call time", Description: "Mean time the page waited for a fetch/XHR call, in milliseconds, weighted.", Synonyms: []string{"avg_duration_ms", "avg_resource_ms"}, Unit: "ms", Raw: "if(" + resourceWeight + " = 0, 0, sumIf(sampling_weight * duration_ms, type = 'resource') / " + resourceWeight + ")"},
	// A session's events all carry its weight: sum it once per session.
	{Key: "sessions", Label: "Sessions", Description: "Estimated sessions: each stored session counts its sampling_weight once.", Synonyms: []string{"visits", "users"}, Raw: "arraySum(arrayMap(s -> s.2, groupUniqArray((session_id, sampling_weight))))"},
	{Key: "stored_sessions", Label: "Stored sessions", Description: "Sessions stored, unweighted.", Raw: "uniqExact(session_id)"},
}
