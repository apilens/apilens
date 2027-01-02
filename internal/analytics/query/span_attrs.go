package query

import (
	"context"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
)

// Span attribute conditions: `attr=key:op:value`, repeated, all of which a
// stored span must meet. On GET /api/v1/spans they narrow the spans; on the
// trace reads they keep the traces that have such a span. GET
// /api/v1/spans/attributes suggests the keys and values to pick from.

// spanAttrMax bounds the conditions of one read.
const spanAttrMax = 10

// spanAttrKey is what a key may be: an attribute name as SDKs write them
// (db.statement, http.status_code, user.id, messaging.destination.name).
var spanAttrKey = regexp.MustCompile(`^[A-Za-z0-9_.\-/@]{1,128}$`)

// spanAttrCond is one condition on a span's attributes.
type spanAttrCond struct {
	key, op, value string
}

// parseSpanAttrs reads `key:op:value` conditions. op is eq, neq, contains or
// exists; exists takes no value. The value is everything after the second
// colon, so it may hold colons of its own.
func parseSpanAttrs(raw []string) ([]spanAttrCond, error) {
	if len(raw) > spanAttrMax {
		return nil, huma.Error422UnprocessableEntity("at most 10 attr conditions")
	}
	out := make([]spanAttrCond, 0, len(raw))
	for _, r := range raw {
		parts := strings.SplitN(r, ":", 3)
		if len(parts) < 2 || !spanAttrKey.MatchString(parts[0]) {
			return nil, huma.Error422UnprocessableEntity("attr must be key:op:value with a key of letters, digits and . _ - / @")
		}
		c := spanAttrCond{key: parts[0], op: parts[1]}
		if len(parts) == 3 {
			c.value = parts[2]
		}
		switch c.op {
		case "exists":
			c.value = ""
		case "eq", "neq", "contains":
			if c.value == "" {
				return nil, huma.Error422UnprocessableEntity("attr " + c.key + ":" + c.op + " needs a value")
			}
			if len(c.value) > 1024 {
				return nil, huma.Error422UnprocessableEntity("attr values are at most 1024 characters")
			}
		default:
			return nil, huma.Error422UnprocessableEntity("attr op must be eq, neq, contains or exists")
		}
		out = append(out, c)
	}
	return out, nil
}

// spanAttrSQL is the conditions as " AND ..." over api_spans' attributes map,
// with their arguments. neq keeps a span without the key too (its value is
// not the one given).
func spanAttrSQL(conds []spanAttrCond) (string, []any) {
	var b strings.Builder
	var args []any
	for _, c := range conds {
		switch c.op {
		case "eq":
			b.WriteString(" AND attributes[?] = ?")
			args = append(args, c.key, c.value)
		case "neq":
			b.WriteString(" AND attributes[?] != ?")
			args = append(args, c.key, c.value)
		case "contains":
			b.WriteString(" AND positionCaseInsensitiveUTF8(attributes[?], ?) > 0")
			args = append(args, c.key, c.value)
		case "exists":
			b.WriteString(" AND mapContains(attributes, ?)")
			args = append(args, c.key)
		}
	}
	return b.String(), args
}

// spanAttrScan bounds the spans the suggestions read: the newest of the window
// are enough to name the keys and values people filter by.
const spanAttrScan = 20000

type spanAttrsInput struct {
	RangeInput
	WindowInput
	SpanFilterInput
	Key    string `query:"key" maxLength:"128" doc:"List the values of this attribute instead of the keys."`
	Search string `query:"q" maxLength:"256" doc:"Only keys (or, with key, values) that contain this text, any letter case."`
	Limit  int    `query:"limit" minimum:"1" maximum:"50" default:"20" doc:"Most keys or values to return, the most spans first."`
}

type spanAttrCount struct {
	Value string `json:"value" doc:"The key, or with key, the value (cut to 200 characters)."`
	Spans uint64 `json:"spans" doc:"Spans of the newest read that carry it."`
}

