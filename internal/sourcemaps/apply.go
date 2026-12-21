package sourcemaps

import (
	"context"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/fingerprint"
	"github.com/apilens/apilens/internal/stacktrace"
)

// Loader returns the stored source map of a project's Debug ID, nil when there
// is none.
type Loader interface {
	Load(ctx context.Context, project uuid.UUID, debugID string) ([]byte, error)
}

// Apply maps, in place, every frame of stack that carries a Debug ID, was not
// mapped by the runtime and has an uploaded map. A frame whose map is missing,
// unreadable or does not cover its position keeps the minified position; one
// whose map was never uploaded is marked SourceMapMissing. Each
// map is loaded once per call. A mapped frame is in app by its original file,
// so one that maps into node_modules is a library frame. Nothing is stored: the stored frames stay as
// they arrived.
func Apply(ctx context.Context, loader Loader, project uuid.UUID, stack *stacktrace.Stack) {
	if stack == nil {
		return
	}
	type loaded struct {
		m       *Map
		missing bool
	}
	maps := map[string]loaded{}
	mapOf := func(debugID string) loaded {
		if l, seen := maps[debugID]; seen {
			return l
		}
		var l loaded
		if raw, err := loader.Load(ctx, project, debugID); err == nil {
			if raw == nil {
				l.missing = true
			} else if decoded, err := Decode(raw); err == nil {
				l.m = decoded
			}
		}
		maps[debugID] = l
		return l
	}
	for i := range stack.Exceptions {
		for j := range stack.Exceptions[i].Frames {
			f := &stack.Exceptions[i].Frames[j]
			if f.DebugID == "" || f.RuntimeMapped || f.SourceMapped {
				continue
			}
			l := mapOf(f.DebugID)
			f.SourceMapMissing = l.missing
			if l.m == nil {
				continue
			}
			pos, ok := l.m.Original(f.Line, f.Column)
			if !ok {
				continue
			}
			f.File, f.Line, f.Column, f.SourceMapped = pos.File, pos.Line, pos.Column, true
			f.InApp = fingerprint.InApp(fingerprint.Node, f.File)
			if pos.Function != "" {
				f.Function = pos.Function
			}
		}
	}
}
