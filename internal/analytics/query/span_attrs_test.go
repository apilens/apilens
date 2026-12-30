package query

import (
	"reflect"
	"testing"
)

func TestParseSpanAttrs(t *testing.T) {
	got, err := parseSpanAttrs([]string{"db.statement:contains:a:b", "user.id:exists", "http.status_code:eq:500"})
	if err != nil {
		t.Fatal(err)
	}
	want := []spanAttrCond{{"db.statement", "contains", "a:b"}, {"user.id", "exists", ""}, {"http.status_code", "eq", "500"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v, want %+v", got, want)
	}
	sql, args := spanAttrSQL(got)
	if sql != " AND positionCaseInsensitiveUTF8(attributes[?], ?) > 0 AND mapContains(attributes, ?) AND attributes[?] = ?" || len(args) != 5 {
		t.Fatalf("sql %q args %v", sql, args)
	}
	for _, bad := range [][]string{{"x"}, {"bad key:eq:1"}, {"k:like:1"}, {"k:eq:"}, {"k:neq"}} {
		if _, err := parseSpanAttrs(bad); err == nil {
			t.Fatalf("%v: want an error", bad)
		}
	}
	many := make([]string, spanAttrMax+1)
	for i := range many {
		many[i] = "k:exists"
	}
	if _, err := parseSpanAttrs(many); err == nil {
		t.Fatal("more than the limit: want an error")
	}
}
