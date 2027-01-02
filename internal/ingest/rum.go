package ingest

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/controlplane/privacy"
	"github.com/apilens/apilens/internal/features/releases"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/platform/server"
)

// Real user monitoring (ADR 0019): POST /v1/rum takes one batch of browser
// events (page views, web vitals, fetch and XHR calls, errors) from the
// browser SDK. It differs from the server endpoints in what a page can do
// and in what a public key may be trusted with:
//
//   - the key rides in the URL (?key=apl_pub_...) and the body is text/plain,
//     so the browser sends no CORS preflight and sendBeacon works;
//   - the key carries only the rum scope, names exactly one app and lists the
//     origins it may be used from;
//   - the client IP is neither stored nor recorded as the key's last use, the
//     User-Agent is reduced to browser, OS and device class, and URLs keep
//     host and path only.

const (
	// SchemeBrowserKey is the OpenAPI security scheme of /v1/rum.
	SchemeBrowserKey = "browserKey"

	// CodeOriginNotAllowed answers a browser key used from an origin that is
	// not on its list.
	CodeOriginNotAllowed = "origin_not_allowed"

	signalRum = "rum"

	maxRumBodyBytes    = 256 << 10
	maxRumEvents       = 200
	maxRumEventIDChars = 64
	maxRumMessageChars = 2048
	maxRumStackChars   = 16 << 10
	maxRumAttributes   = 20
	maxRumHostChars    = 253
	maxRumSDKChars     = 64
	// maxRumDropCount caps one drop counter of one batch: the count is the
	// SDK's word, and a public key must not inflate it without bound.
	maxRumDropCount = 100_000

	// Plausibility caps (ADR 0019): a larger value is a broken measurement.
	maxRumVitalMs    = 60_000
	maxRumCLS        = 100
	maxRumDurationMs = 24 * 60 * 60 * 1000

	rumPreflightMaxAge = "86400"

	// maxRumAge is how old a browser event or replay segment may be.
	// rum_events and rum_replay_segments are partitioned by day and the
	// batcher writes every project's rows in one insert: a batch whose
	// timestamps span months would exceed ClickHouse's partitions per insert
	// and lose the rows of every project batched with it. A browser sends
	// within seconds; a day covers a tab that slept with a queue.
	maxRumAge = 24 * time.Hour

	// minRumSampleRate is the lowest session sample rate a batch is taken at.
	// The rate is the page's word, no session rate is configured on the
	// server to check it against, and the key is public: unbounded, a page
	// claiming 0.0001 would make each of its events count 10000 times. At
	// 0.01 one event stands for at most 100.
	minRumSampleRate = 0.01
)

// rumVitals are the web vitals accepted, with whether the value is a time in
// milliseconds (CLS is a unitless score).
var rumVitals = map[string]bool{"LCP": true, "INP": true, "FCP": true, "TTFB": true, "CLS": false}

var rumNavigationTypes = map[string]bool{"navigate": true, "reload": true, "back_forward": true, "route_change": true, "restore": true}

// rumDropReasons are the drop reasons the browser SDK reports. The set is
// closed: the key is public, and a counter per reason an attacker invents
// would grow without bound. Anything else counts as "other".
var rumDropReasons = map[string]bool{
	"queue_full": true, "send_failed": true, "rejected": true, "event_too_large": true, "error_limit": true,
}

