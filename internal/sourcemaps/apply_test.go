package sourcemaps_test

import (
	"bytes"
	"context"
	"testing"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/sourcemaps"
	"github.com/apilens/apilens/internal/stacktrace"
)

const ordersID = "85314830-023f-4cf1-a267-535f4e37bb17"

type fakeLoader map[string][]byte

func (l fakeLoader) Load(_ context.Context, _ uuid.UUID, debugID string) ([]byte, error) {
	return l[debugID], nil
}

func stackOf(frames ...stacktrace.Frame) *stacktrace.Stack {
	return &stacktrace.Stack{Runtime: "node", Exceptions: []stacktrace.Exception{{Relation: stacktrace.Raised, Type: "Error", Frames: frames}}}
}

func TestMapsFramesThatCarryADebugID(t *testing.T) {
	stack := stackOf(
		stacktrace.Frame{Function: "u", File: "/app/dist/orders.min.js", Line: 1, Column: 509, InApp: true, DebugID: ordersID},
		stacktrace.Frame{Function: "x", File: "/app/dist/other.js", Line: 1, Column: 1, InApp: true},
	)
	sourcemaps.Apply(context.Background(), fakeLoader{ordersID: fixture(t)}, uuid.New(), stack)
	got := stack.Exceptions[0].Frames
	if f := got[0]; f.File != "../orders.ts" || f.Line != 3 || f.Column != 11 || f.Function != "loadOrder" || !f.SourceMapped {
		t.Errorf("mapped frame = %+v", f)
	}
	if f := got[1]; f.File != "/app/dist/other.js" || f.Function != "x" || f.SourceMapped {
		t.Errorf("frame without a Debug ID changed: %+v", f)
	}
}

func TestLeavesRuntimeMappedFramesAlone(t *testing.T) {
	frame := stacktrace.Frame{Function: "loadOrder", File: "/app/src/orders.ts", Line: 3, Column: 11, DebugID: ordersID, RuntimeMapped: true}
	stack := stackOf(frame)
	sourcemaps.Apply(context.Background(), fakeLoader{ordersID: fixture(t)}, uuid.New(), stack)
	if got := stack.Exceptions[0].Frames[0]; got != frame {
		t.Errorf("runtime-mapped frame changed: %+v", got)
	}
}

func TestMarksFramesWithoutAnUploadedMap(t *testing.T) {
	frame := stacktrace.Frame{Function: "u", File: "/app/dist/orders.min.js", Line: 1, Column: 509, DebugID: ordersID}
	stack := stackOf(frame)
	sourcemaps.Apply(context.Background(), fakeLoader{}, uuid.New(), stack)
	want := frame
	want.SourceMapMissing = true
	if got := stack.Exceptions[0].Frames[0]; got != want {
		t.Errorf("frame = %+v, want it unmapped and marked missing", got)
	}
}

func TestLeavesFramesOfAnUnreadableMapAlone(t *testing.T) {
	frame := stacktrace.Frame{Function: "u", File: "/app/dist/orders.min.js", Line: 1, Column: 509, DebugID: ordersID}
	stack := stackOf(frame)
	sourcemaps.Apply(context.Background(), fakeLoader{ordersID: []byte("not a map")}, uuid.New(), stack)
	if got := stack.Exceptions[0].Frames[0]; got != frame {
		t.Errorf("frame changed by an unreadable map: %+v", got)
	}
}

func TestMarksFramesMappedIntoLibrariesAsNotInApp(t *testing.T) {
	library := bytes.Replace(fixture(t), []byte(`"../orders.ts"`), []byte(`"../node_modules/router/lib/layer.js"`), 1)
	stack := stackOf(
		stacktrace.Frame{Function: "u", File: "/app/dist/orders.min.js", Line: 1, Column: 509, InApp: true, DebugID: ordersID},
		stacktrace.Frame{Function: "u", File: "/app/dist/server.min.js", Line: 1, Column: 509, InApp: true, DebugID: "own"},
	)
	sourcemaps.Apply(context.Background(), fakeLoader{ordersID: library, "own": fixture(t)}, uuid.New(), stack)
	got := stack.Exceptions[0].Frames
	if f := got[0]; f.File != "../node_modules/router/lib/layer.js" || f.InApp {
		t.Errorf("frame mapped into a library = %+v, want it not in app", f)
	}
	if f := got[1]; !f.InApp {
		t.Errorf("frame mapped into the app's own source = %+v, want it in app", f)
	}
}
