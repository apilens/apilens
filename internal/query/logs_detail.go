package query

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/stacktrace"
)

// Log detail (ADR 0025): one log with every attribute, and the request it
// was written in. The request's headers and bodies are not copied onto the
// log and not returned here: the page opens the request by its id through
// GET /api/v1/requests/{id}, so the request's own capture policy, redaction
// and retention decide what is shown.
//
// The request is found by the span id the SDK stamped on the log
// (request_span_id), or, for logs without one, by the trace: the latest
// request of the log's trace and app that started before the log was
// written.

// requestLookback bounds how long before a log its request may have started.
const requestLookback = time.Hour

// requestLookahead allows for the clock skew between a request's start and
// a log written in it.
const requestLookahead = 5 * time.Minute

func registerLogDetail(api huma.API, s *Service) {
	huma.Register(api, logsOp("get-log", "/api/v1/logs/{id}", "Log detail: one log with every attribute and the request it was written in",
		"One log by its id, with every attribute, its code location and payload, and a summary of the request it was written "+
			"in. Open that request with GET /api/v1/requests/{id} for its headers and bodies, under the request's own capture "+
			"policy and retention. request is null when the log was written outside a request or the request is not stored. "+
			"An unknown id, or another project's, answers 404."), s.logDetail)
}

type logDetailInput struct {
	ProjectInput
	ID string `path:"id" maxLength:"256" doc:"Log id from the id field of a log list row."`
}

type logCodeLocation struct {
	File     string `json:"file" doc:"Source file."`
	Line     uint32 `json:"line" doc:"Line number; 0 when unknown."`
	Function string `json:"function" doc:"Function name; empty when unknown."`
}

type logRequest struct {
	ID             string    `json:"id" doc:"Opaque request id for GET /api/v1/requests/{id}."`
	Timestamp      time.Time `json:"timestamp" doc:"When the request was received."`
	Method         string    `json:"method" doc:"HTTP method."`
	Path           string    `json:"path" doc:"Route template."`
	StatusCode     uint16    `json:"status_code" doc:"HTTP status code."`
	ResponseTimeMs float64   `json:"response_time_ms" doc:"Response time, in milliseconds."`
	ConsumerID     string    `json:"consumer_id" doc:"Consumer id; empty when none."`
	ConsumerName   string    `json:"consumer_name" doc:"Consumer name; empty when none."`
	Link           string    `json:"link" enum:"span,trace" doc:"How the request was found: span, by the request span id the SDK stamped on the log; trace, by the log's trace when it carries no request span id."`
	Capture        string    `json:"capture" enum:"captured,sampled_out,not_stored" doc:"What the request detail holds: captured, headers or bodies were stored; sampled_out, the SDK sent a base record without them; not_stored, the app's capture policy left them out or the bodies retention has passed."`
}

type logDetailOutput struct {
	Body struct {
		Log        logRow             `json:"log" doc:"The log, as the list shows it."`
		Attributes map[string]string  `json:"attributes" doc:"Every attribute, as text."`
		Numbers    map[string]float64 `json:"numbers" doc:"The attributes whose value is a number."`
		Payload    string             `json:"payload" doc:"Free-form payload, e.g. a stack trace; empty when none."`
		Stack      *stacktrace.Stack  `json:"stack,omitempty" doc:"An exception log's stack parsed into frames, innermost first, with uploaded source maps applied; absent otherwise."`
		Release    string             `json:"release" doc:"Release the app reported."`
		Code       *logCodeLocation   `json:"code" doc:"Where the log was written; null when the SDK did not say."`
		Request    *logRequest        `json:"request" doc:"The request the log was written in; null when none is stored."`
	}
}

func (s *Service) logDetail(ctx context.Context, in *logDetailInput) (*logDetailOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	k, err := decodeLogKey(in.ID)
	if err != nil {
		return nil, huma.Error404NotFound("log not found")
	}
	qctx, cancel := queryCtx(ctx)
	defer cancel()
	out := &logDetailOutput{}
	d := &out.Body
	var (
		app      uuid.UUID
		file, fn string
		line     uint32
		frames   string
	)
	row := s.ch.QueryRow(qctx, `SELECT `+logColumns+`, attributes, attr_number, payload, release, code_file, code_line, code_function, frames
		FROM api_logs
		WHERE project_id = ? AND timestamp = fromUnixTimestamp64Milli(?, 'UTC') AND log_id = ? AND `+logHash+` = ?
		LIMIT 1`, p.ProjectID, k.ms, k.id, k.hash)
	r, _, err := scanLogRow(row, &d.Attributes, &d.Numbers, &d.Payload, &d.Release, &file, &line, &fn, &frames)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, huma.Error404NotFound("log not found")
		}
		return nil, internalError("log detail", err)
	}
	d.Log = r
	d.Stack = s.mappedStack(qctx, p.ProjectID, frames)
	if d.Attributes == nil {
		d.Attributes = map[string]string{}
	}
	if d.Numbers == nil {
		d.Numbers = map[string]float64{}
	}
	if file != "" || fn != "" {
		d.Code = &logCodeLocation{File: file, Line: line, Function: fn}
	}
	if app, err = uuid.Parse(r.AppID); err != nil {
		return nil, internalError("log detail", err)
	}
	if d.Request, err = s.logRequest(qctx, p.ProjectID, app, r); err != nil {
		return nil, internalError("log detail", err)
	}
	return out, nil
}

// logRequest finds the request a log was written in, or nil.
func (s *Service) logRequest(ctx context.Context, project, app uuid.UUID, l logRow) (*logRequest, error) {
	if l.TraceID == "" {
		return nil, nil
	}
	q := `SELECT timestamp, span_id, method, path, status_code, response_time_ms, consumer_id, consumer_name, sampled,
		       request_payload != '' OR response_payload != '' OR request_headers != '' OR response_headers != ''
		FROM api_requests
		WHERE project_id = ? AND trace_id = ? AND timestamp >= ? AND timestamp <= ? AND `
	args := []any{project, l.TraceID, l.Timestamp.Add(-requestLookback), l.Timestamp.Add(requestLookahead)}
	link := "span"
	if l.RequestSpanID != "" {
		q += "span_id = ? LIMIT 1"
		args = append(args, l.RequestSpanID)
	} else {
		link = "trace"
		q += "app_id = ? AND timestamp <= ? ORDER BY timestamp DESC LIMIT 1"
		args = append(args, app, l.Timestamp.Add(requestLookahead))
	}
	var (
		r        logRequest
		span     string
		sampled  uint8
		captured bool
	)
	err := s.ch.QueryRow(ctx, q, args...).Scan(&r.Timestamp, &span, &r.Method, &r.Path, &r.StatusCode, &r.ResponseTimeMs,
		&r.ConsumerID, &r.ConsumerName, &sampled, &captured)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil
		}
		return nil, err
	}
	r.ID = requestID{ms: r.Timestamp.UnixMilli(), traceID: l.TraceID, spanID: span}.encode()
	r.ResponseTimeMs = round2(r.ResponseTimeMs)
	r.Link = link
	switch {
	case captured:
		r.Capture = "captured"
	case sampled == 0:
		r.Capture = "sampled_out"
	default:
		r.Capture = "not_stored"
	}
	return &r, nil
}
