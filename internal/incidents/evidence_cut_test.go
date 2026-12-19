package incidents

import "testing"

func TestCutLowestLogLevelFlagsOnlySamplesThatLostLines(t *testing.T) {
	samples := []EvidenceSample{
		{Role: SampleWorst, Logs: []EvidenceLog{{SeverityNumber: 5}, {SeverityNumber: 17}}},
		{Role: SampleFirst, Logs: []EvidenceLog{{SeverityNumber: 9}, {SeverityNumber: 17}}},
	}
	if !cutLowestLogLevel(samples) {
		t.Fatal("nothing cut")
	}
	if !samples[0].LogsCut || len(samples[0].Logs) != 1 {
		t.Fatalf("worst = %+v, want its DEBUG line cut and flagged", samples[0])
	}
	if samples[1].LogsCut || len(samples[1].Logs) != 2 {
		t.Fatalf("first = %+v, want untouched and not flagged", samples[1])
	}
}