type spanAttrsOutput struct {
	Body struct {
		Range   string          `json:"range" doc:"Time range of the response."`
		From    time.Time       `json:"from" doc:"Start of the window (inclusive)."`
		To      time.Time       `json:"to" doc:"End of the window (exclusive)."`
		Key     string          `json:"key" doc:"The key whose values these are; empty when these are keys."`
		Values  []spanAttrCount `json:"values" nullable:"false" doc:"Keys or values, the most spans first."`
		Sampled bool            `json:"sampled" doc:"True when the window held more spans than were read, so counts cover the newest of them."`
	}
}

func (s *Service) spanAttrs(ctx context.Context, in *spanAttrsInput) (*spanAttrsOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	w, err := resolveTrafficWindow(in.Range, in.From, in.To, s.now())
	if err != nil {
		return nil, err
	}
	if in.Key != "" && !spanAttrKey.MatchString(in.Key) {
		return nil, huma.Error422UnprocessableEntity("key must be letters, digits and . _ - / @")
	}
	f := in.SpanFilterInput
	// The key's own condition is left out, so its other values stay listed.
	if in.Key != "" {
		kept := f.Attr[:0:0]
		for _, a := range f.Attr {
			if !strings.HasPrefix(a, in.Key+":") {
				kept = append(kept, a)
			}
		}
		f.Attr = kept
	}
	where, args, err := spanWhere(p.ProjectID, in.Env, w, &f, true)
	if err != nil {
		return nil, err
	}
	out := &spanAttrsOutput{}
	b := &out.Body
	b.Range, b.From, b.To, b.Key, b.Values = w.name, w.from, w.to, in.Key, []spanAttrCount{}

	// The newest matching spans only: enough to name what people filter by, cheap on a busy window.
	inner := `SELECT attributes FROM api_spans WHERE ` + where + ` ORDER BY timestamp DESC LIMIT ?`
	innerArgs := append(append([]any{}, args...), spanAttrScan)
	var q string
	var qargs []any
	cond := "1"
	if in.Key == "" {
		q = `SELECT arrayJoin(mapKeys(attributes)) AS item FROM (` + inner + `)`
		qargs = innerArgs
	} else {
		q = `SELECT substring(attributes[?], 1, 200) AS item FROM (` + inner + `) WHERE mapContains(attributes, ?)`
		qargs = append(append([]any{in.Key}, innerArgs...), in.Key)
	}
	if t := strings.TrimSpace(in.Search); t != "" {
		cond = "positionCaseInsensitiveUTF8(item, ?) > 0"
		qargs = append(qargs, t)
	}
	q = `SELECT item, count() AS n FROM (` + q + `) WHERE ` + cond + ` GROUP BY item ORDER BY n DESC, item LIMIT ?`
	qargs = append(qargs, in.Limit)

	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	var seen uint64
	if err := s.ch.QueryRow(qctx, `SELECT count() FROM (SELECT 1 FROM api_spans WHERE `+where+` LIMIT ?)`, append(append([]any{}, args...), spanAttrScan+1)...).Scan(&seen); err != nil {
		return nil, internalError("span attributes count", err)
	}
	b.Sampled = seen > spanAttrScan
	rows, err := s.ch.Query(qctx, q, qargs...)
	if err != nil {
		return nil, internalError("span attributes", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var c spanAttrCount
		if err := rows.Scan(&c.Value, &c.Spans); err != nil {
			return nil, internalError("span attributes scan", err)
		}
		b.Values = append(b.Values, c)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("span attributes rows", err)
	}
	return out, nil
}

func registerSpanAttrs(api huma.API, s *Service) {
	huma.Register(api, huma.Operation{
		OperationID: "get-span-attributes",
		Method:      http.MethodGet,
		Path:        "/api/v1/spans/attributes",
		Summary:     "Span attribute keys or values, with counts",
		Description: "For the attr filter of the span and trace reads: the attribute keys of the stored spans that match the filters " +
			"(or, with key, that key's values), the most spans first. Reads the newest 20,000 matching spans of the window; " +
			"sampled says when there were more. A key's own attr condition is left out, so its other values stay listed." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.spanAttrs)
}
