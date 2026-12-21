//go:build integration

package incidents_test

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/incidents"
	"github.com/apilens/apilens/internal/ingest"
	"github.com/apilens/apilens/internal/pipeline"
)

// diagnosisFixture is an Incident that started at f.started and has been
// captured 30 minutes in; the traffic of each case is set up relative
// to the start.
type diagnosisFixture struct {
	*evidenceFixture
}

func newDiagnosisFixture(t *testing.T) *diagnosisFixture {
	t.Helper()
	f := &diagnosisFixture{evidenceFixture: newEvidenceFixture(t)}
	f.clock = f.started.Add(30 * time.Minute)
	return f
}

// traffic is requests to /pay served by a Release, failing of them with a 500,
// spread from the offset over the next minutes, each in its own trace and
// fingerprinted as ingest does.
func (f *diagnosisFixture) traffic(t *testing.T, release string, offset time.Duration, requests, failing int) {
	t.Helper()
	rows := make([]pipeline.RequestRow, 0, requests)
	for i := range requests {
		status := uint16(200)
		if i < failing {
			status = 500
		}
		r := f.request(f.started.Add(offset+time.Duration(i%20)*time.Second), "POST", "/pay", status, 20, "")
		r.Release, r.Commit = release, "sha-"+release
		r.TraceID, r.SpanID = strings.ReplaceAll(uuid.NewString(), "-", ""), fmt.Sprintf("%016x", i+1)
		rows = append(rows, r)
	}
	ingest.StampResponseFingerprints(rows)
	f.insert(t, rows...)
}

// incident traffic happens in the first minutes of the Incident.
const during = time.Minute

func (f *diagnosisFixture) diagnosis(t *testing.T) incidents.Diagnosis {
	t.Helper()
	d, _ := f.diagnose(t)
	return d
}

func (f *diagnosisFixture) diagnose(t *testing.T) (incidents.Diagnosis, uuid.UUID) {
	t.Helper()
	inc := f.openIncident(t, "", 0)
	f.capture(t)
	d := f.evidence(t, inc.ID, 0).Diagnosis
	if d == nil {
		t.Fatal("no Diagnosis in the bundle")
	}
	return *d, inc.ID
}
