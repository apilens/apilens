package query

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
)

// Log facets and fields (ADR 0025): how many of the filtered logs carry each
// value of one field, for the field list beside the log, and the attribute
// keys seen in the project's logs, for the filter bar's suggestions.

// logFacetColumns are the facet fields of the logs: the expression each
// groups by, the name shown beside the value, and what "none" is.
var logFacetColumns = map[string]struct{ value, label, nonEmpty, search string }{
	"level":    {value: "level"},
	"app":      {value: "toString(app_id)"},
	"env":      {value: "environment"},
	"logger":   {value: "logger_name", nonEmpty: "logger_name != ''", search: "logger_name ILIKE ?"},
	"origin":   {value: "origin", nonEmpty: "origin != ''"},
	"endpoint": {value: "concat(endpoint_method, ' ', endpoint_path)", nonEmpty: "endpoint_path != ''", search: "endpoint_path ILIKE ?"},
	"status":   {value: "toString(status_code)", nonEmpty: "status_code != 0"},
	"consumer": {value: "consumer_id", label: "argMaxIf(consumer_name, timestamp, consumer_name != '')", nonEmpty: "consumer_id != ''", search: "(consumer_id ILIKE ? OR consumer_name ILIKE ?)"},
	"release":  {value: "release", nonEmpty: "release != ''", search: "release ILIKE ?"},
	"template": {value: "message_template", nonEmpty: "message_template != ''", search: "message_template ILIKE ?"},
}

func registerLogFacets(api huma.API, s *Service) {
	huma.Register(api, logsOp("list-log-facets", "/api/v1/logs/facets", "Log facets: logs per value of one field of the filtered logs",
		"How many logs of the filtered list carry each value of field (level, app, env, logger, origin, endpoint, status, "+
			"consumer, release, template, or attr.<key>), most first, at most limit values. The conditions on field itself "+
			"are left out, so every value is counted under the other filters. search keeps values containing it, ignoring "+
			"case. offset pages a long list; has_more says whether values follow. filter: "+logFilterDoc), s.logFacets)
	huma.Register(api, logsOp("list-log-fields", "/api/v1/logs/fields", "Log fields: the attribute keys seen in the project's logs",
		"The attribute keys of the project's logs in the last 30 days, most seen first, as attr.<key> filter conditions name "+
			"them. app narrows to one app; search keeps keys containing it, ignoring case. type is number when every value "+
			"seen was a number."), s.logFields)
}

type logFacetsInput struct {
	LogsFilter
	Field  string `query:"field" required:"true" maxLength:"128" pattern:"^(level|app|env|logger|origin|endpoint|status|consumer|release|template|attr\\..+)$" example:"level" doc:"The field to count values of."`
	Search string `query:"search" maxLength:"256" doc:"Only values containing this text, ignoring case."`
	Limit  int    `query:"limit" minimum:"1" maximum:"50" default:"10" doc:"Most values to list."`
	Offset int    `query:"offset" minimum:"0" maximum:"1000" default:"0" doc:"Values to skip, in the same order, to page a long list."`
}

type logFacetsOutput struct {
	Body struct {
		Field   string       `json:"field" doc:"The field counted."`
		Values  []facetValue `json:"values" doc:"Most logs first, then by value."`
		HasMore bool         `json:"has_more" doc:"Whether more values follow this page."`
	}
}

