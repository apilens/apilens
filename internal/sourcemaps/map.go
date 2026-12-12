// Package sourcemaps stores source maps by Debug ID and maps the minified
// frames of an Issue's stack back to their original file, line and function
// when the stack is read (ADR 0021). Stored frames are never rewritten.
package sourcemaps

import (
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"regexp"
	"sort"
	"strings"
)

// Position is where a generated position came from.
type Position struct {
	File string
	// Line and Column are 1-based, as stack traces print them.
	Line, Column int
	// Function is the function enclosing the position in the original source;
	// empty when the map carries no sources or none is found.
	Function string
}

type segment struct {
	genCol  int
	source  int
	srcLine int
	srcCol  int
}

// Map is a decoded source map (version 3, not indexed).
type Map struct {
	sources  []string
	contents [][]string // lines of each source; nil when the map embeds none
	lines    [][]segment
}

type rawMap struct {
	Version        int       `json:"version"`
	Sources        []string  `json:"sources"`
	SourceRoot     string    `json:"sourceRoot"`
	SourcesContent []*string `json:"sourcesContent"`
	Mappings       string    `json:"mappings"`
	Sections       []any     `json:"sections"`
}

// Decode reads a source map. Indexed maps (sections) are not supported.
func Decode(raw []byte) (*Map, error) {
	var r rawMap
	if err := json.Unmarshal(raw, &r); err != nil {
		return nil, fmt.Errorf("source map: %w", err)
	}
	if r.Sections != nil {
		return nil, errors.New("source map: indexed maps are not supported")
	}
	if r.Version != 3 {
		return nil, fmt.Errorf("source map: version %d, want 3", r.Version)
	}
	m := &Map{sources: make([]string, len(r.Sources)), contents: make([][]string, len(r.Sources))}
	for i, s := range r.Sources {
		m.sources[i] = path.Clean(r.SourceRoot + s)
		if i < len(r.SourcesContent) && r.SourcesContent[i] != nil {
			m.contents[i] = strings.Split(*r.SourcesContent[i], "\n")
		}
	}
	lines, err := decodeMappings(r.Mappings, len(r.Sources))
	if err != nil {
		return nil, err
	}
	m.lines = lines
	return m, nil
}

const base64Chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

func decodeMappings(mappings string, sources int) ([][]segment, error) {
	var lines [][]segment
	var source, srcLine, srcCol int
	for _, line := range strings.Split(mappings, ";") {
		var segs []segment
		genCol := 0
		for _, part := range strings.Split(line, ",") {
			if part == "" {
				continue
			}
			vals, err := decodeVLQ(part)
			if err != nil {
				return nil, err
			}
			genCol += vals[0]
			if len(vals) == 1 {
				continue // generated-only segment
			}
			if len(vals) != 4 && len(vals) != 5 {
				return nil, fmt.Errorf("source map: segment %q has %d fields", part, len(vals))
			}
			source += vals[1]
			srcLine += vals[2]
			srcCol += vals[3]
			if source < 0 || source >= sources {
				return nil, fmt.Errorf("source map: source index %d out of range", source)
			}
			segs = append(segs, segment{genCol: genCol, source: source, srcLine: srcLine, srcCol: srcCol})
		}
		lines = append(lines, segs)
	}
	return lines, nil
}

func decodeVLQ(s string) ([]int, error) {
	var out []int
	value, shift := 0, 0
	for _, c := range s {
		digit := strings.IndexRune(base64Chars, c)
		if digit < 0 {
			return nil, fmt.Errorf("source map: invalid base64 %q", c)
		}
		value += (digit & 31) << shift
		if digit&32 != 0 {
			shift += 5
			if shift > 30 {
				return nil, errors.New("source map: VLQ too long")
			}
			continue
		}
		if value&1 != 0 {
			value = -(value >> 1)
		} else {
			value >>= 1
		}
		out = append(out, value)
		value, shift = 0, 0
	}
	if shift != 0 {
		return nil, errors.New("source map: truncated VLQ")
	}
	return out, nil
}

// Original maps a generated position (1-based line and column, as V8 prints
// them) to its source. It reports false when the map has no segment at or
// before the column on that line.
func (m *Map) Original(line, col int) (Position, bool) {
	if line < 1 || line > len(m.lines) {
		return Position{}, false
	}
	segs := m.lines[line-1]
	i := sort.Search(len(segs), func(i int) bool { return segs[i].genCol > col-1 }) - 1
	if i < 0 {
		return Position{}, false
	}
	s := segs[i]
	return Position{File: m.sources[s.source], Line: s.srcLine + 1, Column: s.srcCol + 1, Function: m.enclosingFunction(s)}, true
}

var functionDeclarations = []*regexp.Regexp{
	regexp.MustCompile(`\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*[(<]`),
	regexp.MustCompile(`\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)`),
	regexp.MustCompile(`^\s*(?:(?:public|private|protected|static|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^{]+)?\{\s*$`),
}

var notFunctions = map[string]bool{"if": true, "for": true, "while": true, "switch": true, "catch": true, "with": true}

// enclosingFunction scans back from the segment's line for the nearest
// function declaration. Names in a map's `names` mark identifiers, not the
// function around a call site, so they are not used.
func (m *Map) enclosingFunction(s segment) string {
	src := m.contents[s.source]
	for l := min(s.srcLine, len(src)-1); l >= 0; l-- {
		for _, re := range functionDeclarations {
			if sub := re.FindStringSubmatch(src[l]); sub != nil && !notFunctions[sub[1]] {
				return sub[1]
			}
		}
	}
	return ""
}
