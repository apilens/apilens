package query

import "testing"

func TestCSVTextGuardsFormulas(t *testing.T) {
	for in, want := range map[string]string{
		"":                         "",
		"acme":                     "acme",
		"/orders/{id}":             "/orders/{id}",
		"10.0.0.1":                 "10.0.0.1",
		"[redacted]":               "[redacted]",
		"a=b":                      "a=b",
		"=HYPERLINK(\"http://x\")": "'=HYPERLINK(\"http://x\")",
		"+1":                       "'+1",
		"-2+3":                     "'-2+3",
		"@SUM(A1)":                 "'@SUM(A1)",
		"|calc":                    "'|calc",
		"%0A=1":                    "'%0A=1",
		"  =1+1":                   "'  =1+1",
		" @x":                      "' @x",
		"\t=1":                     "'\t=1",
		"\rx":                      "'\rx",
		"\nx":                      "'\nx",
		"\tplain":                  "'\tplain",
		"   ":                      "   ",
	} {
		if got := csvText(in); got != want {
			t.Errorf("csvText(%q) = %q, want %q", in, got, want)
		}
	}
}
