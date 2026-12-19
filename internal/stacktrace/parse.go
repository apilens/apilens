// Package stacktrace parses the raw stack text of an exception into frames at
// ingest, for Python, Node and JVM stacks; any other runtime yields
// no frames and keeps raw text only. It is ported from the console's stack
// parser and shares the Fingerprint's in-app rule (fingerprint.InApp), so the
// top in-app frame here is the frame the Fingerprint hashes.
//
// A frame holds where the code is and the source line the runtime printed,
// never variables. Frames are ordered innermost first, the crash site at
// index 0, whatever order the runtime prints them in.
package stacktrace

import (
	"encoding/json"
	"regexp"
	"strconv"
	"strings"

	"github.com/apilens/apilens/internal/fingerprint"
)

// Relation of an exception to the raised one.
const (
	Raised     = "raised"
	Cause      = "cause"
	Context    = "context"
	Suppressed = "suppressed"
)

// Frame is one call of a stack.
type Frame struct {
	Function string `json:"function,omitempty" doc:"The function or method name."`
	// Module is the package or class: set for JVM frames.
	Module string `json:"module,omitempty" doc:"The package or class, for JVM frames."`
	// File as the runtime printed it.
	File   string `json:"file,omitempty" doc:"The file as the runtime printed it, or as its source map names it."`
	Line   int    `json:"line,omitempty" doc:"The 1-based line."`
	Column int    `json:"column,omitempty" doc:"The 1-based column, where the runtime prints one."`
	InApp  bool   `json:"in_app" doc:"The frame is the app's own code, not a library or the runtime."`
	// Source is the code line, only where the runtime prints it (Python).
	Source string `json:"source,omitempty" doc:"The code line, where the runtime prints it (Python)."`
	// RuntimeMapped marks a frame the runtime already mapped through source
	// maps (Node's own support). Reads never map such a frame again.
	RuntimeMapped bool `json:"runtime_mapped,omitempty" doc:"The runtime already mapped the frame through source maps."`
	// DebugID is the Debug ID of the file, sent by the SDK; it finds the
	// file's uploaded source map.
	DebugID string `json:"debug_id,omitempty" doc:"The Debug ID of the file, which finds its uploaded source map."`
	// SourceMapped marks a frame whose File, Line, Column and Function were
	// mapped from an uploaded source map when the Issue was read. Never stored.
	SourceMapped bool `json:"source_mapped,omitempty" doc:"File, line, column and function were mapped from an uploaded source map."`
	// URL links an in-app frame to its file and line in the app's repository
	// (internal/sourcelinks). Built when the stack is read; never stored.
	URL string `json:"url,omitempty" doc:"A link to the file and line in the app's repository."`
	// SourceMapMissing marks a frame that has a Debug ID but no uploaded map,
	// so it is still minified. Set when read, never stored.
	SourceMapMissing bool `json:"source_map_missing,omitempty" doc:"The frame has a Debug ID but no uploaded source map, so it is still minified."`
}

// Exception is one exception of a chain with its frames, innermost first.
type Exception struct {
	Relation string  `json:"relation" enum:"raised,cause,context,suppressed" doc:"How the exception relates to the raised one."`
	Type     string  `json:"type" doc:"The exception type or class."`
	Message  string  `json:"message,omitempty" doc:"The exception message."`
	Frames   []Frame `json:"frames" doc:"The frames, innermost first."`
}

// Stack is a parsed stack: the raised exception first, then its causes.
type Stack struct {
	Runtime    string      `json:"runtime" doc:"The runtime the stack was parsed as."`
	Exceptions []Exception `json:"exceptions" doc:"The raised exception first, then its causes."`
	// Truncated is the characters the SDK or ingest cut from the middle.
	Truncated int `json:"truncated,omitempty" doc:"Characters the SDK or ingest cut from the middle."`
}

