package schema_test

import (
	"strings"
	"testing"

	"github.com/apilens/apilens/internal/analytics/query/datasets/logs"
	"github.com/apilens/apilens/internal/analytics/query/datasets/requests"
	"github.com/apilens/apilens/internal/analytics/query/datasets/rum"
	"github.com/apilens/apilens/internal/analytics/query/datasets/spans"
	"github.com/apilens/apilens/internal/analytics/query/schema"
)

func TestSignalDatasetsRegister(t *testing.T) {
	reg := schema.NewRegistry()
	for _, d := range []schema.Dataset{requests.Dataset(nil, nil), logs.Dataset(nil), spans.Dataset(nil), rum.Dataset(nil)} {
		if err := reg.Register(d); err != nil {
			t.Fatal(err)
		}
		if len(d.Patterns) == 0 || d.Patterns[len(d.Patterns)-1].Match != schema.MatchAttribute {
			t.Errorf("%s has no attr.<key> pattern", d.Name)
		}
		if d.Measures[0].Raw == "" || d.Implicit == "" || len(d.Cursor) != 2 {
			t.Errorf("%s: first measure %q, implicit %q, cursor %v", d.Name, d.Measures[0].Key, d.Implicit, d.Cursor)
		}
	}
	// Sampled datasets count weights, with the trace pages' estimators.
	for _, d := range []schema.Dataset{spans.Dataset(nil), rum.Dataset(nil)} {
		if d.Count != "sum(sampling_weight)" || d.Measures[0].Raw != "sum(sampling_weight)" {
			t.Errorf("%s counts %q, first measure %q", d.Name, d.Count, d.Measures[0].Raw)
		}
	}
	if logs.Dataset(nil).Count != "" {
		t.Error("logs are not sampled: a facet counts rows")
	}
}

func TestAttributeKeys(t *testing.T) {
	for key, want := range map[string]string{
		"attr.tenant": "tenant", "attr.http.route": "http.route", "attr.k8s-pod_name": "k8s-pod_name", " attr.a ": "a",
		"attr.": "", "tenant": "", "attr.a b": "", "attr.a'b": "", `attr.a\b`: "", "attr.ünï": "", "attr." + strings.Repeat("k", 65): "",
	} {
		got, ok := schema.AttrKey(key)
		if got != want || ok != (want != "") {
			t.Errorf("AttrKey(%q) = %q, %v; want %q", key, got, ok, want)
		}
	}
	d := logs.Dataset(nil)
	f, ok := d.Field("attr.Tenant.ID")
	if !ok || f.Key != "attr.Tenant.ID" || f.Select != "attributes['Tenant.ID']" || f.Group != f.Select || f.Facet == nil ||
		f.Facet.NonEmpty != "mapContains(attributes, 'Tenant.ID')" || f.Columns[1] != "attr_number" || !f.Allows(schema.OpBetween) {
		t.Fatalf("attr field = %+v", f)
	}
	if _, ok := d.Field("attr.bad key"); ok {
		t.Fatal("a key with a space is not an attribute")
	}
}
