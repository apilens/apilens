package ingest

import (
	"encoding/json"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/pipeline"
)

// The v1 SDK wire format (apilenss <= 0.4, apilens-js-sdk, apilens-java-sdk).
// Field names and defaults match apps/ingest/app/schemas.py in legacy-v1.

type requestRecord struct {
	ProjectSlug     string   `json:"project_slug"`
	AppID           string   `json:"app_id"`
	Timestamp       flexTime `json:"timestamp"`
	Environment     string   `json:"environment"`
	Method          string   `json:"method"`
	Path            string   `json:"path"`
	RawPath         string   `json:"raw_path"`
	StatusCode      int      `json:"status_code"`
	ResponseTimeMs  float64  `json:"response_time_ms"`
	RequestSize     int64    `json:"request_size"`
	ResponseSize    int64    `json:"response_size"`
	IPAddress       string   `json:"ip_address"`
	UserAgent       string   `json:"user_agent"`
	ConsumerID      string   `json:"consumer_id"`
	ConsumerName    string   `json:"consumer_name"`
	ConsumerGroup   string   `json:"consumer_group"`
	RequestPayload  string   `json:"request_payload"`
	ResponsePayload string   `json:"response_payload"`
	RequestHeaders  string   `json:"request_headers"`
	ResponseHeaders string   `json:"response_headers"`
	BaseURL         string   `json:"base_url"`
	TraceID         string   `json:"trace_id"`
	SpanID          string   `json:"span_id"`
	Release         string   `json:"release"`
	Commit          string   `json:"commit"`
	// M3 SDK fields; older SDKs omit them.
	Sampled          *bool                      `json:"sampled"`
	Attributes       map[string]json.RawMessage `json:"attributes"`
	ValidationErrors json.RawMessage            `json:"validation_errors"`
	// M7: the SDK process that served the request (its heartbeat instance_id).
	InstanceID string `json:"instance_id"`
	// The request's dependency summary (ADR 0012): the database and outbound
	// HTTP calls it made, grouped by dependency. Older SDKs omit it.
	Deps []depRecord `json:"deps"`
}

type logRecord struct {
	ProjectSlug    string                     `json:"project_slug"`
	AppID          string                     `json:"app_id"`
	Timestamp      flexTime                   `json:"timestamp"`
	Environment    string                     `json:"environment"`
	Level          string                     `json:"level"`
	Message        string                     `json:"message"`
	LoggerName     string                     `json:"logger_name"`
	EndpointMethod string                     `json:"endpoint_method"`
	EndpointPath   string                     `json:"endpoint_path"`
	StatusCode     int                        `json:"status_code"`
	ConsumerID     string                     `json:"consumer_id"`
	ConsumerName   string                     `json:"consumer_name"`
	ConsumerGroup  string                     `json:"consumer_group"`
	TraceID        string                     `json:"trace_id"`
	SpanID         string                     `json:"span_id"`
	Payload        string                     `json:"payload"`
	Attributes     map[string]json.RawMessage `json:"attributes"`
	Release        string                     `json:"release"`
	Commit         string                     `json:"commit"`
	// Application logs (ADR 0025); all optional.
	LogID           string   `json:"log_id"`
	SeverityNumber  int      `json:"severity_number"`
	MessageTemplate string   `json:"message_template"`
	Origin          string   `json:"origin"`
	RequestSpanID   string   `json:"request_span_id"`
	Code            *logCode `json:"code"`

	// Set by redactLog: the attributes flattened and masked.
	attrs map[string]string
	nums  map[string]float64
}

type spanRecord struct {
	ProjectSlug  string                     `json:"project_slug"`
	AppID        string                     `json:"app_id"`
	Timestamp    flexTime                   `json:"timestamp"`
	Environment  string                     `json:"environment"`
	TraceID      string                     `json:"trace_id"`
	SpanID       string                     `json:"span_id"`
	ParentSpanID string                     `json:"parent_span_id"`
	Name         string                     `json:"name"`
	Kind         string                     `json:"kind"`
	ServiceName  string                     `json:"service_name"`
	DurationMs   float64                    `json:"duration_ms"`
	Status       string                     `json:"status"`
	StatusCode   int                        `json:"status_code"`
	Attributes   map[string]json.RawMessage `json:"attributes"`
	Release      string                     `json:"release"`
	Commit       string                     `json:"commit"`
	// M5 fields; older SDKs omit them.
	StatusMessage string            `json:"status_message"`
	Events        []spanEventRecord `json:"events"`
	Links         []spanLinkRecord  `json:"links"`
	// The request the span ran in (ADR 0012); older SDKs omit them.
	RootMethod    string `json:"root_method"`
	RootPath      string `json:"root_path"`
	ConsumerID    string `json:"consumer_id"`
	ConsumerGroup string `json:"consumer_group"`
	Attribution   string `json:"attribution"`
	// The probability that the request's detail was stored (ADR 0018), in
	// (0, 1]; older SDKs omit it, which means 1.
	SampleRate *float64 `json:"sample_rate"`
}