var (
	truncatedMarker = regexp.MustCompile(`\n?…\[(\d+) chars truncated\]…\n?`)

	pythonHeader = regexp.MustCompile(`(?m)^\s*Traceback \(most recent call last\):\s*$`)
	javaDetect   = regexp.MustCompile(`(?m)^\s+at [\w$.<>/-]+\([^()]*\.(?:java|kt|scala|groovy):\d+\)$|^\s+at [\w$.<>/-]+\((?:Native Method|Unknown Source)\)$`)
	nodeDetect   = regexp.MustCompile(`(?m)^\s+at .+(?::\d+:\d+\)?|\(native\)|\(<anonymous>\))$`)

	pythonFrame   = regexp.MustCompile(`^\s*File "(.+)", line (\d+)(?:, in (.+))?$`)
	pythonCaret   = regexp.MustCompile(`^\s+[~^]+\s*$`)
	pythonSource  = regexp.MustCompile(`^\s{4,}\S`)
	pythonCause   = "The above exception was the direct cause of the following exception:"
	pythonContext = "During handling of the above exception, another exception occurred:"

	nodeFrame = regexp.MustCompile(`^\s+at (?:(?:async |new )?(.+?) \((.+?)\)|(.+?))$`)
	nodePos   = regexp.MustCompile(`^(.*?):(\d+)(?::(\d+))?$`)
	causedBy  = regexp.MustCompile(`^\s*Caused by: (.*)$`)

	javaFrame  = regexp.MustCompile(`^\s+at (?:[^\s(/]*/)*([^\s(/]+)\((.*)\)$`)
	javaPos    = regexp.MustCompile(`^(.*?):(\d+)$`)
	suppressed = regexp.MustCompile(`^\s*Suppressed: (.*)$`)
)

// Parse reads the raw stack text of an exception. It returns nil when the text
// is of no known runtime or holds no frame.
func Parse(payload string) *Stack {
	s := &Stack{}
	if m := truncatedMarker.FindStringSubmatch(payload); m != nil {
		s.Truncated, _ = strconv.Atoi(m[1])
		payload = truncatedMarker.ReplaceAllString(payload, "\n")
	}
	text := strings.ReplaceAll(payload, "\r\n", "\n")
	switch {
	case pythonHeader.MatchString(text):
		s.Runtime, s.Exceptions = string(fingerprint.Python), parsePython(text)
	case javaDetect.MatchString(text):
		s.Runtime, s.Exceptions = string(fingerprint.Java), parseJava(text)
	case nodeDetect.MatchString(text):
		s.Runtime, s.Exceptions = string(fingerprint.Node), parseNode(text)
	default:
		return nil
	}
	for _, e := range s.Exceptions {
		if len(e.Frames) > 0 {
			return s
		}
	}
	return nil
}

// TopInApp is the crash site in the app's own code: the first in-app frame of
// the raised exception, else of its causes. Nil when no frame is in-app. It is
// the frame the Fingerprint hashes.
func (s *Stack) TopInApp() *Frame {
	if s == nil {
		return nil
	}
	for _, e := range s.Exceptions {
		for i := range e.Frames {
			if e.Frames[i].InApp {
				return &e.Frames[i]
			}
		}
	}
	return nil
}

// MarkRuntimeMapped flags every frame as already mapped by the runtime.
func (s *Stack) MarkRuntimeMapped() {
	if s == nil {
		return
	}
	for i := range s.Exceptions {
		for j := range s.Exceptions[i].Frames {
			s.Exceptions[i].Frames[j].RuntimeMapped = true
		}
	}
}

// AttachDebugIDs sets the Debug ID of every frame whose file is in ids, keyed
// by file without a file:// prefix.
func (s *Stack) AttachDebugIDs(ids map[string]string) {
	if s == nil || len(ids) == 0 {
		return
	}
	for i := range s.Exceptions {
		for j := range s.Exceptions[i].Frames {
			f := &s.Exceptions[i].Frames[j]
			f.DebugID = ids[strings.TrimPrefix(f.File, "file://")]
		}
	}
}

// JSON is the stack as stored beside the raw text; empty for a nil stack.
func (s *Stack) JSON() string {
	if s == nil {
		return ""
	}
	b, _ := json.Marshal(s)
	return string(b)
}

// splitHeader splits "Type: message" at the first ": "; a line without one is all type.
func splitHeader(lines []string) (typ, message string) {
	if len(lines) == 0 {
		return "", ""
	}
	typ = strings.TrimSpace(lines[0])
	if at := strings.Index(lines[0], ": "); at > 0 {
		typ, message = strings.TrimSpace(lines[0][:at]), lines[0][at+2:]
	}
	if rest := strings.TrimRight(strings.Join(lines[1:], "\n"), "\n "); rest != "" {
		message += "\n" + rest
	}
	return typ, message
}

func reverse(frames []Frame) []Frame {
	for i, j := 0, len(frames)-1; i < j; i, j = i+1, j-1 {
		frames[i], frames[j] = frames[j], frames[i]
	}
	return frames
}

