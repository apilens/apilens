package fingerprint

import (
	"regexp"
	"strconv"
	"strings"
)

// Location is where the top in-app frame of a stack trace points: the file as
// the trace names it (absolute, module-like or a bundler URL), its line and
// the function. It is the frame Frame picks, with the line Frame drops.
type Location struct {
	File     string
	Line     int
	Function string
}

var (
	pythonLocation = regexp.MustCompile(`File "([^"]+)", line ([0-9]+), in ([^ \n]+)`)
	// at com.acme.inventory.Reserve.reserve(Reserve.java:88)
	javaLocation = regexp.MustCompile(`\n[ \t]*at (?:[^ \t\n(/]*/)*([^ \t\n(/]+)[(]([^():\n]+):([0-9]+)[)]`)
	// at reserve (/app/src/reserve.js:88:12), at /app/src/reserve.js:88:12
	nodeLocation = regexp.MustCompile(`\n[ \t]*at (?:async )?(?:new )?(?:([^ \t\n()]+) [(])?([^ \t\n()]+?):([0-9]+):[0-9]+[)]?`)
)

// TopLocation is the Location of the top in-app frame of payload, with the
// same rules as Frame: Python tracebacks list the innermost frame last, Java
// and V8 stacks first, and frames of libraries and the runtime are skipped.
// false when the trace has no in-app frame with a line.
//
// A Java frame names a class, not a file: the file is the class's package as
// a path plus the source file name (com/acme/inventory/Reserve.java), which
// is how it sits under src/main/java in a repository.
func TopLocation(payload string) (Location, bool) {
	if frames := inApp(pythonLocation.FindAllStringSubmatch(payload, -1), 1, pythonLib); len(frames) > 0 {
		m := frames[len(frames)-1]
		return location(m[1], m[2], m[3])
	}
	if frames := inApp(javaLocation.FindAllStringSubmatch(payload, -1), 1, javaLib); len(frames) > 0 {
		m := frames[0]
		qualified, file := m[1], m[2]
		function := qualified
		pkg := ""
		// com.acme.inventory.Reserve.reserve: drop the method, then the class.
		if i := strings.LastIndexByte(qualified, '.'); i > 0 {
			function = qualified[i+1:]
			class := qualified[:i]
			if j := strings.LastIndexByte(class, '.'); j > 0 {
				pkg = strings.ReplaceAll(class[:j], ".", "/") + "/"
			}
		}
		return location(pkg+file, m[3], function)
	}
	if frames := inApp(nodeLocation.FindAllStringSubmatch(payload, -1), 2, nodeLib); len(frames) > 0 {
		m := frames[0]
		return location(m[2], m[3], m[1])
	}
	return Location{}, false
}

func location(file, line, function string) (Location, bool) {
	n, err := strconv.Atoi(line)
	if err != nil || n <= 0 || file == "" {
		return Location{}, false
	}
	return Location{File: file, Line: n, Function: function}, true
}
