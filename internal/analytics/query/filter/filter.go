// Package filter is the filter AST of the query engine and its two
// syntaxes: the field:op:value conditions of the Explore URL (the legacy
// syntax, parsed with its exact grouping) and a where expression with AND,
// OR, NOT and parentheses. Both parse into one Expr, so a URL, a saved
// view, an API call and an AI tool call all mean the same thing.
package filter

import (
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/apilens/apilens/internal/analytics/query/schema"
)

// Limits of one filter.
const (
	MaxConditions = 50   // conditions of one query, both syntaxes together
	MaxValue      = 1024 // bytes of one value
	MaxWhere      = 4096 // bytes of one where expression
	maxDepth      = 20   // nesting of one where expression
)

// Expr is a filter expression: And, Or, Not, Cond or Search.
type Expr interface{ isExpr() }

// And matches what every term matches. An empty And matches everything.
type And struct{ Terms []Expr }

// Or matches what any term matches.
type Or struct{ Terms []Expr }

// Not matches what its term does not.
type Not struct{ Term Expr }

// Cond is one condition on a field. Values holds one value, two for between
// (one, "a-b", when it came from the legacy syntax), none for exists.
type Cond struct {
	Field  string
	Op     schema.Op
	Values []string
}

// Search is a bare term: a case-insensitive substring of the dataset's
// implicit field.
type Search struct{ Text string }

func (And) isExpr()    {}
func (Or) isExpr()     {}
func (Not) isExpr()    {}
func (Cond) isExpr()   {}
func (Search) isExpr() {}

// Value is the condition's single value.
func (c Cond) Value() string {
	if len(c.Values) == 0 {
		return ""
	}
	return c.Values[0]
}

// legacyOps maps the legacy operator names to the AST's: gt and lt mean "at
// least" and "at most" there.
var legacyOps = map[string]schema.Op{
	"eq": schema.OpEq, "neq": schema.OpNeq, "contains": schema.OpContains, "ncontains": schema.OpNContains,
	"gt": schema.OpGte, "lt": schema.OpLte, "between": schema.OpBetween,
}

// legacyName is the legacy spelling of op, empty when the legacy syntax has
// no spelling for it.
func legacyName(op schema.Op) string {
	switch op {
	case schema.OpGte:
		return "gt"
	case schema.OpLte:
		return "lt"
	case schema.OpGt, schema.OpLt, schema.OpExists:
		return ""
	}
	return string(op)
}

// LegacyOps lists the legacy operator names a field takes.
func LegacyOps(f *schema.Field) []string {
	var out []string
	for _, op := range f.Ops {
		if n := legacyName(op); n != "" {
			out = append(out, n)
		}
	}
	return out
}

// ParseCondition reads one `field:op:value` against ds; the value may itself
// hold colons. A registered field's key is lower-cased; a dynamic one
// (body.customer.Id) keeps its case.
func ParseCondition(s string, ds *schema.Dataset) (Cond, error) {
	field, rest, ok := strings.Cut(s, ":")
	if !ok {
		return Cond{}, fmt.Errorf("%q is not field:op:value", s)
	}
	opName, value, ok := strings.Cut(rest, ":")
	if !ok {
		return Cond{}, fmt.Errorf("%q is not field:op:value", s)
	}
	field, opName = strings.TrimSpace(field), strings.ToLower(strings.TrimSpace(opName))
	f, known := ds.Field(field)
	if !known {
		return Cond{}, fmt.Errorf("unknown filter field %q", field)
	}
	op, ok := legacyOps[opName]
	if !ok || !f.Allows(op) {
		return Cond{}, fmt.Errorf("filter field %s takes %s, not %q", f.Key, strings.Join(LegacyOps(f), ", "), opName)
	}
	value = strings.TrimSpace(value)
	if value == "" && !f.TakesEmpty(op) {
		return Cond{}, fmt.Errorf("filter %s:%s has no value", f.Key, opName)
	}
	if len(value) > MaxValue {
		return Cond{}, fmt.Errorf("filter %s value is longer than %d bytes", f.Key, MaxValue)
	}
	return Cond{Field: f.Key, Op: op, Values: []string{value}}, nil
}

// ParseConditions reads legacy conditions into one And with the Explore
// grouping: the values of one field's eq (and of its contains) are
// alternatives, one Or after every other term in first-seen order; every
// other condition (neq and ncontains among them) is a term of its own, in
// order.
func ParseConditions(raw []string, ds *schema.Dataset) (And, error) {
	if len(raw) > MaxConditions {
		return And{}, fmt.Errorf("at most %d filter conditions", MaxConditions)
	}
	conds := make([]Cond, 0, len(raw))
	for _, s := range raw {
		c, err := ParseCondition(s, ds)
		if err != nil {
			return And{}, err
		}
		conds = append(conds, c)
	}
	return Group(conds), nil
}