type deployRecord struct {
	ProjectSlug string   `json:"project_slug"`
	AppID       string   `json:"app_id"`
	Environment string   `json:"environment"`
	Release     string   `json:"release"`
	Commit      string   `json:"commit"`
	URL         string   `json:"url"`
	DeployedAt  flexTime `json:"deployed_at"`
}

// accepted is the 200 answer of a batch call. rejected lists the apps whose
// records were refused; invalid counts the records refused on their own
// (bad field, timestamp or id) and errors names up to maxRecordErrors of
// them by their index in the body.
type accepted struct {
	Accepted int           `json:"accepted"`
	Rejected []rejectedApp `json:"rejected,omitempty"`
	Invalid  int           `json:"invalid,omitempty"`
	Errors   []recordError `json:"errors,omitempty"`
}

func (e *Edge) checkCount(n int) *apiError {
	if n == 0 {
		return errValidation("at least one record is required")
	}
	if n > e.cfg.MaxRecordsPerRequest {
		return errValidation("at most %d records per request (got %d)", e.cfg.MaxRecordsPerRequest, n)
	}
	return nil
}

func (e *Edge) handleRequests(w http.ResponseWriter, r *http.Request) {
	const signal = "requests"
	p, aerr := e.authenticate(r)
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}
	var body struct {
		Requests []json.RawMessage `json:"requests"`
	}
	size, aerr := e.decodeBatch(w, r, &body)
	if aerr == nil {
		aerr = e.checkCount(len(body.Requests))
	}
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}
	t := tally{}
	defer e.flushStats(r.Context(), t)
	now := e.now()
	inv := &invalidRecords{}
	recs := parseRecords(body.Requests, "requests", func(rec requestRecord) string { return rec.AppID }, func(rec requestRecord) string {
		if !validTimestamp(rec.Timestamp.Time, now) {
			return ".timestamp is missing or out of range"
		}
		if strings.TrimSpace(rec.Method) == "" || short(rec.Path) == "" {
			return ": method and path are required"
		}
		return ""
	}, inv)
	e.rejectInvalid(r.Context(), p.ProjectID, signal, inv, t)
	if len(recs) == 0 {
		e.answer(w, signal, 0, nil, inv)
		return
	}
	slugs, idents := make([]string, len(recs)), make([]string, len(recs))
	for i, rec := range recs {
		slugs[i], idents[i] = rec.ProjectSlug, rec.AppID
	}
	if aerr := e.admit(r.Context(), p, len(recs), size, t); aerr != nil {
		e.rejectRecords(r.Context(), p.ProjectID, signal, idents, t)
		e.fail(w, signal, aerr)
		return
	}
	envs := recordEnvs(recs, func(rec requestRecord) string { return rec.Environment })
	batch, aerr := e.resolveBatch(r.Context(), signal, p, slugs, idents, envs, false, t)
	if aerr == nil {
		recs = filterRecords(recs, func(rec requestRecord) string { return rec.AppID }, batch)
		aerr = e.redactRequests(r.Context(), p.ProjectID, batch.apps, recs, t)
	}
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}
	apps := batch.apps
	e.capRequests(r.Context(), apps, recs, t)

	rows := make([]pipeline.RequestRow, 0, len(recs))
	for _, rec := range recs {
		method := strings.ToUpper(strings.TrimSpace(rec.Method))
		path := short(canonicalRoute(rec.Path))
		appID := apps[strings.TrimSpace(rec.AppID)]
		deps, folded := normalizeDeps(rec.Deps)
		if folded {
			e.truncated.WithLabelValues(FieldDeps).Inc()
			t.app(appID).Truncated++
		}
		rows = append(rows, pipeline.RequestRow{
			ProjectID:        p.ProjectID,
			AppID:            appID,
			Environment:      environment(rec.Environment),
			Timestamp:        rec.Timestamp.Time,
			Method:           truncate(method, 16),
			Path:             path,
			RawPath:          truncate(strings.TrimSpace(rec.RawPath), maxPayloadChars),
			StatusCode:       clampStatus(rec.StatusCode),
			ResponseTimeMs:   nonNegative(rec.ResponseTimeMs),
			RequestSize:      sizeOf(rec.RequestSize),
			ResponseSize:     sizeOf(rec.ResponseSize),
			IPAddress:        truncate(strings.TrimSpace(rec.IPAddress), 64),
			UserAgent:        short(rec.UserAgent),
			ConsumerID:       truncate(strings.TrimSpace(rec.ConsumerID), 256),
			ConsumerName:     truncate(strings.TrimSpace(rec.ConsumerName), 256),
			ConsumerGroup:    truncate(strings.TrimSpace(rec.ConsumerGroup), 256),
			RequestPayload:   rec.RequestPayload, // capped by capRequests
			ResponsePayload:  rec.ResponsePayload,
			RequestHeaders:   rec.RequestHeaders,
			ResponseHeaders:  rec.ResponseHeaders,
			BaseURL:          short(rec.BaseURL),
			TraceID:          hexID(rec.TraceID, traceIDHexLen),
			SpanID:           hexID(rec.SpanID, spanIDHexLen),
			Release:          release(rec.Release),
			Commit:           commit(rec.Commit),
			Sampled:          sampled(rec.Sampled),
			Attributes:       attributesN(rec.Attributes, maxRequestAttributes),
			ValidationErrors: requestValidationErrors(rec.StatusCode, rec.ValidationErrors, rec.ResponsePayload),
			InstanceID:       truncate(strings.TrimSpace(rec.InstanceID), maxInstanceIDChars),
			Deps:             deps,
		})
	}
	stampResponseFingerprints(rows)
	if err := e.sink.SubmitRequests(r.Context(), rows); err != nil {
		e.records.WithLabelValues(signal, "failed").Add(float64(len(rows)))
		for _, row := range rows {
			t.reject(row.AppID, ReasonStorageUnavailable, 1)
		}
		e.fail(w, signal, e.submitError(err))
		return
	}
	for _, row := range rows {
		t.accept(row.AppID, row.Environment)
	}
	// An SDK that predates heartbeats: its batches keep its process reporting.
	seen := map[[2]string]bool{}
	for _, row := range rows {
		k := [2]string{row.AppID.String(), row.Environment}
		if row.InstanceID != "" || seen[k] {
			continue
		}
		seen[k] = true
		if li, ok := legacyInstance(r, row.AppID, row.Environment); ok {
			e.touchLiveness(r.Context(), p.ProjectID, row.AppID, row.Environment, li)
		}
	}
	e.answer(w, signal, len(rows), batch, inv)
}