// RumEvent is one browser event of a batch. Which fields apply depends on
// type.
type RumEvent struct {
	Type      string    `json:"type" enum:"view,vital,resource,error" doc:"What happened: a view started, a web vital was measured, a fetch or XHR call finished, or an error was thrown."`
	ID        string    `json:"id" minLength:"1" maxLength:"64" doc:"Identifier of the event, unique within the session. A vital that is re-reported with a new value keeps its id."`
	Timestamp time.Time `json:"timestamp" doc:"When it happened (RFC 3339, or Unix seconds as a number); an event over 24 hours old is refused as invalid."`
	ViewID    string    `json:"view_id" format:"uuid" doc:"The view the event belongs to."`
	ViewName  string    `json:"view_name,omitempty" doc:"The route template of the view, e.g. /orders/{id}."`
	ViewPath  string    `json:"view_path,omitempty" doc:"The path of the view. A query string or fragment is removed."`

	NavigationType string `json:"navigation_type,omitempty" enum:"navigate,reload,back_forward,route_change,restore" doc:"view, vital: how the view was reached."`
	ReferrerHost   string `json:"referrer_host,omitempty" doc:"view: host of the referring page."`

	Name  string   `json:"name,omitempty" enum:"LCP,INP,CLS,FCP,TTFB" doc:"vital: which web vital."`
	Value *float64 `json:"value,omitempty" minimum:"0" doc:"vital: milliseconds, or the layout shift score for CLS. Over 60000 ms (100 for CLS) is refused as implausible."`

	Method     string  `json:"method,omitempty" doc:"resource: HTTP method."`
	URLHost    string  `json:"url_host,omitempty" doc:"resource: host of the called URL."`
	URLPath    string  `json:"url_path,omitempty" doc:"resource: path of the called URL. A query string or fragment is removed."`
	StatusCode int     `json:"status_code,omitempty" doc:"resource: HTTP status; 0 when the call got no response."`
	DurationMs float64 `json:"duration_ms,omitempty" doc:"resource: how long the page waited, in milliseconds."`
	TraceID    string  `json:"trace_id,omitempty" doc:"resource: W3C trace id sent in the traceparent header; links the call to the API request."`
	SpanID     string  `json:"span_id,omitempty" doc:"resource: W3C span id sent in the traceparent header."`

	ErrorType  string            `json:"error_type,omitempty" doc:"error: the error's name, e.g. TypeError."`
	Message    string            `json:"message,omitempty" doc:"error: the error's message, cut at 2048 characters."`
	Stack      string            `json:"stack,omitempty" doc:"error: the stack trace, cut at 16 KiB."`
	Handled    bool              `json:"handled,omitempty" doc:"error: true when the application caught it and reported it itself."`
	Attributes map[string]string `json:"attributes,omitempty" doc:"error: up to 20 string attributes."`
}

// RumBatch is the body of POST /v1/rum.
type RumBatch struct {
	SDK         string           `json:"sdk,omitempty" doc:"SDK name and version, e.g. apilens-browser-sdk/0.1.0."`
	Environment string           `json:"environment,omitempty" doc:"Environment of the page; production when empty."`
	Release     string           `json:"release,omitempty" doc:"Release of the front end."`
	SessionID   string           `json:"session_id" format:"uuid" doc:"The session every event of the batch belongs to."`
	SampleRate  *float64         `json:"sample_rate,omitempty" minimum:"0" maximum:"1" doc:"The session sample rate the SDK runs with; counts are extrapolated by its inverse. A rate below 0.01 is read as 0.01."`
	Dropped     map[string]int64 `json:"dropped,omitempty" doc:"Events the SDK dropped since its last batch, per reason (queue_full, send_failed, rejected, event_too_large, error_limit); any other reason counts as other."`
	Events      []RumEvent       `json:"events" maxItems:"200" doc:"The events, at most 200."`
}

// RumAccepted answers POST /v1/rum.
type RumAccepted struct {
	Accepted int           `json:"accepted" doc:"Events stored."`
	Invalid  int           `json:"invalid,omitempty" doc:"Events refused as invalid."`
	Errors   []recordError `json:"errors,omitempty" doc:"Up to 20 of the invalid events, by their index in the body."`
}

