package sourcemaps

import (
	"context"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/stacktrace"
)

// Loader returns the stored source map of a project's Debug ID, nil when there
// is none.
type Loader interface {
	Load(ctx context.Context, project uuid.UUID, debugID string) ([]byte, error)
}

// Apply maps, in place, every frame of stack that carries a Debug ID, was not
// mapped by the runtime and has an uploaded map. A frame whose map is missing,
// unreadable or does not cover its position keeps the minified position. Each
// map is loaded once per call. Nothing is stored: the stored frames stay as
// they arrived.
func Apply(ctx context.Context, loader Loader, project uuid.UUID, stack *stacktrace.Stack) {
	if stack == nil {
		return
	}
	maps := map[string]*Map{}
	mapOf := func(debugID string) *Map {
		if m, seen := maps[debugID]; seen {
			return m
		}
		var m *Map
		if raw, err := loader.Load(ctx, project, debugID); err == nil && raw != nil {
			if decoded, err := Decode(raw); err == nil {
				m = decoded
			}
		}
		maps[debugID] = m
		return m
	}
	for i := range stack.Exceptions {
		for j := range stack.Exceptions[i].Frames {
			f := &stack.Exceptions[i].Frames[j]
			if f.DebugID == "" || f.RuntimeMapped || f.SourceMapped {
				continue
			}
			m := mapOf(f.DebugID)
			if m == nil {
				continue
			}
			pos, ok := m.Original(f.Line, f.Column)
			if !ok {
				continue
			}
			f.File, f.Line, f.Column, f.SourceMapped = pos.File, pos.Line, pos.Column, true
			if pos.Function != "" {
				f.Function = pos.Function
			}
		}
	}
}
