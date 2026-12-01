package query

import (
	"regexp"
	"testing"
)

// clickhouse-go switches a query to named {name:Type} parameters when any
// line matches this, and then rejects positional ? arguments.
var namedParamLine = regexp.MustCompile("{.+:.+}")

func TestExceptionSQLHasNoNamedParamLookalike(t *testing.T) {
	sql := exceptionRowsSQL([]string{"message", "payload"}, "project_id = ? AND logger_name = ?")
	if m := namedParamLine.FindString(sql); m != "" {
		t.Fatalf("exception SQL reads as a named query parameter to clickhouse-go: %q", m)
	}
}