// rumEvent is RumEvent as it is decoded: lenient where the browser is
// (numeric timestamps, attributes of any JSON type).
type rumEvent struct {
	Type      string   `json:"type"`
	ID        string   `json:"id"`
	Timestamp flexTime `json:"timestamp"`
	ViewID    string   `json:"view_id"`
	ViewName  string   `json:"view_name"`
	ViewPath  string   `json:"view_path"`

	NavigationType string `json:"navigation_type"`
	ReferrerHost   string `json:"referrer_host"`

	Name  string   `json:"name"`
	Value *float64 `json:"value"`

	Method     string  `json:"method"`
	URLHost    string  `json:"url_host"`
	URLPath    string  `json:"url_path"`
	StatusCode int     `json:"status_code"`
	DurationMs float64 `json:"duration_ms"`
	TraceID    string  `json:"trace_id"`
	SpanID     string  `json:"span_id"`

	ErrorType  string                     `json:"error_type"`
	Message    string                     `json:"message"`
	Stack      string                     `json:"stack"`
	Handled    bool                       `json:"handled"`
	Attributes map[string]json.RawMessage `json:"attributes"`
}

// check answers why ev is invalid, "" when it is valid.
func (ev rumEvent) check(now time.Time) string {
	if id := strings.TrimSpace(ev.ID); id == "" || len(id) > maxRumEventIDChars {
		return fmt.Sprintf(".id must be 1 to %d characters", maxRumEventIDChars)
	}
	if _, err := uuid.Parse(strings.TrimSpace(ev.ViewID)); err != nil {
		return ".view_id must be a UUID"
	}
	if !validRumTimestamp(ev.Timestamp.Time, now) {
		return ".timestamp is missing or out of range"
	}
	switch ev.Type {
	case "view":
	case "vital":
		timing, ok := rumVitals[ev.Name]
		if !ok {
			return ".name must be one of LCP, INP, CLS, FCP, TTFB"
		}
		if ev.Value == nil || math.IsNaN(*ev.Value) || math.IsInf(*ev.Value, 0) || *ev.Value < 0 {
			return ".value must be a number that is not negative"
		}
		if limit := map[bool]float64{true: maxRumVitalMs, false: maxRumCLS}[timing]; *ev.Value > limit {
			return fmt.Sprintf(".value %g is not a plausible %s", *ev.Value, ev.Name)
		}
	case "resource":
		if strings.TrimSpace(ev.Method) == "" {
			return ".method is required"
		}
		if (strings.TrimSpace(ev.TraceID) != "" && hexID(ev.TraceID, traceIDHexLen) == "") ||
			(strings.TrimSpace(ev.SpanID) != "" && hexID(ev.SpanID, spanIDHexLen) == "") {
			return ": trace_id and span_id must be W3C hex ids or absent"
		}
	case "error":
		if strings.TrimSpace(ev.Message) == "" && strings.TrimSpace(ev.ErrorType) == "" {
			return ": message or error_type is required"
		}
	default:
		return ".type must be one of view, vital, resource, error"
	}
	return ""
}

// validRumTimestamp is validTimestamp with the lower bound of browser data,
// maxRumAge.
func validRumTimestamp(ts, now time.Time) bool {
	return validTimestamp(ts, now) && !ts.Before(now.Add(-maxRumAge))
}

// rumSampleRateWeight is the weight of a batch's events: sampleRateWeight of
// its sample_rate, read as at least minRumSampleRate.
func rumSampleRateWeight(rate *float64) float64 {
	if rate != nil && *rate > 0 && *rate < minRumSampleRate {
		floor := minRumSampleRate
		rate = &floor
	}
	return sampleRateWeight(rate)
}

// redactRumError masks the message, stack and attributes of an error event
// in place the way a server log is masked: emails and keys whatever the
// policy, then the project's policy (key=value pairs in the text,
// attributes by name and value). The caps come after, so a cut cannot hide
// a key. It reports whether the policy masked anything.
func redactRumError(r *privacy.Redactor, row *pipeline.RumEventRow) bool {
	msg, stack := redactSecrets(row.Message), redactSecrets(row.Stack)
	row.Message, row.Stack = r.Text(msg), r.Text(stack)
	masked := row.Message != msg || row.Stack != stack
	row.Message = truncate(row.Message, maxRumMessageChars)
	row.Stack = truncate(row.Stack, maxRumStackChars)
	// The attributes had redactSecrets before their cut (attributesMapped).
	return redactLogAttributes(r, row.Attributes, row.AttrNumber) || masked
}

