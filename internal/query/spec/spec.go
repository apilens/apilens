// Package spec is the query engine's versioned query document: what the
// public query API takes, what an MCP run_query call sends, and what a saved
// view will store. A stored query keeps its version; Upgrade brings an older
// one to the current shape before it is resolved, so stored rows never need
// rewriting.
package spec

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
)

// Version is the current version of the document.
const Version = 1

// Request types: the shape of the result.
const (
	Raw        = "raw"        // rows, newest first, with a cursor
	Timeseries = "timeseries" // aggregations per time bucket
	Scalar     = "scalar"     // aggregations over the window, optionally per group
	Facet      = "facet"      // requests per value of one field
)

// RequestTypes lists the request types.
var RequestTypes = []string{Raw, Timeseries, Scalar, Facet}

// Query is one query. Field names follow what models already expect:
// filters, group_by, aggregations.
type Query struct {
	V            int           `json:"v,omitempty" minimum:"0" doc:"Document version; 0 or omitted means the current one (1)."`
	Dataset      string        `json:"dataset" doc:"The dataset to read, as GET /api/v1/datasets lists them, e.g. requests."`
	RequestType  string        `json:"request_type" enum:"raw,timeseries,scalar,facet" doc:"Result shape: raw rows, aggregations per time bucket, aggregations over the window (per group with group_by), or the values of one field with their counts."`
	Time         Time          `json:"time,omitempty" doc:"The window; omitted means the last 24 hours."`
	Filters      []string      `json:"filters,omitempty" maxItems:"50" doc:"field:op:value conditions, the Explore URL scheme: the values of one field's eq (or contains) are alternatives, everything else is ANDed; gt and lt mean at least and at most."`
	Where        string        `json:"where,omitempty" maxLength:"4096" doc:"An expression ANDed with filters, for OR and nesting: status = \"5xx\" OR latency >= 1000; path CONTAINS \"/checkout\" AND NOT consumer IN (\"bot\", \"test\"); a bare word searches the dataset's implicit field."`
	Select       []string      `json:"select,omitempty" maxItems:"30" doc:"Fields a raw read returns; omitted means the dataset's default fields."`
	Aggregations []Aggregation `json:"aggregations,omitempty" maxItems:"10" doc:"Named measures to compute (timeseries and scalar), e.g. requests, error_rate, p95_latency_ms."`
	GroupBy      []string      `json:"group_by,omitempty" maxItems:"3" doc:"Fields to group by (timeseries, scalar), or the one field to count (facet)."`
	Having       []string      `json:"having,omitempty" doc:"Reserved: conditions on aggregations. Not supported yet."`
	Order        []Order       `json:"order,omitempty" maxItems:"3" doc:"Sort of scalar rows, by a measure or a group field; omitted means the first aggregation, largest first."`
	Limit        int           `json:"limit,omitempty" minimum:"0" maximum:"1000" doc:"Most rows (raw), groups (scalar), series (timeseries) or values (facet); omitted means 100 (raw, scalar), 10 (timeseries series), 50 (facet)."`
	Offset       int           `json:"offset,omitempty" minimum:"0" maximum:"1000" doc:"Facet values to skip, to page a long list."`
	Cursor       string        `json:"cursor,omitempty" maxLength:"512" doc:"next_cursor of the previous raw page."`
	Step         string        `json:"step,omitempty" maxLength:"8" doc:"Timeseries bucket width (1m, 5m, 15m, 1h, 1d); omitted picks one that draws the window in at most 100 buckets."`
	Search       string        `json:"search,omitempty" maxLength:"256" doc:"Facet values containing this text, ignoring case."`
}

// Time is a named range ending now, or a fixed window.
type Time struct {
	Range string `json:"range,omitempty" maxLength:"8" doc:"A range ending now: 15m, 1h, 6h, 24h, 7d, 30d. Ignored when from is set."`
	From  string `json:"from,omitempty" maxLength:"40" doc:"Start of a fixed window (RFC 3339, inclusive)."`
	To    string `json:"to,omitempty" maxLength:"40" doc:"End of a fixed window (RFC 3339, exclusive); omitted means now."`
}

// Aggregation is one measure to compute.
type Aggregation struct {
	Measure string `json:"measure" doc:"A measure of the dataset, e.g. requests, error_rate, p95_latency_ms."`
	As      string `json:"as,omitempty" maxLength:"64" doc:"The result column's name; omitted means the measure's key."`
}

// Order is one sort key of scalar rows.
type Order struct {
	By   string `json:"by" doc:"A measure (or its as name) or a group_by field."`
	Desc bool   `json:"desc,omitempty" doc:"Largest first."`
}

// Error is a decoding error at a JSON path, with a suggestion when one fits.
type Error struct {
	Path       string
	Message    string
	Suggestion string
}

