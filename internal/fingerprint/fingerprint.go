// Package fingerprint computes the Fingerprint of an exception: a stable
// 16-hex-digit id that groups the occurrences of one defect whatever ids their
// messages carry (ADR 0017). Pure functions over the standard library.
//
// An exception groups by its type plus its normalised top in-app frame, or by
// its normalised message when its stack has no in-app frame. This is the
// grouping the Errors page used to compute at read time; sql.go holds the same
// rules as ClickHouse SQL for rows written before Fingerprints were stored.
package fingerprint

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"regexp"
)

// Version is the fingerprint algorithm version stored with every Fingerprint.
const Version = 1

var (
	pythonFrame = regexp.MustCompile(`File "([^"]+)", line [0-9]+, in ([^ \n]+)`)
	javaFrame   = regexp.MustCompile(`\n[ \t]*at (?:[^ \t\n(/]*/)*([^ \t\n(/]+)[(]`)
	nodeFrame   = regexp.MustCompile(`\n[ \t]*at (?:async )?(?:new )?(?:([^ \t\n()]+) [(])?([^ \t\n()]+?):[0-9]+:[0-9]+[)]?`)
	pythonLib   = regexp.MustCompile(PythonLibraryFrame)
	javaLib     = regexp.MustCompile(JavaLibraryFrame)
	nodeLib     = regexp.MustCompile(NodeLibraryFrame)
	typePrefix  = regexp.MustCompile(`^[ ]*([A-Za-z0-9_.$]+):`)
	idReplacers = []struct {
		re  *regexp.Regexp
		sub string
	}{
		{regexp.MustCompile(`[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}`), "<uuid>"},
		{regexp.MustCompile(`\b0[xX][0-9a-fA-F]+\b`), "<hex>"},
		{regexp.MustCompile(`\b[0-9a-fA-F]*([0-9][a-fA-F]|[a-fA-F][0-9])[0-9a-fA-F]*\b`), "<hex>"},
		{regexp.MustCompile(`[0-9]+`), "<n>"},
	}
)

// Normalize replaces the ids of a text: uuids, 0x and long hex runs, and digit
// runs, so "order 123 not found" and "order 9 not found" read the same.
func Normalize(s string) string {
	for _, r := range idReplacers {
		s = r.re.ReplaceAllString(s, r.sub)
	}
	return s
}

// Frame is the normalised top in-app frame of a stack trace, empty when it has
// none. Python tracebacks list the innermost frame last, Java and V8 stacks
// first; frames of libraries and the runtime are skipped.
func Frame(payload string) string {
	var frame string
	if frames := inApp(pythonFrame.FindAllStringSubmatch(payload, -1), 1, pythonLib); len(frames) > 0 {
		last := frames[len(frames)-1]
		frame = last[1] + ":" + last[2]
	} else if frames := inApp(javaFrame.FindAllStringSubmatch(payload, -1), 1, javaLib); len(frames) > 0 {
		frame = frames[0][1]
	} else if frames := inApp(nodeFrame.FindAllStringSubmatch(payload, -1), 2, nodeLib); len(frames) > 0 {
		frame = frames[0][2] + ":" + frames[0][1]
	}
	return Normalize(frame)
}

// inApp keeps the matches whose group at index lib does not match the library pattern.
func inApp(matches [][]string, lib int, library *regexp.Regexp) [][]string {
	var out [][]string
	for _, m := range matches {
		if !library.MatchString(m[lib]) {
			out = append(out, m)
		}
	}
	return out
}

// Type is the exception class of a log: the exception.type attribute the SDKs
// set, else the class name before the first colon of the "<type>: <message>"
// message.
func Type(message, attrType string) string {
	if attrType != "" {
		return attrType
	}
	if m := typePrefix.FindStringSubmatch(message); m != nil {
		return m[1]
	}
	return ""
}

// Exception is the Fingerprint of an exception: its type and its top in-app
// frame (see Frame), or its message when there is no frame. The message may be
// raw; ids in it are normalised.
func Exception(excType, topInAppFrame, message string) string {
	key := "message:" + Normalize(message)
	if topInAppFrame != "" {
		key = "frame:" + topInAppFrame
	}
	sum := sha256.Sum256([]byte(fmt.Sprintf("v%d|%s|%s", Version, excType, key)))
	return hex.EncodeToString(sum[:])[:16]
}

// OfLog is the Fingerprint of an exception log: its message "<type>: <message>",
// its stack trace payload and its exception.type attribute (may be empty).
func OfLog(message, payload, attrType string) string {
	return Exception(Type(message, attrType), Frame(payload), message)
}