// authenticateRum verifies the browser key of r (?key=). Unlike
// authenticate it wants the rum scope, and it records neither the client
// address nor a User-Agent product as the key's last use: both describe the
// visitor, not the customer's deployment.
func (e *Edge) authenticateRum(r *http.Request) (apikeys.Principal, *apiError) {
	raw := strings.TrimSpace(r.URL.Query().Get("key"))
	if raw == "" {
		return apikeys.Principal{}, errAuth()
	}
	ip, aerr := e.authGate(r)
	if aerr != nil {
		return apikeys.Principal{}, aerr
	}
	p, err := e.verifier.Verify(apikeys.WithUse(r.Context(), apikeys.Use{SDK: "browser"}), raw)
	switch {
	case errors.Is(err, apikeys.ErrProjectDeleted):
		return apikeys.Principal{}, &apiError{status: http.StatusForbidden, Code: "project_deleted", Detail: "The key's project was deleted"}
	case errors.Is(err, apikeys.ErrInvalidKey):
		e.authFailed(ip)
		return apikeys.Principal{}, errAuth()
	case err != nil:
		e.logger.Error("api key verification unavailable", "error", err)
		return apikeys.Principal{}, errUnavailable("Authentication backend unavailable, retry later")
	case !p.HasScope(apikeys.ScopeRUM) || len(p.AppIDs) != 1:
		return apikeys.Principal{}, &apiError{status: http.StatusForbidden, Code: "permission_denied", Detail: "API key is not a browser key; create one with the rum scope"}
	case !apikeys.OriginAllowed(p.AllowedOrigins, r.Header.Get("Origin")):
		return apikeys.Principal{}, &apiError{status: http.StatusForbidden, Code: CodeOriginNotAllowed, Detail: "This origin is not on the browser key's list of allowed origins"}
	case p.ProjectPaused:
		e.rejected.WithLabelValues(CodeProjectPaused).Inc()
		return apikeys.Principal{}, &apiError{status: http.StatusForbidden, Code: CodeProjectPaused, Detail: "Ingest is paused for this project; resume it in the project settings"}
	}
	return p, nil
}

// readRumBody reads the batch: plain JSON as text/plain or application/json,
// never compressed (Content-Encoding would force a preflight), at most
// maxRumBodyBytes.
func readRumBody(w http.ResponseWriter, r *http.Request) ([]byte, *apiError) {
	if mt := mediaType(r); mt != "" && mt != "text/plain" && mt != "application/json" {
		return nil, &apiError{status: http.StatusUnsupportedMediaType, Code: "unsupported_media_type", Detail: "Content-Type must be text/plain or application/json"}
	}
	if enc := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Encoding"))); enc != "" && enc != "identity" {
		return nil, &apiError{status: http.StatusUnsupportedMediaType, Code: "unsupported_encoding", Detail: "The body must not be compressed"}
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRumBodyBytes))
	var maxErr *http.MaxBytesError
	switch {
	case errors.As(err, &maxErr):
		return nil, &apiError{status: http.StatusRequestEntityTooLarge, Code: "payload_too_large", Detail: fmt.Sprintf("body exceeds %d bytes", maxRumBodyBytes)}
	case err != nil:
		return nil, &apiError{status: http.StatusBadRequest, Code: "invalid_body", Detail: "could not read body"}
	}
	return body, nil
}

// allowRumOrigin lets the page read the answer, a refusal of the key
// included: the browser hides a status it may not read, and the SDK must
// see a 401 or 403 to stop sending. A refusal says no more than its status,
// so naming the origin gives a page on another origin nothing it could use.
func allowRumOrigin(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Add("Vary", "Origin")
	if origin := r.Header.Get("Origin"); origin != "" {
		h.Set("Access-Control-Allow-Origin", origin)
	}
}

