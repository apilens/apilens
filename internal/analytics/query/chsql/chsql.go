// Package chsql renders a planned query as ClickHouse SQL and its arguments.
//
// It is the only printer of query SQL, and it makes the tenant guard
// structural: every scan it writes goes through scan(), which puts
// `<tenant> = ?` first in the WHERE clause and refuses to render without a
// project. Identifiers come only from the registry (fixed expressions) and
// from names resolve has checked; every value is a bound argument.
package chsql

import (
	"fmt"
	"strconv"
	"strings"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/analytics/query/filter"
	"github.com/apilens/apilens/internal/analytics/query/plan"
	"github.com/apilens/apilens/internal/analytics/query/schema"
	"github.com/apilens/apilens/internal/analytics/query/spec"
)

// Column describes one result column.
type Column struct {
	Name string
	Type schema.Type
	Unit string
	Role string // time, group, measure, field, cursor, label, count
}

// Statement is rendered SQL with its arguments, in placeholder order.
type Statement struct {
	SQL     string
	Args    []any
	Columns []Column
}

// ErrNoProject is returned for a query without a project: nothing renders
// unscoped.
var ErrNoProject = fmt.Errorf("chsql: no project; every scan is tenant-guarded")

// Scope is the guarded start of a WHERE clause for hand-written queries that
// stay outside the engine: the tenant predicate first, then the window.
func Scope(ds *schema.Dataset, src schema.Source, project uuid.UUID, from, to any) ([]string, []any, error) {
	if project == uuid.Nil {
		return nil, nil, ErrNoProject
	}
	return []string{ds.Tenant + " = ?", src.Time + " >= ?", src.Time + " < ?"}, []any{project, from, to}, nil
}

// Where renders a filter as the WHERE clauses that follow a scope: the
// top-level terms one clause each, in order, as the legacy request filter
// wrote them. rollup is whether the source is a rollup.
func Where(e filter.And, fields map[string]*schema.Field) ([]string, []any, error) {
	var (
		clauses []string
		args    []any
	)
	for _, t := range e.Terms {
		sql, a, err := expr(t, fields)
		if err != nil {
			return nil, nil, err
		}
		clauses = append(clauses, sql)
		args = append(args, a...)
	}
	return clauses, args, nil
}

func expr(e filter.Expr, fields map[string]*schema.Field) (string, []any, error) {
	switch x := e.(type) {
	case filter.And:
		if len(x.Terms) == 0 {
			return "1", nil, nil
		}
		cl, args, err := Where(x, fields)
		if err != nil {
			return "", nil, err
		}
		if len(cl) == 1 {
			return cl[0], args, nil
		}
		return "(" + strings.Join(cl, " AND ") + ")", args, nil
	case filter.Or:
		if len(x.Terms) == 0 {
			return "0", nil, nil
		}
		var (
			parts []string
			args  []any
		)
		for _, t := range x.Terms {
			sql, a, err := expr(t, fields)
			if err != nil {
				return "", nil, err
			}
			parts = append(parts, sql)
			args = append(args, a...)
		}
		if len(parts) == 1 {
			return parts[0], args, nil
		}
		return "(" + strings.Join(parts, " OR ") + ")", args, nil
	case filter.Not:
		sql, args, err := expr(x.Term, fields)
		if err != nil {
			return "", nil, err
		}
		return "NOT (" + sql + ")", args, nil
	case filter.Cond:
		f := fields[x.Field]
		if f == nil {
			return "", nil, fmt.Errorf("chsql: field %q was not resolved", x.Field)
		}
		sql, args, err := Cond(x, f)
		if err != nil {
			return "", nil, err
		}
		if x.Op.Negated() {
			return "NOT (" + sql + ")", args, nil
		}
		return sql, args, nil
	case filter.Search:
		return "", nil, fmt.Errorf("chsql: search term %q was not resolved", x.Text)
	}
	return "", nil, fmt.Errorf("chsql: unknown expression %T", e)
}

// LikeContains is a case-insensitive LIKE pattern matching s anywhere, with
// the LIKE metacharacters of s escaped.
func LikeContains(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return "%" + r.Replace(s) + "%"
}

func cmp(op schema.Op) string {
	switch op {
	case schema.OpGt:
		return ">"
	case schema.OpGte:
		return ">="
	case schema.OpLt:
		return "<"
	}
	return "<="
}

