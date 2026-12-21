package incidents_test

import (
	"reflect"
	"testing"

	"github.com/apilens/apilens/internal/incidents"
)

func TestDiagnosisLines(t *testing.T) {
	d := &incidents.Diagnosis{
		Origin: incidents.DiagnosisAnswer{State: incidents.DiagnosisFound, Reason: "payments (INC-12)"},
		Code:   incidents.DiagnosisAnswer{State: incidents.DiagnosisFound, Reason: "payments/charge.py:88"},
	}
	want := []string{"Likely origin: payments (INC-12)", "Code: payments/charge.py:88"}
	if got := d.Lines(); !reflect.DeepEqual(got, want) {
		t.Errorf("Lines = %q, want %q (Not known answers are omitted)", got, want)
	}

	d.Code = incidents.DiagnosisAnswer{State: incidents.DiagnosisRuledOut, Reason: "outside your code"}
	want = []string{"Likely origin: payments (INC-12)", "Code (ruled out): outside your code"}
	if got := d.Lines(); !reflect.DeepEqual(got, want) {
		t.Errorf("Lines = %q, want %q", got, want)
	}

	if got := (*incidents.Diagnosis)(nil).Lines(); len(got) != 0 {
		t.Errorf("nil Diagnosis Lines = %q, want none", got)
	}
}