// handleRumPreflight answers the CORS preflight of a caller that sends one
// (the SDK does not). It allows any origin: the key, and with it the origin
// list, is checked on the POST.
func (e *Edge) handleRumPreflight(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Add("Vary", "Origin")
	if origin := r.Header.Get("Origin"); origin != "" {
		h.Set("Access-Control-Allow-Origin", origin)
		h.Set("Access-Control-Allow-Methods", "POST")
		h.Set("Access-Control-Allow-Headers", "Content-Type")
		h.Set("Access-Control-Max-Age", rumPreflightMaxAge)
	}
	w.WriteHeader(http.StatusNoContent)
}

func (e *Edge) handleRum(w http.ResponseWriter, r *http.Request) {
	const signal = signalRum
	p, aerr := e.authenticateRum(r)
	allowRumOrigin(w, r)
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}

	raw, aerr := readRumBody(w, r)
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}
	var body struct {
		SDK         string                     `json:"sdk"`
		Environment string                     `json:"environment"`
		Release     string                     `json:"release"`
		SessionID   string                     `json:"session_id"`
		SampleRate  *float64                   `json:"sample_rate"`
		Dropped     map[string]json.RawMessage `json:"dropped"`
		Events      []json.RawMessage          `json:"events"`
	}
	if err := json.Unmarshal(raw, &body); err != nil {
		e.fail(w, signal, &apiError{status: http.StatusBadRequest, Code: "invalid_body", Detail: fmt.Sprintf("invalid JSON: %v", err)})
		return
	}
	session, err := uuid.Parse(strings.TrimSpace(body.SessionID))
	if err != nil {
		e.fail(w, signal, errValidation("session_id must be a UUID"))
		return
	}
	if len(body.Events) > maxRumEvents {
		e.fail(w, signal, errValidation("at most %d events per request (got %d)", maxRumEvents, len(body.Events)))
		return
	}

	appID := p.AppIDs[0]
	ident := appID.String()
	e.flushSDKDrops(r.Context(), appID, rumDrops(body.Dropped))

	t := newTally(signal, p.ProjectID)
	defer e.flushStats(r.Context(), t)
	now := e.now()
	inv := &invalidRecords{}
	recs := parseRecords(body.Events, "events", func(rumEvent) string { return ident },
		func(ev rumEvent) string { return ev.check(now) }, inv)
	// A body that failed to decode names no app; it is still this key's app.
	for i := range inv.idents {
		inv.idents[i] = ident
	}
	e.rejectInvalid(r.Context(), p.ProjectID, signal, inv, t)
	if len(recs) == 0 {
		e.answerRum(w, 0, inv)
		return
	}
	idents := make([]string, len(recs))
	envs := make([]string, len(recs))
	env := environment(body.Environment)
	for i := range recs {
		idents[i], envs[i] = ident, env
	}
	if aerr := e.admitRum(r, p, len(recs), len(raw), t); aerr != nil {
		e.rejectRecords(r.Context(), p.ProjectID, signal, idents, t)
		e.fail(w, signal, aerr)
		return
	}
	// The key names its one app; this checks that the app still exists and
	// that the key may send for the environment.
	if _, aerr := e.resolveBatch(r.Context(), signal, p, nil, idents, envs, false, t); aerr != nil {
		e.fail(w, signal, aerr)
		return
	}
	var red *privacy.Redactor
	if slices.ContainsFunc(recs, func(ev rumEvent) bool { return ev.Type == "error" }) {
		if red, aerr = e.redactors(p.ProjectID).get(r.Context(), appID); aerr != nil {
			e.fail(w, signal, aerr)
			return
		}
	}

	browser, version, osName, device := reduceUserAgent(r.UserAgent())
	origin := truncate(strings.ToLower(strings.TrimSpace(r.Header.Get("Origin"))), maxShortFieldChars)
	rel, sdk, weight := release(body.Release), truncate(strings.TrimSpace(body.SDK), maxRumSDKChars), rumSampleRateWeight(body.SampleRate)
	rows := make([]pipeline.RumEventRow, 0, len(recs))
	for _, ev := range recs {
		row := pipeline.RumEventRow{
			ProjectID:      p.ProjectID,
			AppID:          appID,
			Environment:    env,
			Timestamp:      ev.Timestamp.Time,
			Type:           ev.Type,
			EventID:        strings.TrimSpace(ev.ID),
			SessionID:      session,
			ViewID:         uuid.MustParse(strings.TrimSpace(ev.ViewID)),
			ViewName:       short(pathOnly(ev.ViewName)),
			ViewPath:       short(pathOnly(ev.ViewPath)),
			Release:        rel,
			SDKName:        sdk,
			Origin:         origin,
			BrowserName:    browser,
			BrowserVersion: version,
			OSName:         osName,
			DeviceType:     device,
			SamplingWeight: weight,
		}
		if nav := strings.TrimSpace(ev.NavigationType); rumNavigationTypes[nav] && ev.Type != "resource" && ev.Type != "error" {
			row.NavigationType = nav
		}
		switch ev.Type {
		case "view":
			row.ReferrerHost = hostOnly(ev.ReferrerHost)
		case "vital":
			row.VitalName, row.VitalValue = ev.Name, *ev.Value
		case "resource":
			row.Method = truncate(strings.ToUpper(strings.TrimSpace(ev.Method)), 16)
			row.URLHost = hostOnly(ev.URLHost)
			row.URLPath = short(pathOnly(ev.URLPath))
			row.StatusCode = clampStatus(ev.StatusCode)
			row.DurationMs = min(nonNegative(ev.DurationMs), maxRumDurationMs)
			row.TraceID, row.SpanID = hexID(ev.TraceID, traceIDHexLen), hexID(ev.SpanID, spanIDHexLen)
		case "error":
			row.ErrorType = short(ev.ErrorType)
			row.Message, row.Stack = strings.TrimSpace(ev.Message), ev.Stack
			row.Handled = ev.Handled
			row.Attributes = attributesMapped(ev.Attributes, maxRumAttributes, redactSecrets)
			row.AttrNumber = attributeNumbers(ev.Attributes, row.Attributes)
			if redactRumError(red, &row) {
				e.masked.WithLabelValues(signal).Inc()
				t.app(appID).Masked++
			}
		}
		rows = append(rows, row)
	}
	if err := e.sink.SubmitRumEvents(r.Context(), rows); err != nil {
		e.records.WithLabelValues(signal, "failed").Add(float64(len(rows)))
		t.reject(appID, ReasonStorageUnavailable, int64(len(rows)))
		e.fail(w, signal, e.submitError(err))
		return
	}
	for range rows {
		t.accept(appID, env)
	}
	if len(rows) > 0 {
		sawReleases(e, p.ProjectID, rows[:1], func(pipeline.RumEventRow) releases.Sighting {
			return releases.Sighting{AppID: appID, Environment: env, Version: rel}
		})
	}
	e.answerRum(w, len(rows), inv)
}

