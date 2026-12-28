package query

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/google/uuid"
)

type traceSpanInput struct {
	TraceReadInput
	SpanID string `path:"span_id" pattern:"^[0-9a-f]{16}$" example:"00f067aa0ba902b7" doc:"Span id (16 lowercase hex characters)."`
}

type traceSpanOutput struct {
	Body struct {
		TraceID string  `json:"trace_id" doc:"The trace id asked for."`
		Span    spanOut `json:"span" doc:"The span, with everything stored for it."`
	}
}

func (s *Service) traceSpan(ctx context.Context, in *traceSpanInput) (*traceSpanOutput, error) {
	out := &traceSpanOutput{}
	out.Body.TraceID = in.TraceID
	_, err := s.readTrace(ctx, in.TraceReadInput, "no such span for this trace in the project",
		func(ctx context.Context, project uuid.UUID, b traceBounds) (bool, error) {
			where, args, err := traceWhere(project, in.TraceID, b)
			if err != nil {
				return false, internalError("trace span", err)
			}
			var (
				sp                    = &out.Body.Span
				eventTimes            []time.Time
				eventNames            []string
				eventAttrs            []map[string]string
				linkTraces, linkSpans []string
			)
			err = s.ch.QueryRow(ctx, `
				SELECT span_id, parent_span_id, name, kind, service_name, timestamp, duration_ms, status, status_code,
				       status_message, attributes, events.time, events.name, events.attributes, links.trace_id, links.span_id
				FROM api_spans WHERE `+where+` AND span_id = ? ORDER BY timestamp LIMIT 1`, append(args, in.SpanID)...).
				Scan(&sp.SpanID, &sp.ParentSpanID, &sp.Name, &sp.Kind, &sp.ServiceName, &sp.Start, &sp.DurationMs, &sp.Status, &sp.StatusCode,
					&sp.StatusMessage, &sp.Attributes, &eventTimes, &eventNames, &eventAttrs, &linkTraces, &linkSpans)
			if errors.Is(err, sql.ErrNoRows) {
				return false, nil
			}
			if err != nil {
				return false, internalError("trace span", err)
			}
			sp.Start, sp.Attributes = sp.Start.UTC(), nonNilAttrs(sp.Attributes)
			sp.Events, sp.Links = zipSpanEvents(eventTimes, eventNames, eventAttrs), zipSpanLinks(linkTraces, linkSpans)
			return true, nil
		})
	if err != nil {
		return nil, err
	}
	return out, nil
}
