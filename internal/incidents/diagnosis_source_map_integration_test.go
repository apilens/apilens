//go:build integration

package incidents_test

import (
	"os"
	"strings"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/incidents"
	"github.com/apilens/apilens/internal/sourcemaps"
)

const (
	minifiedDebugID = "85314830-023f-4cf1-a267-535f4e37bb17"
	minifiedFile    = "/app/dist/orders.min.js"
	// minifiedStack is the stack of orders.min.js (testdata of internal/sourcemaps):
	// 1:509 is the throw in loadOrder, 1:561 the call in handler.
	minifiedStack = "Error: order not found\n    at u (" + minifiedFile + ":1:509)\n    at h (" + minifiedFile + ":1:561)"
)

func (f *evidenceFixture) uploadMap(t *testing.T) {
	t.Helper()
	raw, err := os.ReadFile("../sourcemaps/testdata/orders.min.js.map")
	if err != nil {
		t.Fatal(err)
	}
	if err := sourcemaps.NewStore(f.conn).Put(f.ctx, f.seed.ProjectID, minifiedDebugID, raw, f.clock); err != nil {
		t.Fatal(err)
	}
}

func (f *evidenceFixture) minifiedCause(t *testing.T) db.Incident {
	t.Helper()
	inc := f.openIncident(t, "", 0)
	f.failingTraffic(t)
	f.stackIssueWithDebugIDs(t, "e5e5e5e5e5e5e5e5", minifiedStack, map[string]string{minifiedFile: minifiedDebugID})
	f.setCause(t, inc.ID, "e5e5e5e5e5e5e5e5")
	return inc
}

// TestCodeRowSaysTheSourceMapIsNotUploaded: a minified frame whose Debug ID has
// no map is a setup gap, answered Not known with the setup link, and its frames
// are marked so the page can say why they are still minified.
func TestCodeRowSaysTheSourceMapIsNotUploaded(t *testing.T) {
	f := newEvidenceFixture(t)
	inc := f.minifiedCause(t)

	code := f.codeRow(t, inc.ID)
	if code.State != incidents.DiagnosisNotKnown || code.Reason != "Source map not uploaded" {
		t.Fatalf("code = %+v, want Not known, source map not uploaded", code)
	}
	if code.Setup == nil || code.Setup.Path != "/settings/sdk" {
		t.Fatalf("setup = %+v, want the SDK setup page", code.Setup)
	}
	frames := code.Stack.Stack.Exceptions[0].Frames
	if len(frames) != 2 || !frames[0].SourceMapMissing || frames[0].File != minifiedFile {
		t.Fatalf("frames = %+v, want minified frames marked as missing their map", frames)
	}
}

// TestLateSourceMapMapsTheNextEvidenceCapture: the error arrived first and its
// map was uploaded after. The next capture of the open Incident maps the
// frames; once the Incident resolves, the frozen Evidence keeps them even when
// the map later changes.
func TestLateSourceMapMapsTheNextEvidenceCapture(t *testing.T) {
	f := newEvidenceFixture(t)
	inc := f.minifiedCause(t)
	if code := f.codeRow(t, inc.ID); code.State != incidents.DiagnosisNotKnown {
		t.Fatalf("before the upload: %+v", code)
	}

	f.uploadMap(t)
	f.clock = f.clock.Add(10 * time.Minute)
	f.capture(t)

	code := f.evidence(t, inc.ID, 0).Diagnosis.Code
	if code.State != incidents.DiagnosisFound || !strings.Contains(code.Reason, "orders.ts:3 in loadOrder") {
		t.Fatalf("after the upload: %+v, want Found at the original frame", code)
	}
	frames := code.Stack.Stack.Exceptions[0].Frames
	if frames[0].File != "../orders.ts" || frames[0].Line != 3 || frames[0].Function != "loadOrder" || !frames[0].SourceMapped || frames[0].SourceMapMissing {
		t.Fatalf("frames[0] = %+v, want the mapped frame", frames[0])
	}

	f.resolve(t, inc.ID)
	f.capture(t)
	frozen := f.evidence(t, inc.ID, 0)
	if !frozen.Frozen {
		t.Fatal("not frozen after resolve")
	}

	if err := sourcemaps.NewStore(f.conn).Put(f.ctx, f.seed.ProjectID, minifiedDebugID, []byte(`{"version":3,"sources":["other.ts"],"names":[],"mappings":"AAAA"}`), f.clock.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	f.clock = f.clock.Add(time.Hour)
	f.capture(t)
	again := f.evidence(t, inc.ID, 1).Diagnosis.Code.Stack.Stack.Exceptions[0].Frames[0]
	if again.File != "../orders.ts" || !again.SourceMapped {
		t.Fatalf("frozen frame = %+v, want the mapped frame kept", again)
	}
}