func (e *Edge) answerRum(w http.ResponseWriter, n int, inv *invalidRecords) {
	e.records.WithLabelValues(signalRum, "accepted").Add(float64(n))
	e.batches.WithLabelValues(signalRum, "200").Inc()
	out := RumAccepted{Accepted: n}
	if inv.n > 0 {
		out.Invalid, out.Errors = inv.n, inv.errs
	}
	writeJSON(w, http.StatusOK, out)
}

// rumDrops reads the batch's "dropped" field into SDK drop counters of the
// rum signal. It never fails the batch: a value that is not a positive
// number is ignored, a reason outside rumDropReasons counts as "other" and
// one count is capped at maxRumDropCount.
func rumDrops(dropped map[string]json.RawMessage) map[SDKDropKey]int64 {
	out := map[SDKDropKey]int64{}
	for reason, raw := range dropped {
		var f float64
		if json.Unmarshal(raw, &f) != nil || math.IsNaN(f) || f < 1 {
			continue
		}
		if !rumDropReasons[reason] {
			reason = "other"
		}
		k := SDKDropKey{signalRum, reason}
		out[k] = min(out[k]+int64(min(f, maxRumDropCount)), maxRumDropCount)
	}
	return out
}

// pathOnly cuts s at its query string or fragment: both can carry personal
// data (tokens, e-mail addresses) and neither names a page.
func pathOnly(s string) string {
	if i := strings.IndexAny(s, "?#"); i >= 0 {
		s = s[:i]
	}
	return strings.TrimSpace(s)
}