// Cond renders one condition in its positive form (neq as eq, ncontains as
// contains); the caller negates.
func Cond(c filter.Cond, f *schema.Field) (string, []any, error) {
	if err := filter.Check(c, f); err != nil {
		return "", nil, err
	}
	op := c.Op.Positive()
	v := c.Value()
	if f.Match == schema.MatchExtracted {
		return extracted(c, f, op)
	}
	if f.Match == schema.MatchAttribute {
		return attribute(c, f, op)
	}
	if op == schema.OpExists {
		return exists(f), nil, nil
	}
	col := f.Columns[0]
	switch f.Match {
	case schema.MatchRoute:
		if op == schema.OpContains {
			pat := LikeContains(v)
			return "(" + f.Columns[0] + " ILIKE ? OR " + f.Columns[1] + " ILIKE ?)", []any{pat, pat}, nil
		}
		// A route template matches exactly, any other path also the raw URLs containing it.
		if plan.RouteTemplate(v) {
			return col + " = ?", []any{v}, nil
		}
		return "(" + f.Columns[0] + " = ? OR " + f.Columns[1] + " ILIKE ?)", []any{v, LikeContains(v)}, nil
	case schema.MatchTextAny:
		parts := make([]string, len(f.Columns))
		args := make([]any, len(f.Columns))
		for i, c := range f.Columns {
			if op == schema.OpContains {
				parts[i], args[i] = c+" ILIKE ?", LikeContains(v)
			} else {
				parts[i], args[i] = c+" = ?", v
			}
		}
		return "(" + strings.Join(parts, " OR ") + ")", args, nil
	case schema.MatchUpper:
		return col + " = ?", []any{strings.ToUpper(v)}, nil
	case schema.MatchUUID:
		id, _ := uuid.Parse(v)
		return col + " = ?", []any{id}, nil
	case schema.MatchStatus:
		ranges, _ := filter.ParseStatus(v)
		return statusRanges(col, ranges)
	case schema.MatchLevel:
		r := filter.LevelRanges[strings.ToLower(v)]
		return statusRanges(col, []filter.StatusRange{r})
	case schema.MatchPayload:
		pat := LikeContains(v)
		parts := make([]string, len(f.Columns))
		args := make([]any, len(f.Columns))
		for i, c := range f.Columns {
			parts[i], args[i] = c+" ILIKE ?", pat
		}
		return "(" + strings.Join(parts, " OR ") + ")", args, nil
	case schema.MatchBool:
		if strings.EqualFold(v, "true") {
			return col + " = 1", nil, nil
		}
		return col + " = 0", nil, nil
	case schema.MatchNumber:
		var (
			sql  string
			args []any
		)
		if op == schema.OpBetween {
			lo, hi, _ := filter.Between(c, f)
			sql, args = col+" BETWEEN ? AND ?", []any{lo, hi}
		} else {
			n, _ := filter.Number(c, f)
			sql, args = col+" "+cmp(op)+" ?", []any{n}
		}
		if f.Guard != "" {
			return "(" + f.Guard + " AND " + sql + ")", args, nil
		}
		return sql, args, nil
	}
	// MatchText
	if op == schema.OpContains {
		return col + " ILIKE ?", []any{LikeContains(v)}, nil
	}
	return col + " = ?", []any{v}, nil
}

func statusRanges(col string, ranges []filter.StatusRange) (string, []any, error) {
	or := make([]string, 0, len(ranges))
	args := make([]any, 0, 2*len(ranges))
	for _, r := range ranges {
		or = append(or, col+" BETWEEN ? AND ?")
		args = append(args, r.Lo, r.Hi)
	}
	return "(" + strings.Join(or, " OR ") + ")", args, nil
}

func exists(f *schema.Field) string {
	if f.Guard != "" {
		return f.Guard
	}
	parts := make([]string, len(f.Columns))
	for i, c := range f.Columns {
		parts[i] = c + " != ''"
	}
	if f.Type == schema.TypeNumber || f.Type == schema.TypeStatus || f.Type == schema.TypeBool || f.Type == schema.TypeUUID {
		return "1"
	}
	if len(parts) == 1 {
		return parts[0]
	}
	return "(" + strings.Join(parts, " OR ") + ")"
}

