package query

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/analytics/query/datasets/logs"
	"github.com/apilens/apilens/internal/analytics/query/datasets/requests"
	"github.com/apilens/apilens/internal/analytics/query/datasets/rum"
	"github.com/apilens/apilens/internal/analytics/query/datasets/spans"
	"github.com/apilens/apilens/internal/analytics/query/engine"
	"github.com/apilens/apilens/internal/analytics/query/exec"
	"github.com/apilens/apilens/internal/analytics/query/frame"
	"github.com/apilens/apilens/internal/analytics/query/schema"
	"github.com/apilens/apilens/internal/analytics/query/spec"
	"github.com/apilens/apilens/internal/platform/authn"
)

// The query engine's API (ADR 0027): one query document for every dataset,
// the registry's fields and measures for discovery, and validation without
// running. The dashboard's fixed reads move onto the same engine one by one;
// the request log's filters already render through it.

// engineState is the Service's engine, built on first use.
type engineState struct {
	once sync.Once
	eng  *engine.Engine
}

// queryEngine is the Service's engine: the core datasets (requests, logs,
// spans, rum) with their field catalogs, plus every dataset a module
// registered through pkg/apilens/query.
func (s *Service) queryEngine() *engine.Engine {
	s.engine.once.Do(func() {
		reg := schema.NewRegistry()
		reg.MustRegister(requests.Dataset(requestCatalog{s}, attrCatalog{s: s, table: "api_requests"}))
		reg.MustRegister(logs.Dataset(logAttrCatalog{s}))
		reg.MustRegister(spans.Dataset(attrCatalog{s: s, table: "api_spans"}))
		reg.MustRegister(rum.Dataset(attrCatalog{s: s, table: "rum_events"}))
		for _, d := range schema.Default.List() {
			if _, core := reg.Get(d.Name); !core {
				reg.MustRegister(*d)
			}
		}
		var ex *exec.Executor
		if s.ch != nil {
			ex = exec.New(s.ch, 8)
		}
		s.engine.eng = engine.New(reg, ex).WithClock(s.now)
	})
	return s.engine.eng
}

// requestCatalog lists the extracted request fields of a project from
// api_request_fields, the catalog behind GET /requests/fields.
type requestCatalog struct{ s *Service }