// hostOnly reduces s to a lower-case host (with its port when it has one):
// a scheme, credentials, path, query and fragment are dropped.
func hostOnly(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.Index(s, "://"); i >= 0 {
		s = s[i+3:]
	}
	if i := strings.IndexAny(s, "/?#"); i >= 0 {
		s = s[:i]
	}
	if i := strings.LastIndex(s, "@"); i >= 0 {
		s = s[i+1:]
	}
	return truncate(strings.ToLower(s), maxRumHostChars)
}

// addRumOperation documents POST /v1/rum.
func addRumOperation(oapi *huma.OpenAPI, errBody *huma.Schema) {
	oapi.Components.SecuritySchemes[SchemeBrowserKey] = &huma.SecurityScheme{
		Type: "apiKey", In: "query", Name: "key",
		Description: "Browser key (apl_pub_...): the rum scope, one app and a list of allowed origins. It is public by design and can only write browser events.",
	}
	reg := oapi.Components.Schemas
	body := reg.Schema(reflect.TypeFor[RumBatch](), true, "")
	accepted := reg.Schema(reflect.TypeFor[RumAccepted](), true, "")
	errResp := func(desc string) *huma.Response {
		return &huma.Response{Description: desc, Content: map[string]*huma.MediaType{"application/json": {Schema: errBody}}}
	}
	oapi.AddOperation(&huma.Operation{
		OperationID: "ingest-rum",
		Method:      http.MethodPost,
		Path:        "/v1/rum",
		Summary:     "Send browser events",
		Description: "Sent by the browser SDK: page views, web vitals, fetch and XHR calls and uncaught errors of one " +
			"session. The body is one JSON document, sent as `text/plain` so that the browser makes no CORS preflight, " +
			"or as `application/json`; it must not be compressed, and is limited to 256 KiB and 200 events. The " +
			"`Origin` header must be on the key's list of allowed origins. Events are checked one by one: valid ones " +
			"are stored and the answer lists the invalid ones. The client address is not stored, the `User-Agent` is " +
			"reduced to browser, operating system and device class, and URLs keep host and path only.",
		Tags:     []string{server.TagIngest},
		Security: []map[string][]string{{SchemeBrowserKey: {}}},
		RequestBody: &huma.RequestBody{Required: true, Content: map[string]*huma.MediaType{
			"text/plain":       {Schema: body},
			"application/json": {Schema: body},
		}},
		Responses: map[string]*huma.Response{
			"200": {Description: "Stored; invalid events are listed", Content: map[string]*huma.MediaType{"application/json": {Schema: accepted}}},
			"400": errResp("The body is not JSON"),
			"401": errResp("Missing or invalid key"),
			"403": errResp("Not a browser key (permission_denied), the origin is not on its list (origin_not_allowed), ingest is paused (project_paused) or the key is pinned to other environments (environment_not_allowed)"),
			"413": errResp("Body over 256 KiB"),
			"415": errResp("Content-Type is not text/plain or application/json, or the body is compressed"),
			"422": errResp("session_id is not a UUID, or more than 200 events"),
			"429": errResp("Project quota, key rate limit or client IP rate limit exceeded, or too many invalid keys from this address; retry after Retry-After"),
			"503": errResp("Temporarily unavailable; retry after Retry-After"),
		},
	})
}
