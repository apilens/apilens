// Package frame is the one result shape of the query engine: typed columns
// of equal length plus honest metadata. The query API returns it, MCP tools
// return it as structured content, and new UI work reads it. Truncation,
// clamping and the source a query read are reported in Meta, never hidden.
package frame

import (
	"time"
)

// Field describes one column.
type Field struct {
	Name  string `json:"name" doc:"Column name: a field key, a measure (or its as name), or t for the time bucket."`
	Type  string `json:"type" enum:"string,number,uuid,enum,bool,status,time" doc:"Value type."`
	Unit  string `json:"unit,omitempty" doc:"Unit of a number: ms or bytes."`
	Label string `json:"label,omitempty" doc:"Human name of the column."`
	Role  string `json:"role" enum:"time,group,measure,field,label,count" doc:"What the column is: the time bucket, a group key, a measure, a raw field, a facet value's label, or a facet value's count."`
}

// Meta is what a reader needs to trust the numbers.
type Meta struct {
	Dataset     string    `json:"dataset" doc:"The dataset read."`
	RequestType string    `json:"request_type" doc:"raw, timeseries, scalar or facet."`
	Source      string    `json:"source" doc:"The table read: the raw table or a rollup."`
	Reason      string    `json:"reason" doc:"Why that source was read."`
	From        time.Time `json:"from" doc:"Start of the window read (inclusive)."`
	To          time.Time `json:"to" doc:"End of the window read (exclusive)."`
	StepSeconds int64     `json:"step_seconds,omitempty" doc:"Timeseries bucket width, in seconds."`
	Rows        int       `json:"rows" doc:"Rows in values."`
	Truncated   bool      `json:"truncated" doc:"More rows (raw), groups (scalar, timeseries) or values (facet) exist than were returned."`
	Clamped     bool      `json:"clamped" doc:"The window was cut to what the data keeps."`
	NextCursor  string    `json:"next_cursor,omitempty" doc:"Pass as cursor for the next raw page."`
	QueryID     string    `json:"query_id" doc:"The ClickHouse query id, for support and system.query_log."`
	Warnings    []string  `json:"warnings,omitempty" doc:"Things the reader should know, e.g. the window was cut."`
}

// Frame is a columnar result.
type Frame struct {
	Fields []Field `json:"fields" doc:"The columns, in order."`
	Values [][]any `json:"values" doc:"One array per column, all the same length; values[i][j] is column i of row j."`
	Meta   Meta    `json:"meta" doc:"How the result was read."`
}

// Rows is f's values as rows (for small results and tool output).
func (f *Frame) Rows() []map[string]any {
	if len(f.Values) == 0 {
		return nil
	}
	n := len(f.Values[0])
	out := make([]map[string]any, n)
	for j := range n {
		row := make(map[string]any, len(f.Fields))
		for i, fl := range f.Fields {
			row[fl.Name] = f.Values[i][j]
		}
		out[j] = row
	}
	return out
}
