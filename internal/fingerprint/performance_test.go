package fingerprint

import (
	"regexp"
	"strings"
	"testing"
)

func TestStatement(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		{"SELECT * FROM users WHERE id = 42", "SELECT * FROM users WHERE id = ?"},
		{"SELECT * FROM users WHERE id = $1", "SELECT * FROM users WHERE id = ?"},
		{"select *\n  from users\twhere name = 'O''Brien' and age > 3.5;", "select * from users where name = ? and age > ?"},
		{"SELECT * FROM t WHERE id IN (1, 2, 3)", "SELECT * FROM t WHERE id IN (?)"},
		{"SELECT * FROM t WHERE id IN ($1,$2)", "SELECT * FROM t WHERE id IN (?)"},
		{"INSERT INTO t (a, b) VALUES (1, 'x'), (2, 'y')", "INSERT INTO t (a, b) VALUES (?)"},
		{"SELECT * FROM orders2 WHERE user_id = %s", "SELECT * FROM orders2 WHERE user_id = ?"},
		{"SELECT * FROM t WHERE a = :name AND b = %(b)s", "SELECT * FROM t WHERE a = ? AND b = ?"},
		{"", ""},
	} {
		if got := Statement(c.in); got != c.want {
			t.Errorf("Statement(%q) = %q, want %q", c.in, got, c.want)
		}
	}
	if got := Statement("SELECT " + strings.Repeat("a, ", 400) + "b FROM t"); len([]rune(got)) != MaxStatementChars {
		t.Errorf("long statement is %d chars, want %d", len([]rune(got)), MaxStatementChars)
	}
}

func TestPathShape(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		{"https://api.stripe.com/v1/charges/123?expand=x", "/v1/charges/{id}"},
		{"http://inventory:8080/items/3f2504e0-4f89-11d3-9a0c-0305e82c3301/stock", "/items/{id}/stock"},
		{"/blobs/00a1b2c3d4e5f60718293a4b5c6d7e8f#top", "/blobs/{id}"},
		{"/v2/users/abc", "/v2/users/abc"},
		{"https://example.com", "/"},
		{"", "/"},
	} {
		if got := PathShape(c.in); got != c.want {
			t.Errorf("PathShape(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

func TestPerformance(t *testing.T) {
	a := Performance("n_plus_one_query", "GET /orders", "postgresql", "shop", "SELECT * FROM users WHERE id = ?")
	if !regexp.MustCompile(`^[0-9a-f]{16}$`).MatchString(a) {
		t.Fatalf("fingerprint %q is not 16 hex digits", a)
	}
	if a != Performance("n_plus_one_query", "GET /orders", "postgresql", "shop", "SELECT * FROM users WHERE id = ?") {
		t.Error("fingerprint is not stable")
	}
	for name, b := range map[string]string{
		"detector":  Performance("slow_query", "GET /orders", "postgresql", "shop", "SELECT * FROM users WHERE id = ?"),
		"endpoint":  Performance("n_plus_one_query", "GET /v2/orders", "postgresql", "shop", "SELECT * FROM users WHERE id = ?"),
		"target":    Performance("n_plus_one_query", "GET /orders", "postgresql", "crm", "SELECT * FROM users WHERE id = ?"),
		"statement": Performance("n_plus_one_query", "GET /orders", "postgresql", "shop", "SELECT * FROM carts WHERE id = ?"),
	} {
		if a == b {
			t.Errorf("a different %s gives the same fingerprint", name)
		}
	}
}