func (e *Edge) handleLogs(w http.ResponseWriter, r *http.Request) {
	const signal = "logs"
	p, aerr := e.authenticate(r)
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}
	var body struct {
		Logs []json.RawMessage `json:"logs"`
	}
	size, aerr := e.decodeBatch(w, r, &body)
	if aerr == nil {
		aerr = e.checkCount(len(body.Logs))
	}
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}
	t := tally{}
	defer e.flushStats(r.Context(), t)
	now := e.now()
	inv := &invalidRecords{}
	recs := parseRecords(body.Logs, "logs", func(rec logRecord) string { return rec.AppID }, func(rec logRecord) string {
		if !validTimestamp(rec.Timestamp.Time, now) {
			return ".timestamp is missing or out of range"
		}
		return ""
	}, inv)
	e.rejectInvalid(r.Context(), p.ProjectID, signal, inv, t)
	if len(recs) == 0 {
		e.answer(w, signal, 0, nil, inv)
		return
	}
	slugs, idents := make([]string, len(recs)), make([]string, len(recs))
	for i, rec := range recs {
		slugs[i], idents[i] = rec.ProjectSlug, rec.AppID
	}
	if aerr := e.admit(r.Context(), p, len(recs), size, t); aerr != nil {
		e.rejectRecords(r.Context(), p.ProjectID, signal, idents, t)
		e.fail(w, signal, aerr)
		return
	}
	envs := recordEnvs(recs, func(rec logRecord) string { return rec.Environment })
	batch, aerr := e.resolveBatch(r.Context(), signal, p, slugs, idents, envs, false, t)
	if aerr == nil {
		recs = filterRecords(recs, func(rec logRecord) string { return rec.AppID }, batch)
		aerr = e.redactLogs(r.Context(), p.ProjectID, batch.apps, recs, t)
	}
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}
	apps := batch.apps

	rows := make([]pipeline.LogRow, 0, len(recs))
	var skipped []pipeline.LogRow // GenAI content records: accepted, not stored
	for _, rec := range recs {
		row := pipeline.LogRow{AppID: apps[strings.TrimSpace(rec.AppID)], Environment: environment(rec.Environment)}
		// Prompts and replies only through the content channel (genai_content.go).
		if isGenaiLogScope(rec.LoggerName) || isLlmContentEvent(rawToString(rec.Attributes["event.name"])) {
			e.llmContent.WithLabelValues("dropped_telemetry").Inc()
			skipped = append(skipped, row)
			continue
		}
		level := logLevel(rec.Level)
		code := rec.Code
		if code == nil {
			code = &logCode{}
		}
		rows = append(rows, pipeline.LogRow{
			ProjectID:      p.ProjectID,
			AppID:          apps[strings.TrimSpace(rec.AppID)],
			Environment:    environment(rec.Environment),
			Timestamp:      rec.Timestamp.Time,
			Level:          level,
			Message:        truncate(redactSecrets(rec.Message), maxLogMessageChars),
			LoggerName:     short(rec.LoggerName),
			EndpointMethod: truncate(strings.ToUpper(strings.TrimSpace(rec.EndpointMethod)), 16),
			EndpointPath:   short(canonicalRoute(rec.EndpointPath)),
			StatusCode:     clampStatus(rec.StatusCode),
			ConsumerID:     truncate(strings.TrimSpace(rec.ConsumerID), 256),
			ConsumerName:   truncate(strings.TrimSpace(rec.ConsumerName), 256),
			ConsumerGroup:  truncate(strings.TrimSpace(rec.ConsumerGroup), 256),
			TraceID:        hexID(rec.TraceID, traceIDHexLen),
			SpanID:         hexID(rec.SpanID, spanIDHexLen),
			Payload:        truncateHeadTail(redactSecrets(rec.Payload), maxLogPayloadChars),
			Attributes:     rec.attrs,
			Release:        release(rec.Release),
			Commit:         commit(rec.Commit),

			LogID:           logID(rec.LogID, rec.Timestamp.Time),
			SeverityNumber:  severityNumber(level, rec.SeverityNumber),
			MessageTemplate: truncate(redactSecrets(rec.MessageTemplate), maxLogMessageChars),
			Origin:          origin(rec.Origin),
			RequestSpanID:   hexID(rec.RequestSpanID, spanIDHexLen),
			AttrNumber:      rec.nums,
			CodeFile:        short(code.File),
			CodeLine:        codeLine(code.Line),
			CodeFunction:    short(code.Function),
		})
	}
	if len(rows) > 0 {
		stampFingerprints(rows)
		if err := e.sink.SubmitLogs(r.Context(), rows); err != nil {
			e.records.WithLabelValues(signal, "failed").Add(float64(len(rows)))
			for _, row := range rows {
				t.reject(row.AppID, ReasonStorageUnavailable, 1)
			}
			e.fail(w, signal, e.submitError(err))
			return
		}
	}
	for _, row := range append(rows, skipped...) {
		t.accept(row.AppID, row.Environment)
	}
	e.answer(w, signal, len(rows)+len(skipped), batch, inv)
}