// Group arranges parsed legacy conditions as ParseConditions describes.
func Group(conds []Cond) And {
	var (
		out    And
		order  []string
		groups = map[string]*Or{}
	)
	for _, c := range conds {
		switch c.Op {
		case schema.OpEq, schema.OpContains:
			key := c.Field + ":" + string(c.Op)
			g, ok := groups[key]
			if !ok {
				g = &Or{}
				groups[key] = g
				order = append(order, key)
			}
			g.Terms = append(g.Terms, c)
		default:
			out.Terms = append(out.Terms, c)
		}
	}
	for _, key := range order {
		out.Terms = append(out.Terms, *groups[key])
	}
	return out
}

// Conditions counts the conditions and search terms of e.
func Conditions(e Expr) int {
	switch x := e.(type) {
	case And:
		n := 0
		for _, t := range x.Terms {
			n += Conditions(t)
		}
		return n
	case Or:
		n := 0
		for _, t := range x.Terms {
			n += Conditions(t)
		}
		return n
	case Not:
		return Conditions(x.Term)
	case Cond, Search:
		return 1
	}
	return 0
}

// Without is e with every condition on field left out, groups left empty
// dropped: a facet counts its own values under every other filter.
func Without(e Expr, field string) Expr {
	out, _ := without(e, strings.ToLower(field))
	if out == nil {
		return And{}
	}
	return out
}

func without(e Expr, field string) (Expr, bool) {
	switch x := e.(type) {
	case And:
		var terms []Expr
		for _, t := range x.Terms {
			if k, ok := without(t, field); ok {
				terms = append(terms, k)
			}
		}
		return And{Terms: terms}, len(terms) > 0 || len(x.Terms) == 0
	case Or:
		var terms []Expr
		for _, t := range x.Terms {
			if k, ok := without(t, field); ok {
				terms = append(terms, k)
			}
		}
		return Or{Terms: terms}, len(terms) > 0
	case Not:
		k, ok := without(x.Term, field)
		return Not{Term: k}, ok
	case Cond:
		return x, strings.ToLower(x.Field) != field
	}
	return e, true
}

// AndOf joins expressions, flattening nested Ands and dropping empty ones.
func AndOf(exprs ...Expr) And {
	var out And
	for _, e := range exprs {
		switch x := e.(type) {
		case nil:
		case And:
			out.Terms = append(out.Terms, x.Terms...)
		default:
			out.Terms = append(out.Terms, x)
		}
	}
	return out
}

// Print writes e in the where syntax; parsing the result gives e back.
func Print(e Expr) string {
	return print(e, false)
}

func print(e Expr, nested bool) string {
	switch x := e.(type) {
	case And:
		parts := make([]string, 0, len(x.Terms))
		for _, t := range x.Terms {
			parts = append(parts, print(t, true))
		}
		s := strings.Join(parts, " AND ")
		if nested && len(parts) > 1 {
			return "(" + s + ")"
		}
		return s
	case Or:
		parts := make([]string, 0, len(x.Terms))
		for _, t := range x.Terms {
			parts = append(parts, print(t, true))
		}
		s := strings.Join(parts, " OR ")
		if nested && len(parts) > 1 {
			return "(" + s + ")"
		}
		return s
	case Not:
		return "NOT " + print(x.Term, true)
	case Search:
		return quote(x.Text)
	case Cond:
		switch x.Op {
		case schema.OpExists:
			return x.Field + " EXISTS"
		case schema.OpBetween:
			lo, hi := x.Value(), ""
			if len(x.Values) > 1 {
				hi = x.Values[1]
			} else if a, b, ok := strings.Cut(lo, ".."); ok {
				lo, hi = a, b
			} else if a, b, ok := strings.Cut(lo, "-"); ok && a != "" {
				lo, hi = a, b
			}
			return x.Field + " BETWEEN " + quote(lo) + " AND " + quote(hi)
		}
		return x.Field + " " + symbols[x.Op] + " " + quote(x.Value())
	}
	return ""
}

var symbols = map[schema.Op]string{
	schema.OpEq: "=", schema.OpNeq: "!=", schema.OpGt: ">", schema.OpGte: ">=", schema.OpLt: "<", schema.OpLte: "<=",
	schema.OpContains: "CONTAINS", schema.OpNContains: "NOT CONTAINS",
}

func quote(s string) string { return strconv.Quote(s) }

// Fields lists the fields e names, in first-seen order.
func Fields(e Expr) []string {
	var out []string
	var walk func(Expr)
	walk = func(e Expr) {
		switch x := e.(type) {
		case And:
			for _, t := range x.Terms {
				walk(t)
			}
		case Or:
			for _, t := range x.Terms {
				walk(t)
			}
		case Not:
			walk(x.Term)
		case Cond:
			if !slices.Contains(out, x.Field) {
				out = append(out, x.Field)
			}
		}
	}
	walk(e)
	return out
}
