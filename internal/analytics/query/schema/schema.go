// Package schema is the field and dataset registry of the query engine
// (ADR 0027): every dataset a query can read, its physical sources, its
// fields and its named measures, declared once in Go.
//
// The registry is the only place a user-supplied name meets SQL. A filter,
// group-by or measure names a key; resolve looks the key up here and the
// renderer prints the fixed expression the registry holds for it. A key that
// is not registered cannot be resolved, so it can never be printed.
//
// Datasets register at wiring time (the core requests dataset included,
// through pkg/apilens/query), so a module adds or removes its dataset
// without editing core.
package schema

import (
	"context"
	"fmt"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

// Op is a filter operator.
type Op string

// The filter operators. The legacy field:op:value syntax spells gte and lte
// as gt and lt ("at least", "at most"); the expression syntax's > and < are
// the strict gt and lt.
const (
	OpEq        Op = "eq"
	OpNeq       Op = "neq"
	OpContains  Op = "contains"
	OpNContains Op = "ncontains"
	OpGt        Op = "gt"
	OpGte       Op = "gte"
	OpLt        Op = "lt"
	OpLte       Op = "lte"
	OpBetween   Op = "between"
	OpExists    Op = "exists"
)

// Negated reports whether op excludes what its positive form matches.
func (o Op) Negated() bool { return o == OpNeq || o == OpNContains }

// Positive is op without its negation: neq is eq, ncontains is contains.
func (o Op) Positive() Op {
	switch o {
	case OpNeq:
		return OpEq
	case OpNContains:
		return OpContains
	}
	return o
}

// Type is a field's value type, as listed to clients.
type Type string

// Field value types.
const (
	TypeString Type = "string"
	TypeNumber Type = "number"
	TypeUUID   Type = "uuid"
	TypeEnum   Type = "enum"
	TypeBool   Type = "bool"
	TypeStatus Type = "status"
	TypeTime   Type = "time"
)

// Match says how the renderer turns a condition on a field into SQL. Each
// kind is implemented once, in package chsql.
type Match int

// Match kinds.
const (
	// MatchText compares Columns[0]: eq is equality, contains is a
	// case-insensitive substring.
	MatchText Match = iota
	// MatchTextAny is MatchText over every column, any one matching (a
	// consumer's id or its name).
	MatchTextAny
	// MatchRoute is a route template: eq matches a template exactly, any
	// other path also the raw URLs containing it; contains reads both.
	MatchRoute
	// MatchUpper compares Columns[0] with the value upper-cased (methods).
	MatchUpper
	// MatchUUID compares Columns[0] with the value parsed as a UUID.
	MatchUUID
	// MatchStatus reads codes (404), classes (4xx) and ranges (500-503).
	MatchStatus
	// MatchLevel maps success, warning and error to status ranges.
	MatchLevel
	// MatchNumber compares Columns[0] as a number.
	MatchNumber
	// MatchBool compares Columns[0] with 1 or 0.
	MatchBool
	// MatchExtracted is a field ingest extracted from the request (body.,
	// response., query.): eq reads field_pairs, contains field_values and
	// the numeric operators number_values.
	MatchExtracted
	// MatchPayload is a substring of either body (contains only).
	MatchPayload
	// MatchAttribute is an attribute of the signal (attr.<key>), under the
	// attribute convention every signal table follows: text operators read
	// attributes[key], the numeric ones attr_number[key]; each checks the
	// key first, so the key index skips granules without it.
	MatchAttribute
)

// The attribute convention (ClickHouse migration 00029): every signal table
// keeps its attributes as text in AttrColumn, Map(LowCardinality(String),
// String), and those whose value is a number also in AttrNumberColumn,
// Map(LowCardinality(String), Float64).
const (
	AttrPrefix       = "attr."
	AttrColumn       = "attributes"
	AttrNumberColumn = "attr_number"
	// MaxAttrKey is the longest attribute key, as ingest cuts keys.
	MaxAttrKey = 64
)

// AttrOps are the operators of an attribute field.
var AttrOps = []Op{OpEq, OpNeq, OpContains, OpNContains, OpGt, OpGte, OpLt, OpLte, OpBetween, OpExists}

// AttrKey is the attribute key of an attr.<key> field: at most MaxAttrKey
// ASCII letters, digits, '_', '.' and '-'. Only such keys are accepted, so
// the fixed expressions that select or group by one (attributes['k']) can
// never hold a quote.
func AttrKey(field string) (string, bool) {
	k, ok := strings.CutPrefix(strings.TrimSpace(field), AttrPrefix)
	if !ok || k == "" || len(k) > MaxAttrKey {
		return "", false
	}
	for i := 0; i < len(k); i++ {
		c := k[i]
		if (c < 'a' || c > 'z') && (c < 'A' || c > 'Z') && (c < '0' || c > '9') && c != '_' && c != '.' && c != '-' {
			return "", false
		}
	}
	return k, true
}

func isAttr(key string) bool { _, ok := AttrKey(key); return ok }

// AttributePattern is the attr.<key> pattern of a dataset whose raw table
// follows the attribute convention. catalog lists the keys seen (nil: keys
// are accepted but not listed).
func AttributePattern(catalog Catalog) Pattern {
	return Pattern{
		Prefixes: []string{AttrPrefix},
		Description: "Attributes the SDK or OpenTelemetry attached: attr.<key>, e.g. attr.tenant.id. eq, neq, contains and ncontains " +
			"read the text value; gt, lt and between the numeric value (attributes sent as numbers); exists whether the key is set. " +
			"An attribute can be selected, grouped and faceted by.",
		Accepts: isAttr,
		Ops:     AttrOps,
		Match:   MatchAttribute,
		Catalog: catalog,
	}
}

// attributeField fills the expressions of an attr.<key> field. The key is
// one AttrKey accepted, so quoting it needs no escaping.
func attributeField(f *Field) {
	k, _ := AttrKey(f.Key)
	text := AttrColumn + "['" + k + "']"
	f.Columns = []string{AttrColumn, AttrNumberColumn}
	f.Group, f.Select = text, text
	f.Facet = &Facet{Value: text, NonEmpty: "mapContains(" + AttrColumn + ", '" + k + "')", Search: text + " ILIKE ?"}
}

// Facet says how a field is counted per value.
type Facet struct {
	Value    string // expression grouped by
	Label    string // expression shown beside the value; empty means none
	NonEmpty string // predicate leaving out values that mean "none"
	Search   string // predicate narrowing values by a search text (one ? per pattern)
}

// Field is one key a query may filter, group or select by.
type Field struct {
	Key         string
	Label       string
	Description string
	Synonyms    []string // other words for the field, for did-you-mean and AI
	Type        Type
	Unit        string // ms, bytes; empty when none
	Enum        []string
	Ops         []Op
	Match       Match
	Columns     []string // fixed expressions over physical columns, never input
	Guard       string   // predicate a row needs to have a value (db_ms needs a summary)
	Empty       bool     // eq and neq take an empty value: eq "" matches rows without one (no release)
	Facet       *Facet   // nil: not a facet
	Group       string   // expression grouped by; empty means not groupable
	Select      string   // expression a raw row selects; empty means not selectable
	Aliases     []string // older keys that still resolve to this field
	Rollup      bool     // the rollups keep the field (see Source.Dims)
}

// Allows reports whether f takes op.
func (f *Field) Allows(op Op) bool { return slices.Contains(f.Ops, op) }

// TakesEmpty reports whether f takes an empty value with op: eq and neq on
// a field marked Empty, where "" means "has none".
func (f *Field) TakesEmpty(op Op) bool { return f.Empty && (op == OpEq || op == OpNeq) }

// Measure is a named aggregate.
type Measure struct {
	Key         string
	Label       string
	Description string
	Synonyms    []string
	Unit        string
	Raw         string // expression over the raw table
	Rollup      string // expression over the rollups; empty means raw only
}

// Source is a physical table a dataset reads: the raw table (Grain 0) or a
// rollup.
type Source struct {
	Table     string
	Time      string        // time column
	Grain     time.Duration // 0 for raw rows
	Retention time.Duration
	MaxSpan   time.Duration // longest window one read spans
}

// Raw reports whether s is the raw table.
func (s Source) Raw() bool { return s.Grain == 0 }

// DynamicField is a field a catalog found in the data (body.customer.id).
type DynamicField struct {
	Key  string
	Type Type
	Seen uint64
}

// Catalog lists the dynamic fields of a pattern in one project.
type Catalog interface {
	DynamicFields(ctx context.Context, project uuid.UUID, search string, limit int) ([]DynamicField, error)
}

// Pattern is a family of dynamic keys (body.<path>), all rendered alike.
type Pattern struct {
	Prefixes    []string // shown to clients: body., response., query.
	Description string
	Accepts     func(key string) bool
	Ops         []Op
	Match       Match
	Catalog     Catalog // nil: keys are accepted but not listed
}

// Dataset is everything a query may read from one kind of record.
type Dataset struct {
	Name        string
	Label       string
	Description string
	Tenant      string // tenant column, guarded in every scan
	Sources     []Source
	Fields      []Field
	Measures    []Measure
	Patterns    []Pattern
	Implicit    string   // field a bare search term matches
	Order       []string // default order of raw rows, newest first
	Default     []string // fields a raw read selects when none are named
	Cursor      []string // keyset columns, matching Order: a time, then a string
	// Count is what a facet counts each value with; empty means count().
	// A sampled dataset counts its weights, so a facet estimates as its
	// measures do.
	Count string
}

// Field returns the field named key (case-insensitively, aliases included),
// or a dynamic field a pattern accepts, keeping key's case.
func (d *Dataset) Field(key string) (*Field, bool) {
	lower := strings.ToLower(strings.TrimSpace(key))
	for i := range d.Fields {
		f := &d.Fields[i]
		if f.Key == lower || slices.Contains(f.Aliases, lower) {
			return f, true
		}
	}
	for _, p := range d.Patterns {
		if p.Accepts != nil && p.Accepts(strings.TrimSpace(key)) {
			f := &Field{Key: strings.TrimSpace(key), Type: TypeString, Ops: p.Ops, Match: p.Match}
			if p.Match == MatchAttribute {
				attributeField(f)
			}
			return f, true
		}
	}
	return nil, false
}

// Measure returns the measure named key.
func (d *Dataset) Measure(key string) (*Measure, bool) {
	lower := strings.ToLower(strings.TrimSpace(key))
	for i := range d.Measures {
		if d.Measures[i].Key == lower {
			return &d.Measures[i], true
		}
	}
	return nil, false
}

// Raw returns the raw source.
func (d *Dataset) Raw() Source {
	for _, s := range d.Sources {
		if s.Raw() {
			return s
		}
	}
	return Source{}
}

// Rollups returns the rollup sources, finest first.
func (d *Dataset) Rollups() []Source {
	var out []Source
	for _, s := range d.Sources {
		if !s.Raw() {
			out = append(out, s)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Grain < out[j].Grain })
	return out
}

// Suggest is the registered key closest to key, for "did you mean". It
// checks field keys, aliases, synonyms and measures; empty when nothing is
// close.
func (d *Dataset) Suggest(key string) string {
	key = strings.ToLower(strings.TrimSpace(key))
	best, bestDist := "", 3
	try := func(name, candidate string) {
		if dist := distance(key, candidate); dist < bestDist {
			best, bestDist = name, dist
		}
	}
	for _, f := range d.Fields {
		try(f.Key, f.Key)
		for _, a := range append(slices.Clone(f.Aliases), f.Synonyms...) {
			try(f.Key, strings.ToLower(a))
		}
	}
	for _, m := range d.Measures {
		try(m.Key, m.Key)
		for _, s := range m.Synonyms {
			try(m.Key, strings.ToLower(s))
		}
	}
	return best
}

// distance is the Levenshtein distance of a and b.
func distance(a, b string) int {
	if a == b {
		return 0
	}
	prev := make([]int, len(b)+1)
	for j := range prev {
		prev[j] = j
	}
	for i := 1; i <= len(a); i++ {
		cur := make([]int, len(b)+1)
		cur[0] = i
		for j := 1; j <= len(b); j++ {
			cost := 1
			if a[i-1] == b[j-1] {
				cost = 0
			}
			cur[j] = min(prev[j]+1, cur[j-1]+1, prev[j-1]+cost)
		}
		prev = cur
	}
	return prev[len(b)]
}

// Registry holds the registered datasets.
type Registry struct {
	mu       sync.RWMutex
	datasets map[string]*Dataset
}

// NewRegistry returns an empty registry.
func NewRegistry() *Registry { return &Registry{datasets: map[string]*Dataset{}} }

// Default is the registry the binary wires: core and module datasets
// register into it through pkg/apilens/query.
var Default = NewRegistry()

// Register adds d after checking it: a unique name, a tenant column, one raw
// source, unique field and measure keys, every field with operators and
// columns, every rollup field a real field.
func (r *Registry) Register(d Dataset) error {
	if err := validate(&d); err != nil {
		return fmt.Errorf("register dataset %q: %w", d.Name, err)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, dup := r.datasets[d.Name]; dup {
		return fmt.Errorf("register dataset %q: already registered", d.Name)
	}
	r.datasets[d.Name] = &d
	return nil
}

// MustRegister is Register, panicking on an invalid dataset: registration
// happens at startup, where a bad declaration is a programming error.
func (r *Registry) MustRegister(d Dataset) {
	if err := r.Register(d); err != nil {
		panic(err)
	}
}

// Unregister removes the dataset named name (tests, and modules switched off).
func (r *Registry) Unregister(name string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.datasets, name)
}

// Get returns the dataset named name.
func (r *Registry) Get(name string) (*Dataset, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	d, ok := r.datasets[strings.ToLower(strings.TrimSpace(name))]
	return d, ok
}

// List returns the datasets by name.
func (r *Registry) List() []*Dataset {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]*Dataset, 0, len(r.datasets))
	for _, d := range r.datasets {
		out = append(out, d)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

func validate(d *Dataset) error {
	if d.Name == "" || d.Name != strings.ToLower(d.Name) {
		return fmt.Errorf("a dataset needs a lower-case name")
	}
	if d.Tenant == "" {
		return fmt.Errorf("no tenant column: every scan must be guarded")
	}
	raws := 0
	for _, s := range d.Sources {
		if s.Table == "" || s.Time == "" {
			return fmt.Errorf("a source needs a table and a time column")
		}
		if s.Raw() {
			raws++
		}
	}
	if raws != 1 {
		return fmt.Errorf("want exactly one raw source, have %d", raws)
	}
	seen := map[string]bool{}
	for _, f := range d.Fields {
		for _, k := range append([]string{f.Key}, f.Aliases...) {
			if k == "" || k != strings.ToLower(k) {
				return fmt.Errorf("field key %q must be lower-case and non-empty", k)
			}
			if seen[k] {
				return fmt.Errorf("field key %q registered twice", k)
			}
			seen[k] = true
		}
		if len(f.Ops) == 0 && f.Select == "" {
			return fmt.Errorf("field %q takes no operator and selects nothing", f.Key)
		}
		if len(f.Ops) > 0 && len(f.Columns) == 0 {
			return fmt.Errorf("field %q has no column", f.Key)
		}
	}
	for _, m := range d.Measures {
		if seen[m.Key] {
			return fmt.Errorf("measure key %q collides with another key", m.Key)
		}
		seen[m.Key] = true
		if m.Raw == "" {
			return fmt.Errorf("measure %q has no raw expression", m.Key)
		}
	}
	if d.Implicit != "" && !seen[d.Implicit] {
		return fmt.Errorf("implicit field %q is not a field", d.Implicit)
	}
	for _, k := range d.Default {
		if !seen[k] {
			return fmt.Errorf("default field %q is not a field", k)
		}
	}
	if len(d.Cursor) != 0 && len(d.Cursor) != len(d.Order) {
		return fmt.Errorf("cursor columns must match the order")
	}
	return nil
}