func (e *Edge) handleSpans(w http.ResponseWriter, r *http.Request) {
	const signal = "spans"
	p, aerr := e.authenticate(r)
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}
	var body struct {
		Spans []json.RawMessage `json:"spans"`
	}
	size, aerr := e.decodeBatch(w, r, &body)
	if aerr == nil {
		aerr = e.checkCount(len(body.Spans))
	}
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}
	t := tally{}
	defer e.flushStats(r.Context(), t)
	now := e.now()
	inv := &invalidRecords{}
	recs := parseRecords(body.Spans, "spans", func(rec spanRecord) string { return rec.AppID }, func(rec spanRecord) string {
		if hexID(rec.TraceID, traceIDHexLen) == "" || hexID(rec.SpanID, spanIDHexLen) == "" {
			return ": trace_id and span_id must be W3C hex ids"
		}
		if !validTimestamp(rec.Timestamp.Time, now) {
			return ".timestamp is missing or out of range"
		}
		return ""
	}, inv)
	e.rejectInvalid(r.Context(), p.ProjectID, signal, inv, t)
	if len(recs) == 0 {
		e.answer(w, signal, 0, nil, inv)
		return
	}
	slugs, idents := make([]string, len(recs)), make([]string, len(recs))
	for i, rec := range recs {
		slugs[i], idents[i] = rec.ProjectSlug, rec.AppID
	}
	if aerr := e.admit(r.Context(), p, len(recs), size, t); aerr != nil {
		e.rejectRecords(r.Context(), p.ProjectID, signal, idents, t)
		e.fail(w, signal, aerr)
		return
	}
	envs := recordEnvs(recs, func(rec spanRecord) string { return rec.Environment })
	batch, aerr := e.resolveBatch(r.Context(), signal, p, slugs, idents, envs, false, t)
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}
	recs = filterRecords(recs, func(rec spanRecord) string { return rec.AppID }, batch)
	apps := batch.apps

	rows := make([]pipeline.SpanRow, 0, len(recs))
	gspans := make([]genaiSpan, 0, len(recs)) // the GenAI view of rows, index for index
	for _, rec := range recs {
		traceID, spanID := hexID(rec.TraceID, traceIDHexLen), hexID(rec.SpanID, spanIDHexLen)
		status := "ok"
		if strings.EqualFold(strings.TrimSpace(rec.Status), "error") {
			status = "error"
		}
		kind := strings.ToLower(strings.TrimSpace(rec.Kind))
		if kind == "" {
			kind = "internal"
		}
		appID := apps[strings.TrimSpace(rec.AppID)]
		events, eventsCut := spanEvents(rec.Events, rec.Timestamp.Time)
		links, linksCut := spanLinks(rec.Links)
		if eventsCut || linksCut {
			e.truncated.WithLabelValues(FieldSpanEvents).Inc()
			t.app(appID).Truncated++
		}
		attrs := attributes(withoutLlmContent(rec.Attributes)) // prompts only through the content channel
		dk, ds, dt, dop := spanDependency(kind, attrs, rec.Name)
		rows = append(rows, pipeline.SpanRow{
			ProjectID:     p.ProjectID,
			AppID:         appID,
			Environment:   environment(rec.Environment),
			Timestamp:     rec.Timestamp.Time,
			TraceID:       traceID,
			SpanID:        spanID,
			ParentSpanID:  hexID(rec.ParentSpanID, spanIDHexLen),
			Name:          short(rec.Name),
			Kind:          truncate(kind, 32),
			ServiceName:   short(rec.ServiceName),
			DurationMs:    nonNegative(rec.DurationMs),
			Status:        status,
			StatusCode:    clampStatus(rec.StatusCode),
			Attributes:    attrs,
			Release:       release(rec.Release),
			Commit:        commit(rec.Commit),
			StatusMessage: truncate(strings.TrimSpace(rec.StatusMessage), maxSpanStatusMessageChars),
			Events:        events,
			Links:         links,
			RootMethod:    truncate(strings.ToUpper(strings.TrimSpace(rec.RootMethod)), 16),
			RootPath:      short(canonicalRoute(rec.RootPath)),
			ConsumerID:    truncate(strings.TrimSpace(rec.ConsumerID), 256),
			ConsumerGroup: truncate(strings.TrimSpace(rec.ConsumerGroup), 256),
			Attribution:   spanAttribution(rec.Attribution),
			DepKind:       dk,
			DepSystem:     ds,
			DepTarget:     dt,
			DepOperation:  dop,

			SamplingWeight: sampleRateWeight(rec.SampleRate),
		})
		last := rows[len(rows)-1]
		gspans = append(gspans, genaiSpan{traceID: traceID, spanID: spanID, parentID: last.ParentSpanID, name: rec.Name,
			scope: rec.ServiceName, start: last.Timestamp, durationMs: last.DurationMs, failed: status == "error",
			attrs: genaiJSONAttrs(rec.Attributes), kind: genaiKindJSON(rec.Attributes)})
	}
	// GenAI spans (an SDK's OTel bridge) become LLM calls waiting to be linked (P7).
	pending, held, _ := e.genaiPending(r.Context(), p.ProjectID, rows, gspans, now)
	// Held before the spans are stored: a failure fails the batch with
	// nothing stored, so the SDK's retry stores everything once.
	if len(pending) > 0 {
		if err := e.sink.SubmitLlmPending(r.Context(), pending); err != nil {
			e.llmSeen.release(p.ProjectID, held)
			e.records.WithLabelValues(signal, "failed").Add(float64(len(rows)))
			for _, row := range rows {
				t.reject(row.AppID, ReasonStorageUnavailable, 1)
			}
			e.fail(w, signal, e.submitError(err))
			return
		}
	}
	if err := e.sink.SubmitSpans(r.Context(), rows); err != nil {
		e.records.WithLabelValues(signal, "failed").Add(float64(len(rows)))
		for _, row := range rows {
			t.reject(row.AppID, ReasonStorageUnavailable, 1)
		}
		e.fail(w, signal, e.submitError(err))
		return
	}
	for _, row := range rows {
		t.accept(row.AppID, row.Environment)
	}
	e.answer(w, signal, len(rows), batch, inv)
}