// extracted renders a condition on a field ingest extracted: eq reads the
// indexed pairs; contains the key's text values; the numeric operators its
// numeric ones. Each checks the key against its indexed array first, so
// granules without the field are skipped.
func extracted(c filter.Cond, f *schema.Field, op schema.Op) (string, []any, error) {
	switch op {
	case schema.OpExists:
		return "has(field_keys, ?)", []any{c.Field}, nil
	case schema.OpEq:
		return "has(field_pairs, ?)", []any{c.Field + "=" + c.Value()}, nil
	case schema.OpContains:
		return "(has(field_keys, ?) AND arrayExists((k, v) -> k = ? AND positionCaseInsensitive(v, ?) > 0, field_keys, field_values))",
			[]any{c.Field, c.Field, c.Value()}, nil
	case schema.OpBetween:
		lo, hi, err := filter.Between(c, f)
		if err != nil {
			return "", nil, err
		}
		return "(has(number_keys, ?) AND arrayExists((k, v) -> k = ? AND v BETWEEN ? AND ?, number_keys, number_values))",
			[]any{c.Field, c.Field, lo, hi}, nil
	default:
		n, err := filter.Number(c, f)
		if err != nil {
			return "", nil, err
		}
		return "(has(number_keys, ?) AND arrayExists((k, v) -> k = ? AND v " + cmp(op) + " ?, number_keys, number_values))",
			[]any{c.Field, c.Field, n}, nil
	}
}

// attribute renders a condition on an attr.<key> field the way the logs
// list does: text operators read the attributes map, numeric ones
// attr_number; each checks the key first, so the key index skips granules
// without it. The key is a bound argument.
func attribute(c filter.Cond, f *schema.Field, op schema.Op) (string, []any, error) {
	key, ok := schema.AttrKey(c.Field)
	if !ok {
		return "", nil, fmt.Errorf("chsql: %q is not an attribute field", c.Field)
	}
	text, num := f.Columns[0], f.Columns[1]
	switch op {
	case schema.OpExists:
		return "mapContains(" + text + ", ?)", []any{key}, nil
	case schema.OpEq:
		return "(mapContains(" + text + ", ?) AND " + text + "[?] = ?)", []any{key, key, c.Value()}, nil
	case schema.OpContains:
		return "(mapContains(" + text + ", ?) AND positionCaseInsensitiveUTF8(" + text + "[?], ?) > 0)", []any{key, key, c.Value()}, nil
	case schema.OpBetween:
		lo, hi, err := filter.Between(c, f)
		if err != nil {
			return "", nil, err
		}
		return "(mapContains(" + num + ", ?) AND " + num + "[?] BETWEEN ? AND ?)", []any{key, key, lo, hi}, nil
	default:
		n, err := filter.Number(c, f)
		if err != nil {
			return "", nil, err
		}
		return "(mapContains(" + num + ", ?) AND " + num + "[?] " + cmp(op) + " ?)", []any{key, key, n}, nil
	}
}

// facetCount is what a facet of p counts each value with.
func facetCount(p *plan.Plan) string {
	if p.Dataset.Count != "" {
		return p.Dataset.Count
	}
	return "count()"
}

// ident quotes a result alias. Aliases are positional (f0, g0, m0), never
// a column's or a result's name: ClickHouse resolves an alias before a
// column of the same name, so `sum(requests) AS requests` over a rollup
// would read its own result.
func ident(s string) string { return "`" + s + "`" }

func alias(prefix string, i int) string { return prefix + strconv.Itoa(i) }

// scan is the guarded FROM and WHERE of one read of src over p's window and
// filter, the only way a statement names a table.
func scan(p *plan.Plan, src schema.Source, f filter.And) (string, []any, error) {
	clauses, args, err := Scope(p.Dataset, src, p.Project, p.From, p.To)
	if err != nil {
		return "", nil, err
	}
	more, margs, err := Where(f, p.Fields)
	if err != nil {
		return "", nil, err
	}
	return "FROM " + src.Table + " WHERE " + strings.Join(append(clauses, more...), " AND "), append(args, margs...), nil
}

func measure(src schema.Source, m *schema.Measure) string {
	if src.Raw() {
		return m.Raw
	}
	return m.Rollup
}

