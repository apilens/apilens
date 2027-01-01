package schema_test

import (
	"strings"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/analytics/query/datasets/requests"
	"github.com/apilens/apilens/internal/analytics/query/schema"
	apiquery "github.com/apilens/apilens/pkg/apilens/query"
)

func TestRequestsDatasetRegisters(t *testing.T) {
	reg := schema.NewRegistry()
	if err := reg.Register(requests.Dataset(nil, nil)); err != nil {
		t.Fatal(err)
	}
	if err := reg.Register(requests.Dataset(nil, nil)); err == nil {
		t.Fatal("a second registration of the same name must fail")
	}
}

func TestRegisterRefusesUnsafeDatasets(t *testing.T) {
	raw := schema.Source{Table: "t", Time: "ts"}
	cases := map[string]schema.Dataset{
		"no tenant":     {Name: "x", Sources: []schema.Source{raw}},
		"no raw source": {Name: "x", Tenant: "project_id"},
		"upper name":    {Name: "X", Tenant: "project_id", Sources: []schema.Source{raw}},
		"field no ops":  {Name: "x", Tenant: "project_id", Sources: []schema.Source{raw}, Fields: []schema.Field{{Key: "a"}}},
		"dup key": {Name: "x", Tenant: "project_id", Sources: []schema.Source{raw}, Fields: []schema.Field{
			{Key: "a", Ops: []schema.Op{schema.OpEq}, Columns: []string{"a"}}, {Key: "a", Ops: []schema.Op{schema.OpEq}, Columns: []string{"a"}},
		}},
		"measure no raw": {Name: "x", Tenant: "project_id", Sources: []schema.Source{raw}, Measures: []schema.Measure{{Key: "m"}}},
	}
	for name, d := range cases {
		if err := schema.NewRegistry().Register(d); err == nil {
			t.Errorf("%s: want an error", name)
		}
	}
}

func TestSuggestFindsSynonyms(t *testing.T) {
	d := requests.Dataset(nil, nil)
	for in, want := range map[string]string{"endpont": "path", "status_cod": "status", "duration": "latency", "p95": "p95_latency_ms", "envirnment": "env"} {
		if got := d.Suggest(in); got != want {
			t.Errorf("Suggest(%q) = %q, want %q", in, got, want)
		}
	}
}

// A module registers its dataset through the public facade, and taking it
// away leaves the core requests dataset untouched: the layout plan's rule
// that removing a module never breaks request filtering.
func TestModuleDatasetRegistersThroughTheFacade(t *testing.T) {
	logs := apiquery.Dataset{
		Name: "fake_logs", Tenant: "project_id",
		Sources:  []apiquery.Source{{Table: "api_logs", Time: "timestamp", Retention: 30 * 24 * time.Hour, MaxSpan: 7 * 24 * time.Hour}},
		Fields:   []apiquery.Field{{Key: "level", Type: apiquery.TypeString, Ops: []apiquery.Op{apiquery.OpEq}, Match: apiquery.MatchText, Columns: []string{"level"}}},
		Measures: []apiquery.Measure{{Key: "records", Raw: "count()"}},
	}
	if err := apiquery.Register(logs); err != nil {
		t.Fatal(err)
	}
	if _, ok := apiquery.Default().Get("fake_logs"); !ok {
		t.Fatal("the module dataset is not listed")
	}
	apiquery.Unregister("fake_logs")
	if _, ok := apiquery.Default().Get("fake_logs"); ok {
		t.Fatal("the module dataset is still listed")
	}
	core := requests.Dataset(nil, nil)
	if f, ok := core.Field("level"); !ok || !strings.Contains(f.Description, "5xx") {
		t.Fatal("the core requests dataset lost its own level field")
	}
}
