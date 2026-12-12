package fingerprint_test

import (
	"testing"

	"github.com/apilens/apilens/internal/fingerprint"
	"github.com/apilens/apilens/internal/stacktrace"
)

// The stack parser and the Fingerprint must name the same crash site, so a
// frame shown as the Issue's culprit is the frame its Fingerprint hashed.
func TestStackParserTopInAppFrameEqualsTheFingerprintsFrame(t *testing.T) {
	for name, payload := range fingerprint.Fixtures {
		t.Run(name, func(t *testing.T) {
			stack := stacktrace.Parse(payload)
			var got string
			if top := stack.TopInApp(); top != nil {
				if stack.Runtime == string(fingerprint.Java) {
					got = top.Module + "." + top.Function
				} else {
					got = top.File + ":" + top.Function
				}
			}
			if want := fingerprint.Frame(payload); fingerprint.Normalize(got) != want {
				t.Fatalf("parser top in-app frame %q, Fingerprint frame %q", got, want)
			}
		})
	}
}

// Fingerprints computed before the in-app rule was shared. Existing Issues are
// keyed by them, so they must never move without a Version bump (ADR 0017).
func TestFingerprintsOfExistingStacksAreUnchanged(t *testing.T) {
	for name, want := range map[string]string{
		"java":   "3ad2e2a898f60c08",
		"node":   "f1895d0e5f1a39ba",
		"python": "6f1d50533598d74c",
	} {
		if got := fingerprint.OfLog("KeyError: order 7 failed", fingerprint.Fixtures[name], ""); got != want {
			t.Errorf("%s: Fingerprint = %s, want %s", name, got, want)
		}
	}
	if got := fingerprint.OfLog("KeyError: order 7 failed", "just text", ""); got != "b7a450b81c854e1b" {
		t.Errorf("no frame: Fingerprint = %s", got)
	}
	if fingerprint.Version != 1 {
		t.Errorf("fingerprint.Version = %d, want 1", fingerprint.Version)
	}
}