// Render writes the statement of p.
func Render(p *plan.Plan) (Statement, error) {
	if p.Project == uuid.Nil {
		return Statement{}, ErrNoProject
	}
	switch p.RequestType {
	case spec.Raw:
		return renderRaw(p)
	case spec.Facet:
		return renderFacet(p)
	case spec.Timeseries:
		return renderTimeseries(p)
	}
	return renderScalar(p)
}

func renderRaw(p *plan.Plan) (Statement, error) {
	sel := make([]string, 0, len(p.Select)+len(p.Dataset.Cursor))
	cols := make([]Column, 0, len(p.Select)+len(p.Dataset.Cursor))
	for i, f := range p.Select {
		sel = append(sel, f.Select+" AS "+ident(alias("f", i)))
		cols = append(cols, Column{Name: f.Key, Type: f.Type, Unit: f.Unit, Role: "field"})
	}
	// The keyset columns ride along for next_cursor.
	for i, c := range p.Dataset.Cursor {
		sel = append(sel, c+" AS "+ident("_cursor"+strconv.Itoa(i)))
		cols = append(cols, Column{Name: "_cursor" + strconv.Itoa(i), Role: "cursor"})
	}
	from, args, err := scan(p, p.Source, p.Filter)
	if err != nil {
		return Statement{}, err
	}
	sql := "SELECT " + strings.Join(sel, ", ") + " " + from
	if p.Cursor != nil && len(p.Dataset.Cursor) == 2 {
		sql += " AND (" + p.Dataset.Cursor[0] + ", " + p.Dataset.Cursor[1] + ") < (fromUnixTimestamp64Milli(?, 'UTC'), ?)"
		args = append(args, p.Cursor.Ms, p.Cursor.Trace)
	}
	if len(p.Dataset.Order) > 0 {
		sql += " ORDER BY " + strings.Join(p.Dataset.Order, ", ")
	}
	sql += " LIMIT ?"
	args = append(args, p.Limit+1)
	return Statement{SQL: sql, Args: args, Columns: cols}, nil
}

func renderFacet(p *plan.Plan) (Statement, error) {
	f := p.GroupBy[0]
	cols := []Column{{Name: "value", Type: schema.TypeString, Role: "group"}, {Name: "label", Type: schema.TypeString, Role: "label"}, {Name: "count", Type: schema.TypeNumber, Role: "count"}}
	from, args, err := scan(p, p.Source, p.Filter)
	if err != nil {
		return Statement{}, err
	}
	if f.Match == schema.MatchExtracted {
		// One row per value of the field: ARRAY JOIN its pairs; has() skips
		// granules without it.
		where := strings.TrimPrefix(from, "FROM "+p.Source.Table+" WHERE ")
		sql := "SELECT fv AS value, '' AS label, " + facetCount(p) + " AS count FROM " + p.Source.Table +
			" ARRAY JOIN field_keys AS fk, field_values AS fv WHERE " + where + " AND has(field_keys, ?) AND fk = ?"
		args = append(args, f.Key, f.Key)
		if p.Search != "" {
			sql += " AND positionCaseInsensitive(fv, ?) > 0"
			args = append(args, p.Search)
		}
		sql += " GROUP BY value ORDER BY count DESC, value LIMIT ? OFFSET ?"
		return Statement{SQL: sql, Args: append(args, p.Limit+1, p.Offset), Columns: cols}, nil
	}
	fc := f.Facet
	if fc.NonEmpty != "" {
		from += " AND " + fc.NonEmpty
	}
	if p.Search != "" && fc.Search != "" {
		from += " AND " + fc.Search
		pat := LikeContains(p.Search)
		for range strings.Count(fc.Search, "?") {
			args = append(args, pat)
		}
	}
	label := "''"
	if fc.Label != "" {
		label = fc.Label
	}
	sql := "SELECT " + fc.Value + " AS value, " + label + " AS label, " + facetCount(p) + " AS count " + from +
		" GROUP BY value ORDER BY count DESC, value LIMIT ? OFFSET ?"
	return Statement{SQL: sql, Args: append(args, p.Limit+1, p.Offset), Columns: cols}, nil
}

