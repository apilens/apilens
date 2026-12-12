package incidents_test

import (
	"reflect"
	"testing"

	"github.com/apilens/apilens/internal/incidents"
)

func TestDiagnosisLines(t *testing.T) {
	d := &incidents.Diagnosis{
		Origin:        incidents.DiagnosisAnswer{State: incidents.DiagnosisFound, Reason: "payments (INC-12)"},
		SuspectDeploy: incidents.DiagnosisAnswer{State: incidents.DiagnosisNotKnown, Reason: "Deploys are not tracked yet"},
		Code:          incidents.DiagnosisAnswer{State: incidents.DiagnosisFound, Reason: "payments/charge.py:88"},
	}
	want := []string{"Likely origin: payments (INC-12)", "Code: payments/charge.py:88"}
	if got := d.Lines(); !reflect.DeepEqual(got, want) {
		t.Errorf("Lines = %q, want %q (Not known answers are omitted)", got, want)
	}

	d.SuspectDeploy = incidents.DiagnosisAnswer{State: incidents.DiagnosisRuledOut, Reason: "v5 failed no more than v4"}
	want = []string{"Likely origin: payments (INC-12)", "Suspect deploy (ruled out): v5 failed no more than v4", "Code: payments/charge.py:88"}
	if got := d.Lines(); !reflect.DeepEqual(got, want) {
		t.Errorf("Lines = %q, want %q", got, want)
	}

	if got := (*incidents.Diagnosis)(nil).Lines(); len(got) != 0 {
		t.Errorf("nil Diagnosis Lines = %q, want none", got)
	}
}
