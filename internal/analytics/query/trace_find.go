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
		TraceID      string   `json:"trace_id" doc:"The trace id asked for."`
		SpanIDs      []string `json:"span_ids" nullable:"false" doc:"Spans that match, oldest first (at most 1000)."`
		Total        uint64   `json:"total" doc:"How many stored spans of the trace match, listed here or not. A match may be past the 10,000 spans GET /api/v1/traces/{trace_id}/spans answers."`
		RangeLimited bool     `json:"range_limited" doc:"True when only rows within a day of start were read, so the trace may have more than is answered here; read it without start for all of it. False without start, and when nothing was found near start and every stored day was read."`
	}
}

func (s *Service) traceFind(ctx context.Context, in *traceFindInput) (*traceFindOutput, error) {
	q := strings.TrimSpace(in.Q)
	if utf8.RuneCountInString(q) < minTraceFindChars {
		return nil, huma.Error422UnprocessableEntity("q must have at least 2 characters")
	}
	out := &traceFindOutput{}
	d := &out.Body
	d.TraceID = in.TraceID
	limited, err := s.readTrace(ctx, in.TraceReadInput, "no spans for this trace in the project",
		func(ctx context.Context, project uuid.UUID, b traceBounds) (bool, error) {
			where, args, err := traceWhere(project, in.TraceID, b)
			if err != nil {
				return false, internalError("trace search", err)
			}
			match, matchArgs := traceMatch(q, where, args)
			// One read answers whether the trace has spans, how many match and the
			// first ids, so the spans and logs are searched once. A span stored
			// twice counts once, at its first match.
			var stored uint64
			err = s.ch.QueryRow(ctx, `
				SELECT sum(s_rows) AS s_stored, countIf(s_hit) AS s_matches,
				       arrayMap(m -> m.2, arraySlice(arraySort(groupArrayIf((s_first, s_id), s_hit)), 1, ?)) AS s_ids
				FROM (
					SELECT s_id, count() AS s_rows, max(s_match) AS s_hit, minIf(s_time, s_match) AS s_first
					FROM (SELECT span_id AS s_id, timestamp AS s_time, `+match+` AS s_match FROM api_spans WHERE `+where+`)
					GROUP BY s_id
				)`, append(append([]any{maxTraceMatches}, matchArgs...), args...)...).Scan(&stored, &d.Total, &d.SpanIDs)
			if err != nil {
				return false, internalError("trace search", err)
			}
			if d.SpanIDs == nil {
				d.SpanIDs = []string{}
			}
			return stored > 0, nil
		})
	if err != nil {
		return nil, err
	}
	d.RangeLimited = limited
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