func groupSelect(p *plan.Plan) ([]string, []string, []Column) {
	sel := make([]string, 0, len(p.GroupBy))
	keys := make([]string, 0, len(p.GroupBy))
	cols := make([]Column, 0, len(p.GroupBy))
	for i, f := range p.GroupBy {
		sel = append(sel, f.Group+" AS "+ident(alias("g", i)))
		keys = append(keys, ident(alias("g", i)))
		cols = append(cols, Column{Name: f.Key, Type: f.Type, Unit: f.Unit, Role: "group"})
	}
	return sel, keys, cols
}

func measureSelect(p *plan.Plan) ([]string, []Column) {
	sel := make([]string, 0, len(p.Aggs))
	cols := make([]Column, 0, len(p.Aggs))
	for i, a := range p.Aggs {
		sel = append(sel, measure(p.Source, a.Measure)+" AS "+ident(alias("m", i)))
		cols = append(cols, Column{Name: a.As, Type: schema.TypeNumber, Unit: a.Measure.Unit, Role: "measure"})
	}
	return sel, cols
}

func orderBy(p *plan.Plan) string {
	parts := make([]string, 0, len(p.Order))
	for _, o := range p.Order {
		dir := " ASC"
		if o.Desc {
			dir = " DESC"
		}
		parts = append(parts, ident(resultAlias(p, o.Name, o.Measure))+dir)
	}
	return strings.Join(parts, ", ")
}

// resultAlias is the alias of a result named name: a measure's as or a
// group field's key.
func resultAlias(p *plan.Plan, name string, isMeasure bool) string {
	if isMeasure {
		for i, a := range p.Aggs {
			if a.As == name {
				return alias("m", i)
			}
		}
	}
	for i, f := range p.GroupBy {
		if f.Key == name {
			return alias("g", i)
		}
	}
	return alias("m", 0)
}

func renderScalar(p *plan.Plan) (Statement, error) {
	gsel, gkeys, gcols := groupSelect(p)
	msel, mcols := measureSelect(p)
	from, args, err := scan(p, p.Source, p.Filter)
	if err != nil {
		return Statement{}, err
	}
	sql := "SELECT " + strings.Join(append(gsel, msel...), ", ") + " " + from
	if len(gkeys) > 0 {
		sql += " GROUP BY " + strings.Join(gkeys, ", ") + " ORDER BY " + orderBy(p) + " LIMIT ?"
		args = append(args, p.Limit+1)
	}
	return Statement{SQL: sql, Args: args, Columns: append(gcols, mcols...)}, nil
}

func renderTimeseries(p *plan.Plan) (Statement, error) {
	gsel, gkeys, gcols := groupSelect(p)
	msel, mcols := measureSelect(p)
	bucket := "toStartOfInterval(" + p.Source.Time + ", INTERVAL " + strconv.FormatInt(int64(p.Step.Seconds()), 10) + " SECOND)"
	from, args, err := scan(p, p.Source, p.Filter)
	if err != nil {
		return Statement{}, err
	}
	sel := append([]string{bucket + " AS `t`"}, append(gsel, msel...)...)
	sql := "SELECT " + strings.Join(sel, ", ") + " " + from
	if len(gkeys) > 0 {
		// Only the top series: the groups that rank first over the whole window.
		var exprs []string
		for _, f := range p.GroupBy {
			exprs = append(exprs, f.Group)
		}
		sub, sargs, err := scan(p, p.Source, p.Filter)
		if err != nil {
			return Statement{}, err
		}
		top := measure(p.Source, p.Aggs[0].Measure)
		sql += " AND (" + strings.Join(exprs, ", ") + ") IN (SELECT " + strings.Join(exprs, ", ") + " " + sub +
			" GROUP BY " + strings.Join(exprs, ", ") + " ORDER BY " + top + " DESC LIMIT ?)"
		args = append(append(args, sargs...), p.Limit)
	}
	sql += " GROUP BY " + strings.Join(append([]string{"`t`"}, gkeys...), ", ") + " ORDER BY `t`"
	if len(gkeys) > 0 {
		sql += ", " + strings.Join(gkeys, ", ")
	}
	cols := append([]Column{{Name: "t", Type: schema.TypeTime, Role: "time"}}, append(gcols, mcols...)...)
	return Statement{SQL: sql, Args: args, Columns: cols}, nil
}
