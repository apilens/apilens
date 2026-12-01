package fields

import (
	"fmt"
	"slices"
	"strings"
	"testing"
)

func pairs(f Fields) []string { return f.Pairs }

func TestRequestShapes(t *testing.T) {
	for _, tc := range []struct {
		name               string
		rawPath, req, reqH string
		resp, respH        string
		want               []string
	}{
		{
			name:    "query string",
			rawPath: "/orders?page=2&sort=price&tag=a&tag=b",
			want:    []string{"query.page=2", "query.sort=price", "query.tag=a", "query.tag=b"},
		},
		{
			name: "nested JSON, arrays collapse to []",
			req:  `{"customer":{"id":42,"tier":"gold"},"items":[{"sku":"A1"},{"sku":"B2"},{"sku":"A1"}],"paid":true,"note":null}`,
			want: []string{"body.customer.id=42", "body.customer.tier=gold", "body.items[].sku=A1", "body.items[].sku=B2", "body.note=null", "body.paid=true"},
		},
		{
			name: "id-shaped keys become {id}",
			resp: `{"users":{"8812":{"name":"Ann"},"9f1c2b7e-1d2a-4c3b-9a8e-7f6d5c4b3a21":{"name":"Bo"}}}`,
			want: []string{"response.users.{id}.name=Ann", "response.users.{id}.name=Bo"},
		},
		{
			name: "top-level array",
			resp: `[{"id":1},{"id":2}]`,
			want: []string{"response[].id=1", "response[].id=2"},
		},
		{
			name: "GraphQL: operation name and variables",
			req:  `{"operationName":"GetOrder","query":"query GetOrder($id: ID!) { order(id: $id) { id } }","variables":{"id":"ord_9"}}`,
			want: []string{"body.operationName=GetOrder", "body.query=query GetOrder($id: ID!) { order(id: $id) { id } }", "body.variables.id=ord_9"},
		},
		{
			name: "JSON sent as a string is unwrapped",
			req:  `{"message":"{\"event\":\"paid\",\"amount\":12.5}"}`,
			want: []string{"body.message.amount=12.5", "body.message.event=paid"},
		},
		{
			name: "form body",
			req:  "email=a%40b.com&plan=pro",
			reqH: `{"content-type":"application/x-www-form-urlencoded"}`,
			want: []string{"body.email=a@b.com", "body.plan=pro"},
		},
		{
			name: "free text, XML and broken JSON add nothing",
			req:  "customer says the card was declined twice",
			resp: `<order><id>1</id></order>`,
			want: nil,
		},
		{
			name: "truncated JSON adds nothing",
			req:  `{"a":1,"b":`,
			want: nil,
		},
		{
			name: "keys with the filter's separators are made safe",
			req:  `{"a:b":1,"c=d":2,"e f":3}`,
			want: []string{"body.a_b=1", "body.c_d=2", "body.e_f=3"},
		},
		{
			name: "redacted values stay redacted",
			req:  `{"password":"[redacted]"}`,
			want: []string{"body.password=[redacted]"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := slices.Sorted(slices.Values(pairs(Request(tc.rawPath, tc.req, tc.reqH, tc.resp, tc.respH))))
			want := slices.Sorted(slices.Values(tc.want))
			if !slices.Equal(got, want) {
				t.Errorf("pairs = %q\nwant    %q", got, want)
			}
		})
	}
}

func TestNumbers(t *testing.T) {
	f := Request("/x?limit=50&q=abc", `{"total":99.5,"count":"3","name":"x"}`, "", "", "")
	got := map[string]float64{}
	for i, k := range f.NumberKeys {
		got[k] = f.NumberValues[i]
	}
	want := map[string]float64{"query.limit": 50, "body.total": 99.5, "body.count": 3}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("numbers = %v, want %v", got, want)
	}
	if len(f.Keys) != len(f.Values) {
		t.Fatalf("keys and values not aligned: %d, %d", len(f.Keys), len(f.Values))
	}
}

func TestLimits(t *testing.T) {
	var b strings.Builder
	b.WriteString("{")
	for i := range 500 {
		if i > 0 {
			b.WriteString(",")
		}
		fmt.Fprintf(&b, `"k%03d":%d`, i, i)
	}
	b.WriteString("}")
	f := Request("", b.String(), "", "", "")
	if len(f.Pairs) != MaxFields {
		t.Errorf("%d fields, want the cap %d", len(f.Pairs), MaxFields)
	}
	// Sorted keys: the same request always keeps the same fields.
	if f.Keys[0] != "body.k000" || f.Keys[MaxFields-1] != fmt.Sprintf("body.k%03d", MaxFields-1) {
		t.Errorf("kept %s … %s", f.Keys[0], f.Keys[MaxFields-1])
	}

	deep := strings.Repeat(`{"a":`, MaxDepth+5) + "1" + strings.Repeat("}", MaxDepth+5)
	if f := Request("", deep, "", "", ""); !f.Empty() {
		t.Errorf("a value past MaxDepth was kept: %q", f.Pairs)
	}
	long := `{"blob":"` + strings.Repeat("x", MaxValue+1) + `","ok":"y"}`
	if got := Request("", long, "", "", "").Pairs; !slices.Equal(got, []string{"body.ok=y"}) {
		t.Errorf("long value: %q", got)
	}
}
