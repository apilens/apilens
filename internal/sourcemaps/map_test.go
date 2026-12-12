package sourcemaps_test

import (
	"os"
	"testing"

	"github.com/apilens/apilens/internal/sourcemaps"
)

// orders.min.js.map is esbuild's map of a minified orders.ts. Expected
// positions come from node's own module.SourceMap#findEntry on the same map,
// not from this decoder.
func fixture(t *testing.T) []byte {
	t.Helper()
	raw, err := os.ReadFile("testdata/orders.min.js.map")
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestOriginalPositionOfAMinifiedFrame(t *testing.T) {
	m, err := sourcemaps.Decode(fixture(t))
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name           string
		line, col      int
		file           string
		wantLine, col2 int
		function       string
	}{
		{"throw in loadOrder", 1, 509, "../orders.ts", 3, 11, "loadOrder"},
		{"call in handler", 1, 561, "../orders.ts", 9, 3, "handler"},
	} {
		got, ok := m.Original(tc.line, tc.col)
		if !ok {
			t.Fatalf("%s: no mapping", tc.name)
		}
		if got.File != tc.file || got.Line != tc.wantLine || got.Column != tc.col2 || got.Function != tc.function {
			t.Errorf("%s: got %+v, want %s:%d:%d %s", tc.name, got, tc.file, tc.wantLine, tc.col2, tc.function)
		}
	}
}

func TestNoMappingBeforeTheFirstSegment(t *testing.T) {
	m, err := sourcemaps.Decode(fixture(t))
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := m.Original(7, 1); ok {
		t.Error("a line the map does not cover must not map")
	}
}

func TestDecodeRejectsGarbage(t *testing.T) {
	for _, raw := range []string{``, `{`, `{"version":3,"sources":["a"],"mappings":"!!"}`, `{"version":3,"sections":[]}`} {
		if _, err := sourcemaps.Decode([]byte(raw)); err == nil {
			t.Errorf("Decode(%q) succeeded", raw)
		}
	}
}
