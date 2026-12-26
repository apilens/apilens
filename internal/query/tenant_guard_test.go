package query

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// handWrittenTenant lists the files that still write the tenant predicate by
// hand. ADR 0027 moves reads onto the query engine, whose renderer guards
// every scan (package chsql); until a file moves, it is listed here. The
// list only shrinks: a new file that writes `project_id = ?` fails this test
// and should build its read with the engine, or take its WHERE prefix from
// chsql.Scope, instead.
var handWrittenTenant = []string{
	"consumers.go", "deploy_detail.go", "detectors.go", "handlers.go", "instances.go", "issues.go", "logs_detail.go",
	"logs_facets.go", "performance_issues.go", "query.go", "releases.go", "request_detail.go", "request_deps.go",
	"request_fields.go", "rum_replays.go", "trace_attribution.go", "traces.go", "trace_search.go",
	// The catalog of extracted fields reads api_request_fields, a catalog table, not a dataset.
	"query_engine.go",
}

func TestTenantPredicateIsNotHandWrittenInNewFiles(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	var stale []string
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		has := strings.Contains(string(b), "project_id = ?")
		listed := slices.Contains(handWrittenTenant, f)
		switch {
		case has && !listed:
			t.Errorf("%s writes `project_id = ?` by hand: build the read with the query engine, or start its WHERE with chsql.Scope", f)
		case !has && listed:
			stale = append(stale, f)
		}
	}
	if len(stale) > 0 {
		t.Errorf("these files no longer write the tenant predicate by hand; take them off handWrittenTenant: %v", stale)
	}
}
