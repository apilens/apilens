package fingerprint

import (
	"strings"
	"testing"
)

func TestResponseMessage(t *testing.T) {
	long := strings.Repeat("x", 250)
	for _, c := range []struct{ name, body, want string }{
		{"message first", `{"message":"a","error":"b","detail":"c"}`, "a"},
		{"error.message", `{"error":{"message":"nested"},"detail":"c"}`, "nested"},
		{"error as string", `{"error":"plain","detail":"c"}`, "plain"},
		{"error as object without message falls through", `{"error":{"code":1},"detail":"c"}`, "c"},
		{"detail", `{"detail":"d","title":"t"}`, "d"},
		{"title", `{"title":"t","errors":[{"message":"e"}]}`, "t"},
		{"errors array", `{"errors":[{"message":"first"},{"message":"second"}]}`, "first"},
		{"empty string skipped", `{"message":"","detail":"d"}`, "d"},
		{"non-string skipped", `{"message":5,"detail":"d"}`, "d"},
		{"json without known field", `{"foo":"bar"}`, ""},
		{"non-json first line", "Bad gateway\nsecond line", "Bad gateway"},
		{"non-json crlf", "Bad gateway\r\nsecond", "Bad gateway"},
		{"json array is non-json", `["a"]`, `["a"]`},
		{"truncated json is non-json", `{"message":"cut`, `{"message":"cut`},
		{"200 character cut", long, long[:200]},
		{"cut counts characters", strings.Repeat("é", 250), strings.Repeat("é", 200)},
		{"empty body", "", ""},
		{"blank body", "   ", ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := ResponseMessage(c.body); got != c.want {
				t.Errorf("ResponseMessage(%q) = %q, want %q", c.body, got, c.want)
			}
		})
	}
}

func TestNormalizeMessage(t *testing.T) {
	for _, c := range []struct{ name, in, want string }{
		{"number", "User 123 not found", "User <n> not found"},
		{"uuid", "order 3f2a9c1e-1111-4222-8333-444455556666 missing", "order <uuid> missing"},
		{"hex id", "object 5f3a9c01b7 gone", "object <hex> gone"},
		{"email", "no account for jane.doe+x@example.com", "no account for <email>"},
		{"double quoted", `field "created_at" is invalid`, "field <value> is invalid"},
		{"single quoted", "key 'abc def' is taken", "key <value> is taken"},
		{"plain", "Insufficient disk space", "Insufficient disk space"},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := NormalizeMessage(c.in); got != c.want {
				t.Errorf("NormalizeMessage(%q) = %q, want %q", c.in, got, c.want)
			}
		})
	}
}

func TestResponseFingerprint(t *testing.T) {
	a := Response(404, `{"message":"User 123 not found"}`)
	b := Response(404, `{"message":"User 456 not found"}`)
	if a != b {
		t.Errorf("same message with other ids: %s != %s", a, b)
	}
	if len(a) != 16 {
		t.Errorf("fingerprint %q is not 16 hex digits", a)
	}
	if a == Response(410, `{"message":"User 123 not found"}`) {
		t.Error("the status is part of the fingerprint")
	}
	if a == Response(404, `{"message":"Order 123 not found"}`) {
		t.Error("a different message must differ")
	}
	if Response(500, "") != Response(500, "  ") {
		t.Error("no body: the status alone")
	}
	if Response(500, "") == a {
		t.Error("status alone differs from a message")
	}
}

func TestServerCaused(t *testing.T) {
	for msg, want := range map[string]bool{
		"Insufficient disk space":    true,
		"Database is locked":         true,
		"Connection refused by peer": true,
		"upstream TIMEOUT":           true,
		"Out of memory":              true,
		"Service unavailable":        true,
		"Internal error":             true,
		"invalid token":              false,
		"User <n> not found":         false,
		"":                           false,
	} {
		if got := ServerCaused(msg); got != want {
			t.Errorf("ServerCaused(%q) = %v, want %v", msg, got, want)
		}
	}
}
