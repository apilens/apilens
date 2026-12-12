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