func (s *Service) logFacets(ctx context.Context, in *logFacetsInput) (*logFacetsOutput, error) {
	f := in.LogsFilter
	if in.Field == "env" {
		f.Env = ""
	}
	if in.Field == "app" {
		f.App = ""
	}
	where, args, _, _, err := f.where(ctx, s.now(), withoutField(in.Filter, in.Field))
	if err != nil {
		return nil, err
	}
	limit := min(max(in.Limit, 1), maxFacetValues)
	offset := min(max(in.Offset, 0), maxFacetOffset)
	search := strings.TrimSpace(in.Search)
	var q string
	if key, ok := attrKey(in.Field); ok {
		where += " AND mapContains(attributes, ?)"
		args = append(args, key)
		if search != "" {
			where += " AND positionCaseInsensitiveUTF8(attributes[?], ?) > 0"
			args = append(args, key, search)
		}
		q = `SELECT attributes[?] AS v, '' AS l, count() AS n FROM api_logs WHERE ` + where +
			` GROUP BY v ORDER BY n DESC, v LIMIT ? OFFSET ?`
		args = append([]any{key}, args...)
	} else {
		col, ok := logFacetColumns[in.Field]
		if !ok {
			return nil, huma.Error422UnprocessableEntity(fmt.Sprintf("unknown facet field %q", in.Field))
		}
		if col.nonEmpty != "" {
			where += " AND " + col.nonEmpty
		}
		if search != "" && col.search != "" {
			where += " AND " + col.search
			for range strings.Count(col.search, "?") {
				args = append(args, likeContains(search))
			}
		}
		label := "''"
		if col.label != "" {
			label = col.label
		}
		// col comes from logFacetColumns, never from input.
		q = fmt.Sprintf(`SELECT %s AS v, %s AS l, count() AS n FROM api_logs WHERE %s GROUP BY v ORDER BY n DESC, v LIMIT ? OFFSET ?`,
			col.value, label, where)
	}
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	rows, err := s.ch.Query(qctx, q, append(args, limit+1, offset)...)
	if err != nil {
		return nil, internalError("log facets", err)
	}
	defer func() { _ = rows.Close() }()
	out := &logFacetsOutput{}
	out.Body.Field = in.Field
	out.Body.Values = []facetValue{}
	for rows.Next() {
		var v facetValue
		if err := rows.Scan(&v.Value, &v.Label, &v.Count); err != nil {
			return nil, internalError("log facets", err)
		}
		out.Body.Values = append(out.Body.Values, v)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("log facets", err)
	}
	if len(out.Body.Values) > limit {
		out.Body.Values = out.Body.Values[:limit]
		out.Body.HasMore = true
	}
	return out, nil
}

type logFieldsInput struct {
	ProjectInput
	App    string `query:"app" format:"uuid" doc:"Only the keys of this app's logs."`
	Search string `query:"search" maxLength:"256" doc:"Only keys containing this text, ignoring case."`
	Limit  int    `query:"limit" minimum:"1" maximum:"200" default:"100" doc:"Most keys to list."`
}

type logField struct {
	Field    string    `json:"field" doc:"The key as a filter condition names it: attr.<key>."`
	Type     string    `json:"type" enum:"string,number" doc:"number when every value seen was a number, else string."`
	Seen     uint64    `json:"seen" doc:"Logs that carried the key in the last 30 days."`
	LastSeen time.Time `json:"last_seen" doc:"When a log last carried it."`
}

type logFieldsOutput struct {
	Body struct {
		Fields []logField `json:"fields" doc:"Most seen first, then by key."`
	}
}

func (s *Service) logFields(ctx context.Context, in *logFieldsInput) (*logFieldsOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	clauses := []string{"project_id = ?"}
	args := []any{p.ProjectID}
	if in.App != "" {
		id, err := uuid.Parse(in.App)
		if err != nil {
			return nil, huma.Error422UnprocessableEntity("app must be a UUID")
		}
		clauses = append(clauses, "app_id = ?")
		args = append(args, id)
	}
	if q := strings.TrimSpace(in.Search); q != "" {
		clauses = append(clauses, "positionCaseInsensitive(field, ?) > 0")
		args = append(args, q)
	}
	limit := min(max(in.Limit, 1), maxFieldsListed)
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	rows, err := s.ch.Query(qctx, `
		SELECT field, sum(seen) AS n, sum(numeric_seen) AS num, max(last_seen) AS last
		FROM api_log_fields
		WHERE `+strings.Join(clauses, " AND ")+`
		GROUP BY field ORDER BY n DESC, field LIMIT ?`, append(args, limit)...)
	if err != nil {
		return nil, internalError("log fields", err)
	}
	defer func() { _ = rows.Close() }()
	out := &logFieldsOutput{}
	out.Body.Fields = []logField{}
	for rows.Next() {
		var (
			f       logField
			numeric uint64
		)
		if err := rows.Scan(&f.Field, &f.Seen, &numeric, &f.LastSeen); err != nil {
			return nil, internalError("log fields", err)
		}
		f.Field = "attr." + f.Field
		f.Type = "string"
		if numeric > 0 && numeric == f.Seen {
			f.Type = "number"
		}
		out.Body.Fields = append(out.Body.Fields, f)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("log fields", err)
	}
	return out, nil
}