// parsePython reads traceback.format_exception text, which prints the chain
// root first: the last traceback is the raised exception.
func parsePython(text string) []Exception {
	type segment struct {
		link  string // how the segment above relates to this one
		lines []string
	}
	segs := []segment{{}}
	for _, line := range strings.Split(text, "\n") {
		switch strings.TrimSpace(line) {
		case pythonCause:
			segs = append(segs, segment{link: Cause})
		case pythonContext:
			segs = append(segs, segment{link: Context})
		default:
			segs[len(segs)-1].lines = append(segs[len(segs)-1].lines, line)
		}
	}
	var out []Exception
	for i := len(segs) - 1; i >= 0; i-- {
		e := pythonException(segs[i].lines)
		if i == len(segs)-1 {
			e.Relation = Raised
		} else {
			e.Relation = segs[i+1].link
		}
		if len(e.Frames) > 0 || e.Type != "" {
			out = append(out, e)
		}
	}
	return out
}

func pythonException(lines []string) Exception {
	e := Exception{Frames: []Frame{}}
	var header []string
	for i := 0; i < len(lines); i++ {
		line := lines[i]
		if len(header) > 0 {
			header = append(header, line)
			continue
		}
		if strings.TrimSpace(line) == "" || pythonHeader.MatchString(line) {
			continue
		}
		if m := pythonFrame.FindStringSubmatch(line); m != nil {
			n, _ := strconv.Atoi(m[2])
			f := Frame{Function: m[3], File: m[1], Line: n, InApp: fingerprint.InApp(fingerprint.Python, m[1])}
			if i+1 < len(lines) && pythonSource.MatchString(lines[i+1]) && !pythonFrame.MatchString(lines[i+1]) && !pythonCaret.MatchString(lines[i+1]) {
				f.Source = strings.TrimSpace(lines[i+1])
				i++
			}
			for i+1 < len(lines) && pythonCaret.MatchString(lines[i+1]) {
				i++
			}
			e.Frames = append(e.Frames, f)
		} else if !strings.HasPrefix(line, " ") && !strings.HasPrefix(line, "\t") {
			header = append(header, line)
		}
	}
	e.Type, e.Message = splitHeader(header)
	e.Frames = reverse(e.Frames)
	return e
}

// parseChain reads the stacks of Node and the JVM: a header, its frames, and
// "Caused by:" blocks after it.
func parseChain(text string, relations []*regexp.Regexp, relationNames []string, frame func(string) (Frame, bool)) []Exception {
	var out []Exception
	var cur *Exception
	var header []string
	flush := func() {
		if cur != nil {
			cur.Type, cur.Message = splitHeader(header)
			out = append(out, *cur)
			cur = nil
		}
	}
	start := func(relation, first string) {
		flush()
		cur = &Exception{Relation: relation, Frames: []Frame{}}
		header = []string{first}
	}
	for _, line := range strings.Split(text, "\n") {
		matched := false
		for i, re := range relations {
			if m := re.FindStringSubmatch(line); m != nil {
				start(relationNames[i], m[1])
				matched = true
				break
			}
		}
		switch {
		case matched:
		case cur == nil:
			if strings.TrimSpace(line) != "" {
				start(Raised, line)
			}
		default:
			if f, ok := frame(line); ok {
				cur.Frames = append(cur.Frames, f)
			} else if len(cur.Frames) == 0 && !strings.HasPrefix(strings.TrimSpace(line), "... ") {
				header = append(header, line)
			}
		}
	}
	flush()
	return out
}

func parseNode(text string) []Exception {
	return parseChain(text, []*regexp.Regexp{causedBy}, []string{Cause}, func(line string) (Frame, bool) {
		m := nodeFrame.FindStringSubmatch(line)
		if m == nil {
			return Frame{}, false
		}
		loc, fn := m[3], ""
		if m[2] != "" {
			loc, fn = m[2], m[1]
		}
		f := Frame{Function: fn, File: loc}
		if p := nodePos.FindStringSubmatch(loc); p != nil {
			f.File = p[1]
			f.Line, _ = strconv.Atoi(p[2])
			f.Column, _ = strconv.Atoi(p[3])
		}
		f.InApp = fingerprint.InApp(fingerprint.Node, f.File)
		return f, true
	})
}

func parseJava(text string) []Exception {
	return parseChain(text, []*regexp.Regexp{causedBy, suppressed}, []string{Cause, Suppressed}, func(line string) (Frame, bool) {
		m := javaFrame.FindStringSubmatch(line)
		if m == nil {
			return Frame{}, false
		}
		f := Frame{Function: m[1], File: m[2], InApp: fingerprint.InApp(fingerprint.Java, m[1])}
		if at := strings.LastIndex(m[1], "."); at > 0 {
			f.Module, f.Function = m[1][:at], m[1][at+1:]
		}
		if p := javaPos.FindStringSubmatch(m[2]); p != nil {
			f.File = p[1]
			f.Line, _ = strconv.Atoi(p[2])
		}
		return f, true
	})
}