func (c requestCatalog) DynamicFields(ctx context.Context, project uuid.UUID, search string, limit int) ([]schema.DynamicField, error) {
	if c.s.ch == nil {
		return nil, nil
	}
	clauses, args := []string{"project_id = ?"}, []any{project}
	if q := strings.TrimSpace(search); q != "" {
		clauses = append(clauses, "positionCaseInsensitive(field, ?) > 0")
		args = append(args, q)
	}
	qctx, cancel, _ := exec.Context(ctx, exec.Tags{Project: project, Surface: "datasets", Workload: exec.Interactive})
	defer cancel()
	rows, err := c.s.ch.Query(qctx, `SELECT field, sum(seen) AS n, sum(numeric_seen) AS num FROM api_request_fields WHERE `+
		strings.Join(clauses, " AND ")+` GROUP BY field ORDER BY n DESC, field LIMIT ?`, append(args, min(max(limit, 1), maxFieldsListed))...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []schema.DynamicField
	for rows.Next() {
		var (
			f       schema.DynamicField
			numeric uint64
		)
		if err := rows.Scan(&f.Key, &f.Seen, &numeric); err != nil {
			return nil, err
		}
		f.Type = schema.TypeString
		if numeric > 0 && numeric == f.Seen {
			f.Type = schema.TypeNumber
		}
		out = append(out, f)
	}
	return out, rows.Err()
}

// attrCatalogWindow is how far back attrCatalog looks for attribute keys.
const attrCatalogWindow = 24 * time.Hour

// logAttrCatalog lists the log attribute keys of a project as attr.<key>,
// from api_log_fields, the catalog behind GET /logs/fields.
type logAttrCatalog struct{ s *Service }

func (c logAttrCatalog) DynamicFields(ctx context.Context, project uuid.UUID, search string, limit int) ([]schema.DynamicField, error) {
	if c.s.ch == nil {
		return nil, nil
	}
	clauses, args := []string{"project_id = ?"}, []any{project}
	if q := strings.TrimPrefix(strings.TrimSpace(search), schema.AttrPrefix); q != "" {
		clauses = append(clauses, "positionCaseInsensitive(field, ?) > 0")
		args = append(args, q)
	}
	return c.s.attrFields(ctx, project, `SELECT field, sum(seen) AS n, sum(numeric_seen) AS num FROM api_log_fields WHERE `+
		strings.Join(clauses, " AND ")+` GROUP BY field ORDER BY n DESC, field LIMIT ?`, append(args, min(max(limit, 1), maxFieldsListed)))
}

// attrCatalog lists the attribute keys a signal table's rows of the last
// attrCatalogWindow carried, as attr.<key>. Tables without a catalog table
// of their own (requests, spans, browser events) read their raw rows, under
// the executor's limits.
type attrCatalog struct {
	s     *Service
	table string // a signal table under the attribute convention; a constant, never input
}

func (c attrCatalog) DynamicFields(ctx context.Context, project uuid.UUID, search string, limit int) ([]schema.DynamicField, error) {
	if c.s.ch == nil {
		return nil, nil
	}
	clauses, args := []string{"project_id = ?", "timestamp >= ?"}, []any{project, c.s.now().Add(-attrCatalogWindow)}
	if q := strings.TrimPrefix(strings.TrimSpace(search), schema.AttrPrefix); q != "" {
		clauses = append(clauses, "positionCaseInsensitive(field, ?) > 0")
		args = append(args, q)
	}
	return c.s.attrFields(ctx, project, `SELECT field, count() AS n, countIf(mapContains(attr_number, field)) AS num FROM `+c.table+
		` ARRAY JOIN mapKeys(attributes) AS field WHERE `+strings.Join(clauses, " AND ")+` GROUP BY field ORDER BY n DESC, field LIMIT ?`,
		append(args, min(max(limit, 1), maxFieldsListed)))
}

// attrFields runs a catalog read of (key, seen, numeric seen) rows and
// lists the keys a query can name as attr.<key>: numeric when every row
// that carried the key carried a number.
func (s *Service) attrFields(ctx context.Context, project uuid.UUID, q string, args []any) ([]schema.DynamicField, error) {
	qctx, cancel, _ := exec.Context(ctx, exec.Tags{Project: project, Surface: "datasets", Workload: exec.Interactive})
	defer cancel()
	rows, err := s.ch.Query(qctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []schema.DynamicField
	for rows.Next() {
		var (
			key     string
			seen    uint64
			numeric uint64
		)
		if err := rows.Scan(&key, &seen, &numeric); err != nil {
			return nil, err
		}
		f := schema.DynamicField{Key: schema.AttrPrefix + key, Type: schema.TypeString, Seen: seen}
		if _, ok := schema.AttrKey(f.Key); !ok {
			continue // a key the query grammar cannot name
		}
		if numeric > 0 && numeric == seen {
			f.Type = schema.TypeNumber
		}
		out = append(out, f)
	}
	return out, rows.Err()
}

// principalTag names the caller in query tags.
func principalTag(ctx context.Context) string {
	p, ok := authn.FromContext(ctx)
	if !ok {
		return ""
	}
	if p.Kind == authn.KindUser {
		return "user:" + p.UserID.String()
	}
	return string(p.Kind)
}

// engineErr maps an engine error to the HTTP answer: the caller's mistakes
// are 422 with the engine's own message (it names the key and suggests a
// fix), a busy project 429, anything else 500.
func engineErr(op string, err error) error {
	switch {
	case err == nil:
		return nil
	case engine.IsInput(err):
		return huma.Error422UnprocessableEntity(err.Error())
	case errors.Is(err, exec.ErrBusy):
		return huma.NewError(http.StatusTooManyRequests, err.Error())
	}
	return internalError(op, err)
}

type runQueryInput struct {
	ProjectInput
	Body spec.Query
}

type runQueryOutput struct {
	Body *frame.Frame
}

type validateQueryInput struct {
	ProjectInput
	Estimate bool `query:"estimate" doc:"Also ask ClickHouse how many rows the query would read (EXPLAIN ESTIMATE)."`
	Body     spec.Query
}

type validateQueryOutput struct {
	Body *engine.Validation
}

// DatasetSummary is one dataset as GET /api/v1/datasets lists it.
type DatasetSummary struct {
	Name        string   `json:"name" doc:"The dataset's name, as a query's dataset names it."`
	Label       string   `json:"label" doc:"Human name."`
	Description string   `json:"description" doc:"What one record is."`
	Measures    []string `json:"measures" doc:"Measure keys an aggregation names."`
	Sources     []string `json:"sources" doc:"Tables read: the raw table first, then rollups."`
}

type datasetsOutput struct {
	Body struct {
		Datasets []DatasetSummary `json:"datasets" doc:"Every dataset a query can read, by name."`
	}
}

// FieldInfo is one field of a dataset.
type FieldInfo struct {
	Key         string   `json:"key" doc:"The key a filter, group_by or select names."`
	Label       string   `json:"label,omitempty" doc:"Human name."`
	Description string   `json:"description,omitempty" doc:"What the field holds."`
	Type        string   `json:"type" doc:"string, number, uuid, enum, bool, status or time."`
	Unit        string   `json:"unit,omitempty" doc:"ms or bytes."`
	Ops         []string `json:"ops" doc:"Operators a condition takes (engine spelling: gte and lte are the URL's gt and lt)."`
	Enum        []string `json:"enum,omitempty" doc:"The values an enum field takes."`
	Synonyms    []string `json:"synonyms,omitempty" doc:"Other words for the field."`
	Facet       bool     `json:"facet" doc:"Whether a facet query can count its values."`
	Groupable   bool     `json:"groupable" doc:"Whether group_by takes it."`
	Selectable  bool     `json:"selectable" doc:"Whether a raw read can select it."`
	Rollup      bool     `json:"rollup" doc:"Whether the rollups keep it: filtering or grouping only by such fields reads the faster rollups."`
	Dynamic     bool     `json:"dynamic" doc:"A field found in the data (body., response., query., attr.), not declared."`
	Seen        uint64   `json:"seen,omitempty" doc:"For a dynamic field: records that carried it recently (30 days for body. and log attributes, 24 hours for other attributes)."`
}

// MeasureInfo is one measure of a dataset.
type MeasureInfo struct {
	Key         string   `json:"key" doc:"The key an aggregation names."`
	Label       string   `json:"label" doc:"Human name."`
	Description string   `json:"description" doc:"What it computes."`
	Unit        string   `json:"unit,omitempty" doc:"ms or bytes."`
	Synonyms    []string `json:"synonyms,omitempty" doc:"Other words for the measure."`
	Rollup      bool     `json:"rollup" doc:"Whether the rollups can compute it."`
}

// PatternInfo is a family of dynamic fields.
type PatternInfo struct {
	Prefixes    []string `json:"prefixes" doc:"The prefixes of its keys."`
	Description string   `json:"description" doc:"What its fields are."`
	Ops         []string `json:"ops" doc:"Operators its fields take."`
}

type fieldsInput struct {
	ProjectInput
	Dataset string `path:"dataset" maxLength:"64" doc:"The dataset's name."`
	Search  string `query:"search" maxLength:"256" doc:"Only fields whose key, label or synonyms contain this text, ignoring case."`
	Dynamic bool   `query:"dynamic" default:"true" doc:"Also list the fields found in the project's data (body., response., query., attr.)."`
	Limit   int    `query:"limit" minimum:"1" maximum:"200" default:"100" doc:"Most dynamic fields to list."`
}

type fieldsOutput struct {
	Body struct {
		Dataset  string        `json:"dataset" doc:"The dataset."`
		Implicit string        `json:"implicit,omitempty" doc:"The field a bare search term in where matches."`
		Fields   []FieldInfo   `json:"fields" doc:"Declared fields, then dynamic ones, most seen first."`
		Measures []MeasureInfo `json:"measures" doc:"Named measures."`
		Patterns []PatternInfo `json:"patterns,omitempty" doc:"Families of dynamic fields, and the operators they take."`
	}
}

type fieldValuesInput struct {
	ProjectInput
	Dataset string   `path:"dataset" maxLength:"64" doc:"The dataset's name."`
	Field   string   `path:"field" maxLength:"256" doc:"A facet field, or a dynamic one (body.customer.id, attr.tenant)."`
	Range   string   `query:"range" maxLength:"8" default:"24h" doc:"A range ending now: 15m, 1h, 6h, 24h, 7d, 30d."`
	Search  string   `query:"search" maxLength:"256" doc:"Only values containing this text, ignoring case."`
	Filter  []string `query:"filter,explode" maxItems:"50" doc:"field:op:value conditions the values are counted under."`
	Limit   int      `query:"limit" minimum:"1" maximum:"200" default:"20" doc:"Most values to list."`
}

func registerQueryEngine(api huma.API, s *Service) {
	op := func(id, method, path, summary, desc string) huma.Operation {
		return huma.Operation{OperationID: id, Method: method, Path: path, Summary: summary, Description: desc + readAccess, Tags: []string{"Dashboard"}, Security: security}
	}
	huma.Register(api, op("run-query", http.MethodPost, "/api/v1/query", "Run a query",
		"Runs one query document against a dataset and answers a frame: typed columns of equal length plus how the result was read "+
			"(the source table, the window, whether rows were cut, the query id). request_type picks the shape: raw rows newest first "+
			"with a cursor, timeseries per bucket, scalar over the window (per group with group_by), or facet values with counts. "+
			"filters takes the Explore URL's field:op:value conditions; where takes an expression with AND, OR, NOT and parentheses. "+
			"Charts read the per-minute and per-hour rollups when every filter and group field is kept there, raw rows otherwise. "+
			"An unknown key, field or measure answers 422 naming it, with a suggestion when one is close."), s.runQuery)
	huma.Register(api, op("validate-query", http.MethodPost, "/api/v1/query/validate", "Check a query without running it",
		"Resolves and plans the query as run-query would and says what it would read: the dataset, the table and why, the window, "+
			"the filter as one expression and the result columns. estimate=true also asks ClickHouse how many rows it would scan."), s.validateQuery)
	huma.Register(api, op("list-datasets", http.MethodGet, "/api/v1/datasets", "List the datasets a query can read",
		"Every dataset of the query engine with its measures and tables: requests (API requests), logs (application logs), "+
			"spans (trace spans) and rum (browser events), plus any a module registered."), s.listDatasets)
	huma.Register(api, op("list-dataset-fields", http.MethodGet, "/api/v1/datasets/{dataset}/fields", "List a dataset's fields and measures",
		"The fields a query can filter, group and select by, with types, units, operators and descriptions; the named measures; and "+
			"the fields found in the project's data (body., response., query., and attributes as attr.<key>), most seen first."), s.listDatasetFields)
	huma.Register(api, op("list-field-values", http.MethodGet, "/api/v1/datasets/{dataset}/fields/{field}/values", "List the values of a field",
		"The values of one field with their counts (weighted on sampled datasets), most first, under the filter conditions given: what a filter on the "+
			"field can name. A facet query of the engine."), s.listFieldValues)
}

func (s *Service) engineRequest(ctx context.Context, surface string, w exec.Workload, q spec.Query) (engine.Request, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return engine.Request{}, err
	}
	return engine.Request{Project: p.ProjectID, Principal: principalTag(ctx), Surface: surface, Workload: w, Query: q}, nil
}

func (s *Service) runQuery(ctx context.Context, in *runQueryInput) (*runQueryOutput, error) {
	req, err := s.engineRequest(ctx, "query-api", exec.Interactive, in.Body)
	if err != nil {
		return nil, err
	}
	f, err := s.queryEngine().Run(ctx, req)
	if err != nil {
		return nil, engineErr("query", err)
	}
	return &runQueryOutput{Body: f}, nil
}

func (s *Service) validateQuery(ctx context.Context, in *validateQueryInput) (*validateQueryOutput, error) {
	req, err := s.engineRequest(ctx, "query-api", exec.Interactive, in.Body)
	if err != nil {
		return nil, err
	}
	v, err := s.queryEngine().Validate(ctx, req, in.Estimate)
	if err != nil {
		return nil, engineErr("validate query", err)
	}
	return &validateQueryOutput{Body: v}, nil
}

func (s *Service) listDatasets(ctx context.Context, _ *ProjectInput) (*datasetsOutput, error) {
	if _, err := principalFrom(ctx); err != nil {
		return nil, err
	}
	out := &datasetsOutput{}
	out.Body.Datasets = DescribeDatasets(s.queryEngine().Registry())
	return out, nil
}

// DescribeDatasets lists reg's datasets for clients.
func DescribeDatasets(reg *schema.Registry) []DatasetSummary {
	list := reg.List()
	out := make([]DatasetSummary, 0, len(list))
	for _, d := range list {
		ds := DatasetSummary{Name: d.Name, Label: d.Label, Description: d.Description, Measures: []string{}, Sources: []string{}}
		for _, m := range d.Measures {
			ds.Measures = append(ds.Measures, m.Key)
		}
		ds.Sources = append(ds.Sources, d.Raw().Table)
		for _, r := range d.Rollups() {
			ds.Sources = append(ds.Sources, r.Table)
		}
		out = append(out, ds)
	}
	return out
}

func (s *Service) listDatasetFields(ctx context.Context, in *fieldsInput) (*fieldsOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	d, ok := s.queryEngine().Registry().Get(in.Dataset)
	if !ok {
		return nil, huma.Error404NotFound("unknown dataset " + in.Dataset)
	}
	fields, err := DescribeFields(ctx, d, p.ProjectID, in.Search, in.Dynamic, in.Limit)
	if err != nil {
		return nil, internalError("dataset fields", err)
	}
	out := &fieldsOutput{}
	out.Body.Dataset, out.Body.Implicit = d.Name, d.Implicit
	out.Body.Fields = fields
	out.Body.Measures = DescribeMeasures(d)
	for _, pt := range d.Patterns {
		out.Body.Patterns = append(out.Body.Patterns, PatternInfo{Prefixes: pt.Prefixes, Description: pt.Description, Ops: ops(pt.Ops)})
	}
	return out, nil
}

func ops(o []schema.Op) []string {
	out := make([]string, len(o))
	for i, op := range o {
		out[i] = string(op)
	}
	return out
}

// DescribeFields lists d's declared fields matching search and, with dynamic,
// the project's dynamic ones.
func DescribeFields(ctx context.Context, d *schema.Dataset, project uuid.UUID, search string, dynamic bool, limit int) ([]FieldInfo, error) {
	q := strings.ToLower(strings.TrimSpace(search))
	matches := func(parts ...string) bool {
		if q == "" {
			return true
		}
		for _, p := range parts {
			if strings.Contains(strings.ToLower(p), q) {
				return true
			}
		}
		return false
	}
	out := []FieldInfo{}
	for _, f := range d.Fields {
		if !matches(append([]string{f.Key, f.Label}, f.Synonyms...)...) {
			continue
		}
		out = append(out, FieldInfo{
			Key: f.Key, Label: f.Label, Description: f.Description, Type: string(f.Type), Unit: f.Unit, Ops: ops(f.Ops), Enum: f.Enum,
			Synonyms: f.Synonyms, Facet: f.Facet != nil, Groupable: f.Group != "", Selectable: f.Select != "", Rollup: f.Rollup,
		})
	}
	if !dynamic {
		return out, nil
	}
	for _, pt := range d.Patterns {
		if pt.Catalog == nil {
			continue
		}
		dyn, err := pt.Catalog.DynamicFields(ctx, project, search, limit)
		if err != nil {
			return nil, err
		}
		for _, f := range dyn {
			out = append(out, FieldInfo{Key: f.Key, Type: string(f.Type), Ops: ops(pt.Ops), Facet: true, Dynamic: true, Seen: f.Seen})
		}
	}
	return out, nil
}

// DescribeMeasures lists d's measures.
func DescribeMeasures(d *schema.Dataset) []MeasureInfo {
	out := make([]MeasureInfo, 0, len(d.Measures))
	for _, m := range d.Measures {
		out = append(out, MeasureInfo{Key: m.Key, Label: m.Label, Description: m.Description, Unit: m.Unit, Synonyms: m.Synonyms, Rollup: m.Rollup != ""})
	}
	return out
}

func (s *Service) listFieldValues(ctx context.Context, in *fieldValuesInput) (*runQueryOutput, error) {
	req, err := s.engineRequest(ctx, "field-values", exec.Interactive, spec.Query{
		Dataset: in.Dataset, RequestType: spec.Facet, Time: spec.Time{Range: in.Range}, Filters: in.Filter,
		GroupBy: []string{in.Field}, Search: in.Search, Limit: in.Limit,
	})
	if err != nil {
		return nil, err
	}
	f, err := s.queryEngine().Run(ctx, req)
	if err != nil {
		return nil, engineErr("field values", err)
	}
	return &runQueryOutput{Body: f}, nil
}
