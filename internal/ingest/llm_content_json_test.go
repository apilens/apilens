package ingest

import (
	"strings"
	"testing"

	"github.com/apilens/apilens/internal/controlplane/privacy"
)

// Emails and keys are found in decoded JSON keys and string values, right
// after an escape too; numbers and untouched documents stay as sent; JSON
// inside a string is decoded and masked up to the depth limit.
func TestRedactJSON(t *testing.T) {
	for in, want := range map[string]string{
		`{"a":["x\nsk-proj-abcdefghijklmnop1234",1.50,true,null],"sk-proj-abcdefghijklmnop1234":{"b":"ok"}}`: `{"a":["x\n[redacted]",1.50,true,null],"[redacted]":{"b":"ok"}}`,
		`"mail\tjane@example.com"`:                   `"mail\t[redacted]"`,
		`[ "a\u000aAKIAABCDEFGHIJKLMNOP" ]`:          `["a\n[redacted]"]`,
		`{"html":"<b>&</b> jane@example.com"}`:       `{"html":"<b>&</b> [redacted]"}`,
		`{"t":"{\"k\":\"sk_live_abcdefghij1234\"}"}`: `{"t":"{\"k\":\"[redacted]\"}"}`,
		`{"clean":"{ \"spaced\": true }","n":1e3}`:   `{"clean":"{ \"spaced\": true }","n":1e3}`,
	} {
		if got, ok := redactJSON(privacy.Default, in, false, 1); !ok || got != want {
			t.Errorf("redactJSON(%s) = %s, %v; want %s", in, got, ok, want)
		}
	}
	for _, in := range []string{`{"a":1} {"b":2}`, `{"a":`, `plain sk-proj-abcdefghijklmnop1234`, `{"a":1,}`} {
		if got, ok := redactJSON(privacy.Default, in, false, 1); ok {
			t.Errorf("redactJSON(%s) = %s, want not JSON", in, got)
		}
	}
}

// The raw-text scan treats a JSON escape as a boundary and never skips text.
func TestRedactSecrets(t *testing.T) {
	for in, want := range map[string]string{
		`done\nsk-proj-abcdefghijklmnop1234`:      `done\n[redacted]`,
		`x\u000aAKIAABCDEFGHIJKLMNOP y`:           `x\u000a[redacted] y`,
		`mail\tjane@example.com`:                  `mail\t[redacted]`,
		`AIzaSyA1234567890abcdefghijklmnopqrstuv`: `[redacted]`,
		`rk_test_ZYXWVUTSRQ9876`:                  `[redacted]`,
		`plain words`:                             `plain words`,
	} {
		if got := redactSecrets(in); got != want {
			t.Errorf("redactSecrets(%q) = %q, want %q", in, got, want)
		}
	}
}

// Body fields are masked as the SDKs mask them: at any depth, a matching
// field's object or array masked whole, null and booleans kept.
func TestRedactJSONBodyFieldsLikeTheSDKs(t *testing.T) {
	deep := strings.Repeat(`{"n":`, 40) + `{"password":"hunter2"}` + strings.Repeat(`}`, 40)
	want := strings.Repeat(`{"n":`, 40) + `{"password":"[redacted]"}` + strings.Repeat(`}`, 40)
	for in, want := range map[string]string{
		deep: want,
		`{"token":{"a":1,"b":[2]},"secret":[1,2],"auth":null,"pwd":true,"ok":"x"}`: `{"token":"[redacted]","secret":"[redacted]","auth":null,"pwd":true,"ok":"x"}`,
		`[{"password":7}]`: `[{"password":"[redacted]"}]`,
	} {
		if got, ok := redactJSON(privacy.Default, in, true, 1); !ok || got != want {
			t.Errorf("redactJSON(%.60s...) =\n %.200s\nwant\n %.200s", in, got, want)
		}
	}
}
