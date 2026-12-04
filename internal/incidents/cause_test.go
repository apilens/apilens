package incidents

import "testing"

func TestSplitCause(t *testing.T) {
	cases := []struct {
		name        string
		shares      []FingerprintShare
		fixed       string
		cause       string
		relatedWant []string
	}{
		{"70 and 30 give a Cause and a Related issue", []FingerprintShare{{Fingerprint: "aaaaaaaaaaaaaaaa", Share: 0.7}, {Fingerprint: "bbbbbbbbbbbbbbbb", Share: 0.3}}, "", "aaaaaaaaaaaaaaaa", []string{"bbbbbbbbbbbbbbbb"}},
		{"95 and 5 give no Related issue", []FingerprintShare{{Fingerprint: "aaaaaaaaaaaaaaaa", Share: 0.95}, {Fingerprint: "bbbbbbbbbbbbbbbb", Share: 0.05}}, "", "aaaaaaaaaaaaaaaa", nil},
		{"exactly 50 is the Cause and exactly 10 is Related", []FingerprintShare{{Fingerprint: "aaaaaaaaaaaaaaaa", Share: 0.5}, {Fingerprint: "bbbbbbbbbbbbbbbb", Share: 0.1}}, "", "aaaaaaaaaaaaaaaa", []string{"bbbbbbbbbbbbbbbb"}},
		{"no Issue reaches 50 so there is no Cause", []FingerprintShare{{Fingerprint: "aaaaaaaaaaaaaaaa", Share: 0.4}, {Fingerprint: "bbbbbbbbbbbbbbbb", Share: 0.3}}, "", "", []string{"aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"}},
		{"a person's Cause is kept and the old one becomes Related", []FingerprintShare{{Fingerprint: "aaaaaaaaaaaaaaaa", Share: 0.8}, {Fingerprint: "bbbbbbbbbbbbbbbb", Share: 0.15}}, "bbbbbbbbbbbbbbbb", "", []string{"aaaaaaaaaaaaaaaa"}},
		{"nothing failed", nil, "", "", nil},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			cause, related := SplitCause(c.shares, c.fixed)
			got := ""
			if cause != nil {
				got = cause.Fingerprint
			}
			if got != c.cause {
				t.Errorf("cause = %q, want %q", got, c.cause)
			}
			var fps []string
			for _, r := range related {
				fps = append(fps, r.Fingerprint)
			}
			if len(fps) != len(c.relatedWant) {
				t.Fatalf("related = %v, want %v", fps, c.relatedWant)
			}
			for i := range fps {
				if fps[i] != c.relatedWant[i] {
					t.Errorf("related = %v, want %v", fps, c.relatedWant)
				}
			}
		})
	}
}

func TestCauseTitle(t *testing.T) {
	cases := []struct {
		issue, app string
		endpoints  int
		want       string
	}{
		{"412 Insufficient disk space", "backend", 4, "412 Insufficient disk space on backend · 4 endpoints"},
		{"412 Insufficient disk space", "backend", 1, "412 Insufficient disk space on backend · 1 endpoint"},
		{"412 Insufficient disk space", "backend", 0, "412 Insufficient disk space on backend"},
	}
	for _, c := range cases {
		if got := CauseTitle(c.issue, c.app, c.endpoints); got != c.want {
			t.Errorf("CauseTitle(%q, %q, %d) = %q, want %q", c.issue, c.app, c.endpoints, got, c.want)
		}
	}
}