func (e *Edge) handleDeploys(w http.ResponseWriter, r *http.Request) {
	const signal = "deploys"
	p, aerr := e.authenticate(r)
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}
	var body struct {
		Deploys []json.RawMessage `json:"deploys"`
	}
	size, aerr := e.decodeBatch(w, r, &body)
	if aerr == nil {
		aerr = e.checkCount(len(body.Deploys))
	}
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}
	t := tally{}
	defer e.flushStats(r.Context(), t)
	now := e.now()
	inv := &invalidRecords{}
	recs := parseRecords(body.Deploys, "deploys", func(rec deployRecord) string { return rec.AppID }, func(rec deployRecord) string {
		if release(rec.Release) == "" {
			return ".release is required"
		}
		if at := rec.DeployedAt.Time; !at.IsZero() && !validTimestamp(at, now) {
			return ".deployed_at is out of range"
		}
		return ""
	}, inv)
	e.rejectInvalid(r.Context(), p.ProjectID, signal, inv, t)
	if len(recs) == 0 {
		e.answer(w, signal, 0, nil, inv)
		return
	}
	slugs, idents := make([]string, len(recs)), make([]string, len(recs))
	for i, rec := range recs {
		slugs[i], idents[i] = rec.ProjectSlug, rec.AppID
	}
	if aerr := e.admit(r.Context(), p, len(recs), size, t); aerr != nil {
		e.rejectRecords(r.Context(), p.ProjectID, signal, idents, t)
		e.fail(w, signal, aerr)
		return
	}
	envs := recordEnvs(recs, func(rec deployRecord) string { return rec.Environment })
	batch, aerr := e.resolveBatch(r.Context(), signal, p, slugs, idents, envs, true, t)
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}
	recs = filterRecords(recs, func(rec deployRecord) string { return rec.AppID }, batch)
	apps := batch.apps

	rows := make([]pipeline.DeployRow, 0, len(recs))
	for _, rec := range recs {
		rel := release(rec.Release)
		at := rec.DeployedAt.Time
		if at.IsZero() {
			at = now.UTC()
		}
		appID := uuid.Nil
		if id := strings.TrimSpace(rec.AppID); id != "" {
			appID = apps[id]
		}
		rows = append(rows, pipeline.DeployRow{
			ProjectID:   p.ProjectID,
			AppID:       appID,
			Environment: environment(rec.Environment),
			Release:     rel,
			Commit:      commit(rec.Commit),
			URL:         short(rec.URL),
			DeployedAt:  at,
		})
	}
	if err := e.sink.SubmitDeploys(r.Context(), rows); err != nil {
		e.records.WithLabelValues(signal, "failed").Add(float64(len(rows)))
		for _, row := range rows {
			t.reject(row.AppID, ReasonStorageUnavailable, 1)
		}
		e.fail(w, signal, e.submitError(err))
		return
	}
	for _, row := range rows {
		t.accept(row.AppID, row.Environment)
	}
	e.answer(w, signal, len(rows), batch, inv)
}
