package query

import (
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

// TestReleaseMarkersQuery checks the first-seen SQL looks back before the
// window, keeps only releases first seen inside it and leaves the caller's
// clauses alone.
func TestReleaseMarkersQuery(t *testing.T) {
	from := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	to := from.Add(time.Hour)
	clauses := make([]string, 1, 8)
	clauses[0] = "project_id = ?"
	args := make([]any, 1, 8)
	args[0] = "p"
	q, got := releaseMarkersQuery(clauses, args, from, to)
	if !strings.Contains(q, "WHERE project_id = ? AND timestamp >= ? AND timestamp < ? AND release != ''") ||
		!strings.HasSuffix(q, "GROUP BY release HAVING first >= ? ORDER BY first, release LIMIT ?") {
		t.Fatalf("query %q", q)
	}
	if want := []any{"p", from.Add(-releaseLookback), to, from, maxReleaseMarkers}; !slices.Equal(got, want) {
		t.Fatalf("args %v, want %v", got, want)
	}
	if len(clauses) != 1 || clauses[:2][1] != "" || len(args) != 1 {
		t.Fatalf("caller's slices changed: %q %v", clauses[:2], args)
	}
}

// TestDeployApps checks a deploy's scope reads the app = conditions only.
func TestDeployApps(t *testing.T) {
	a, b := uuid.New(), uuid.New()
	got := deployApps([]string{"app:eq:" + a.String(), "app:neq:" + b.String(), "env:eq:prod", "app:eq:" + b.String(), "bogus"})
	if !slices.Equal(got, []uuid.UUID{a, b}) {
		t.Fatalf("got %v", got)
	}
	if deployApps(nil) != nil {
		t.Fatal("want none")
	}
}