func (e *Error) Error() string {
	s := e.Message
	if e.Path != "" {
		s = e.Path + ": " + s
	}
	if e.Suggestion != "" {
		s += fmt.Sprintf(" (did you mean %q?)", e.Suggestion)
	}
	return s
}

// Decode reads a query strictly: an unknown key is an error naming the
// closest known one, so a client (or a model) that writes "groupBy" learns
// it is "group_by" instead of getting a silently different answer.
func Decode(data []byte) (Query, error) {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(data, &raw); err != nil {
		return Query{}, &Error{Message: "the query must be a JSON object: " + err.Error()}
	}
	if err := checkKeys(raw, reflect.TypeFor[Query](), ""); err != nil {
		return Query{}, err
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	var q Query
	if err := dec.Decode(&q); err != nil {
		var te *json.UnmarshalTypeError
		if errors.As(err, &te) {
			return Query{}, &Error{Path: te.Field, Message: fmt.Sprintf("want %s, have %s", te.Type, te.Value)}
		}
		return Query{}, &Error{Message: err.Error()}
	}
	return Upgrade(q)
}

// checkKeys reports the first key of raw that t has no field for.
func checkKeys(raw map[string]json.RawMessage, t reflect.Type, path string) error {
	known := map[string]reflect.Type{}
	for i := range t.NumField() {
		f := t.Field(i)
		name, _, _ := strings.Cut(f.Tag.Get("json"), ",")
		known[name] = f.Type
	}
	for k, v := range raw {
		ft, ok := known[k]
		if !ok {
			return &Error{Path: strings.TrimPrefix(path+"."+k, "."), Message: "unknown key", Suggestion: closest(k, known)}
		}
		if ft.Kind() == reflect.Struct {
			var sub map[string]json.RawMessage
			if json.Unmarshal(v, &sub) == nil {
				if err := checkKeys(sub, ft, strings.TrimPrefix(path+"."+k, ".")); err != nil {
					return err
				}
			}
		}
		if ft.Kind() == reflect.Slice && ft.Elem().Kind() == reflect.Struct {
			var items []map[string]json.RawMessage
			if json.Unmarshal(v, &items) == nil {
				for i, it := range items {
					if err := checkKeys(it, ft.Elem(), fmt.Sprintf("%s[%d]", strings.TrimPrefix(path+"."+k, "."), i)); err != nil {
						return err
					}
				}
			}
		}
	}
	return nil
}

// aliases are keys other query languages use for ours.
var aliases = map[string]string{
	"groupby": "group_by", "group": "group_by", "breakdowns": "group_by", "by": "group_by",
	"filter": "filters", "conditions": "filters", "query": "where", "q": "where",
	"calculations": "aggregations", "measures": "aggregations", "metrics": "aggregations", "compute": "aggregations",
	"type": "request_type", "requesttype": "request_type", "kind": "request_type",
	"source": "dataset", "data_source": "dataset", "datasource": "dataset", "table": "dataset",
	"orderby": "order", "order_by": "order", "sort": "order", "fields": "select", "columns": "select",
	"version": "v", "range": "time", "window": "time", "operation": "measure", "op": "measure",
}

func closest(k string, known map[string]reflect.Type) string {
	norm := strings.ToLower(strings.ReplaceAll(k, "-", "_"))
	if a, ok := aliases[strings.ReplaceAll(norm, "_", "")]; ok {
		if _, ok := known[a]; ok {
			return a
		}
	}
	if a, ok := aliases[norm]; ok {
		if _, ok := known[a]; ok {
			return a
		}
	}
	best, bestDist := "", 3
	for name := range known {
		if d := levenshtein(norm, name); d < bestDist {
			best, bestDist = name, d
		}
	}
	return best
}

func levenshtein(a, b string) int {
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

// upgrades brings a document of version i+1 to version i+2. Version 1 is the
// first, so there is nothing to upgrade yet; a v2 adds its upgrade here.
var upgrades = []func(Query) (Query, error){}

// Upgrade brings q to the current version.
func Upgrade(q Query) (Query, error) {
	if q.V == 0 {
		q.V = Version
	}
	if q.V > Version {
		return Query{}, &Error{Path: "v", Message: fmt.Sprintf("version %d is newer than this server's %d", q.V, Version)}
	}
	for v := q.V; v < Version; v++ {
		var err error
		if q, err = upgrades[v-1](q); err != nil {
			return Query{}, err
		}
		q.V = v + 1
	}
	return q, nil
}

// Fingerprint is a stable digest of q's meaning, for query tags and caches.
func Fingerprint(q Query) string {
	b, _ := json.Marshal(q)
	var h uint64 = 1469598103934665603
	for _, c := range b {
		h ^= uint64(c)
		h *= 1099511628211
	}
	return fmt.Sprintf("%016x", h)
}
