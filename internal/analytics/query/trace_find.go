package query

import (
	"context"
	"strings"
	"unicode/utf8"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
)

const (
	// minTraceFindChars is the shortest text worth searching a trace for.
	minTraceFindChars = 2
	// maxTraceMatches caps the span ids a search answers.
	maxTraceMatches = 1000
)

type traceFindInput struct {
	TraceReadInput
	Q string `query:"q" required:"true" minLength:"2" maxLength:"256" doc:"Text to find, in any letter case: part of a span name, of an attribute name or value, or of an exception's type or message."`
}

type traceFindOutput struct {
	Body struct {
		TraceID string   `json:"trace_id" doc:"The trace id asked for."`
		SpanIDs []string `json:"span_ids" nullable:"false" doc:"Spans that match, oldest first (at most 1000)."`
		Total   uint64   `json:"total" doc:"How many stored spans of the trace match, listed here or not. A match may be past the 10,000 spans GET /api/v1/traces/{trace_id}/spans answers."`
	}
}

func (s *Service) traceFind(ctx context.Context, in *traceFindInput) (*traceFindOutput, error) {
	q := strings.TrimSpace(in.Q)
	if utf8.RuneCountInString(q) < minTraceFindChars {
		return nil, huma.Error422UnprocessableEntity("q must have at least 2 characters")
	}
	out := &traceFindOutput{}
	d := &out.Body
	d.TraceID, d.SpanIDs = in.TraceID, []string{}
	err := s.readTrace(ctx, in.TraceReadInput, "no spans for this trace in the project",
		func(ctx context.Context, project uuid.UUID, b traceBounds) (bool, error) {
			where, args, err := traceWhere(project, in.TraceID, b)
			if err != nil {
				return false, internalError("trace search", err)
			}
			match, matchArgs := traceMatch(q, where, args)
			var stored uint64
			if err := s.ch.QueryRow(ctx, `SELECT count() AS s_count, uniqExactIf(span_id, `+match+`) AS s_matches FROM api_spans WHERE `+where,
				append(append([]any{}, matchArgs...), args...)...).Scan(&stored, &d.Total); err != nil {
				return false, internalError("trace search count", err)
			}
			if stored == 0 || d.Total == 0 {
				return stored > 0, nil
			}
			rows, err := s.ch.Query(ctx, `SELECT span_id FROM api_spans WHERE `+where+` AND `+match+`
				GROUP BY span_id ORDER BY min(timestamp), span_id LIMIT ?`,
				append(append(append([]any{}, args...), matchArgs...), maxTraceMatches)...)
			if err != nil {
				return false, internalError("trace search", err)
			}
			defer func() { _ = rows.Close() }()
			for rows.Next() {
				var id string
				if err := rows.Scan(&id); err != nil {
					return false, internalError("trace search scan", err)
				}
				d.SpanIDs = append(d.SpanIDs, id)
			}
			return true, wrapErr("trace search rows", rows.Err())
		})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// traceMatch is the condition of a span that matches q: its name, an
// attribute, or its exception's type or message. An exception is stored as an
// event of the span, as a log that names the span, or as both, so both are
// read; where and args are the trace's own filter, which the logs share.
// Stack traces are left out: their files and code lines match too much.
func traceMatch(q, where string, args []any) (string, []any) {
	const (
		name = `positionCaseInsensitiveUTF8(name, ?) > 0`
		attr = `arrayExists((k, v) -> k != 'exception.stacktrace' AND (positionCaseInsensitiveUTF8(k, ?) > 0 OR positionCaseInsensitiveUTF8(v, ?) > 0),
			mapKeys(attributes), mapValues(attributes))`
		event = `arrayExists((n, a) -> n = '` + exceptionEvent + `' AND positionCaseInsensitiveUTF8(concat(a['exception.type'],
			if(a['exception.type'] != '' AND a['exception.message'] != '', ': ', ''), a['exception.message']), ?) > 0,
			events.name, events.attributes)`
	)
	logs := `span_id IN (SELECT span_id FROM api_logs WHERE ` + where + ` AND logger_name = ? AND span_id != ''
			AND (positionCaseInsensitiveUTF8(message, ?) > 0 OR positionCaseInsensitiveUTF8(attributes['exception.type'], ?) > 0))`
	out := append([]any{q, q, q, q}, args...)
	return "(" + name + " OR " + attr + " OR " + event + " OR " + logs + ")", append(out, exceptionLogger, q, q)
}
