package query

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
)

// Request fields: the field catalog behind the filter bar's suggestions.
// Ingest extracts each request's query parameters and JSON or form body
// fields (package fields); api_request_fields counts them per project,
// endpoint and day, for the last 30 days. Nothing is configured per API: a
// field is listed once requests carry it.

// maxFieldsListed bounds one read of the catalog.
const maxFieldsListed = 200

func registerRequestFields(api huma.API, s *Service) {
	huma.Register(api, huma.Operation{
		OperationID: "list-request-fields", Method: http.MethodGet, Path: "/api/v1/requests/fields",
		Summary: "Request fields: the searchable fields seen in the project's requests",
		Description: "The fields extracted from the project's requests in the last 30 days, most seen first: query.<name> (URL " +
			"query parameters), body.<path> (request body) and response.<path> (response body), as filter conditions name them. " +
			"method and path narrow to one endpoint; search keeps fields containing it, ignoring case; namespace keeps one of " +
			"query, body or response. type is number when every value seen was a number." + readAccess,
		Tags: []string{"Dashboard"}, Security: security,
	}, s.requestFields)
}

type requestFieldsInput struct {
	ProjectInput
	Method    string `query:"method" pattern:"^$|^[A-Za-z]{1,16}$" example:"POST" doc:"Only the fields of this endpoint's method (with path)."`
	Path      string `query:"path" maxLength:"1024" example:"/orders" doc:"Only the fields of this route template."`
	Namespace string `query:"namespace" enum:"query,body,response" doc:"Only fields of this namespace."`
	Search    string `query:"search" maxLength:"256" doc:"Only fields whose path contains this text, ignoring case."`
	Limit     int    `query:"limit" minimum:"1" maximum:"200" default:"100" doc:"Most fields to list."`
}

type requestField struct {
	Field    string    `json:"field" doc:"The field as a filter condition names it, e.g. body.customer.id."`
	Type     string    `json:"type" enum:"string,number" doc:"number when every value seen was a number, else string."`
	Seen     uint64    `json:"seen" doc:"Requests that carried the field in the last 30 days."`
	LastSeen time.Time `json:"last_seen" doc:"When a request last carried it."`
}

type requestFieldsOutput struct {
	Body struct {
		Fields []requestField `json:"fields" doc:"Most seen first, then by field."`
	}
}

func (s *Service) requestFields(ctx context.Context, in *requestFieldsInput) (*requestFieldsOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	clauses := []string{"project_id = ?"}
	args := []any{p.ProjectID}
	if in.Method != "" {
		clauses = append(clauses, "method = ?")
		args = append(args, strings.ToUpper(in.Method))
	}
	if in.Path != "" {
		clauses = append(clauses, "path = ?")
		args = append(args, in.Path)
	}
	if in.Namespace != "" {
		clauses = append(clauses, "(startsWith(field, ?) OR startsWith(field, ?))")
		args = append(args, in.Namespace+".", in.Namespace+"[]")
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
		FROM api_request_fields
		WHERE `+strings.Join(clauses, " AND ")+`
		GROUP BY field ORDER BY n DESC, field LIMIT ?`, append(args, limit)...)
	if err != nil {
		return nil, internalError("request fields", err)
	}
	defer func() { _ = rows.Close() }()
	out := &requestFieldsOutput{}
	out.Body.Fields = []requestField{}
	for rows.Next() {
		var (
			f       requestField
			numeric uint64
		)
		if err := rows.Scan(&f.Field, &f.Seen, &numeric, &f.LastSeen); err != nil {
			return nil, internalError("request fields", err)
		}
		f.Type = "string"
		if numeric > 0 && numeric == f.Seen {
			f.Type = "number"
		}
		out.Body.Fields = append(out.Body.Fields, f)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("request fields", err)
	}
	return out, nil
}
