//go:build integration

package query_test

import (
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/ingest/pipeline"
)

type requestFacets struct {
	Field   string `json:"field"`
	HasMore bool   `json:"has_more"`
	Values  []struct {
		Value string `json:"value"`
		Label string `json:"label"`
		Count uint64 `json:"count"`
	} `json:"values"`
}

// pairs is "value=count" per facet value, in order.
func (f requestFacets) pairs() []string {
	out := []string{}
	for _, v := range f.Values {
		out = append(out, v.Value+"="+strconv.FormatUint(v.Count, 10))
	}
	return out
}

// TestRequestFacets checks GET /api/v1/requests/facets (#1052): counts per
// value under the other filters, the field's own conditions left out,
// search, and no rows of another project.
func TestRequestFacets(t *testing.T) {
	ctx, conn, mine, theirs, get := endpointRequestsEnv(t)
	now := time.Now().UTC()
	type fx struct {
		env, method, path string
		code              uint16
		consumer, name    string
		group             string
	}
	fixture := []fx{
		{"production", "GET", "/orders/{id}", 200, "c1", "Alice", "pro"},
		{"production", "GET", "/orders/{id}", 200, "c1", "Alice", "pro"},
		{"production", "GET", "/orders/{id}", 404, "c2", "Bob", ""},
		{"production", "POST", "/orders", 500, "c2", "Bob", ""},
		{"staging", "POST", "/orders", 201, "", "", ""},
		{"staging", "PUT", "/payments/{id}", 503, "c3", "Carol", "free"},
	}
	var rows []pipeline.RequestRow
	for i, f := range fixture {
		rows = append(rows, pipeline.RequestRow{
			ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: f.env, Timestamp: now.Add(-time.Duration(i+1) * time.Minute),
			Method: f.method, Path: f.path, RawPath: f.path, StatusCode: f.code, ResponseTimeMs: 10,
			ConsumerID: f.consumer, ConsumerName: f.name, ConsumerGroup: f.group, Sampled: true,
		})
	}
	for _, r := range slices.Clone(rows) {
		r.ProjectID, r.AppID = theirs.ProjectID, theirs.AppID
		rows = append(rows, r)
	}
	if err := pipeline.ClickHouseInserters(conn).Requests(ctx, rows); err != nil {
		t.Fatal(err)
	}

	f := func(c string) string { return "&filter=" + url.QueryEscape(c) }
	for _, c := range []struct {
		name, query string
		want        []string
	}{
		{"status", "field=status", []string{"200=2", "201=1", "404=1", "500=1", "503=1"}},
		{"method", "field=method", []string{"GET=3", "POST=2", "PUT=1"}},
		{"env", "field=env", []string{"production=4", "staging=2"}},
		{"app", "field=app", []string{mine.AppID.String() + "=6"}},
		{"path", "field=path", []string{"/orders/{id}=3", "/orders=2", "/payments/{id}=1"}},
		{"path search", "field=path&search=PAY", []string{"/payments/{id}=1"}},
		{"consumer leaves out none", "field=consumer", []string{"c1=2", "c2=2", "c3=1"}},
		{"consumer search by name", "field=consumer&search=car", []string{"c3=1"}},
		{"consumer_group", "field=consumer_group", []string{"pro=2", "free=1"}},
		// The field's own conditions are left out; the others apply.
		{"own field left out", "field=method" + f("method:eq:GET") + f("env:eq:production"), []string{"GET=3", "POST=1"}},
		{"other filter applies", "field=status" + f("method:neq:GET"), []string{"201=1", "500=1", "503=1"}},
		{"env param ignored for env", "field=env&env=staging", []string{"production=4", "staging=2"}},
		{"env param narrows others", "field=method&env=staging", []string{"POST=1", "PUT=1"}},
		{"limit", "field=status&limit=2", []string{"200=2", "201=1"}},
		{"offset pages", "field=status&limit=2&offset=2", []string{"404=1", "500=1"}},
		{"last page", "field=status&limit=2&offset=4", []string{"503=1"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			var out requestFacets
			if code := get(mine.ReadKey, "/api/v1/requests/facets?range=1h&"+c.query, &out); code != http.StatusOK {
				t.Fatalf("status %d", code)
			}
			if got := out.pairs(); !slices.Equal(got, c.want) {
				t.Fatalf("got %q, want %q", got, c.want)
			}
		})
	}

	// has_more says whether a page has values after it.
	for q, want := range map[string]bool{"limit=2": true, "limit=2&offset=2": true, "limit=2&offset=3": false, "limit=50": false} {
		var out requestFacets
		if code := get(mine.ReadKey, "/api/v1/requests/facets?range=1h&field=status&"+q, &out); code != http.StatusOK || out.HasMore != want {
			t.Errorf("%s: status %d, has_more %v, want %v", q, code, out.HasMore, want)
		}
	}

	// A consumer's name comes with its id.
	var consumers requestFacets
	if code := get(mine.ReadKey, "/api/v1/requests/facets?range=1h&field=consumer&search=c1", &consumers); code != http.StatusOK || len(consumers.Values) != 1 || consumers.Values[0].Label != "Alice" {
		t.Fatalf("consumer label: %d %+v", code, consumers)
	}

	// Client IPs are a facet (searched as typed, limited like every facet).
	var ips requestFacets
	if code := get(mine.ReadKey, "/api/v1/requests/facets?range=1h&field=ip", &ips); code != http.StatusOK {
		t.Fatalf("ip facet: status %d", code)
	}

	for _, bad := range []string{"", "field=user_agent", "field=status&limit=51", "field=status&offset=-1", "field=status&offset=1001", "field=status" + f("bogus")} {
		if code := get(mine.ReadKey, "/api/v1/requests/facets?range=1h&"+bad, nil); code != http.StatusUnprocessableEntity {
			t.Errorf("%q: status %d, want 422", bad, code)
		}
	}
}

// TestRequestFacetsRelease checks the Release facet (Explore's "No release"
// row): its values leave out the requests without one, empty=true counts
// those as empty_count, and release:eq: (an empty value) lists them.
func TestRequestFacetsRelease(t *testing.T) {
	ctx, conn, mine, _, get := endpointRequestsEnv(t)
	now := time.Now().UTC()
	var rows []pipeline.RequestRow
	for i, rel := range []string{"v2.3.1", "v2.3.1", "4bf92f3", "", ""} {
		rows = append(rows, pipeline.RequestRow{
			ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: now.Add(-time.Duration(i+1) * time.Minute),
			Method: "GET", Path: "/r" + strconv.Itoa(i), RawPath: "/r" + strconv.Itoa(i), StatusCode: 200, ResponseTimeMs: 10, Sampled: true,
			Release: rel, Commit: rel,
		})
	}
	if err := pipeline.ClickHouseInserters(conn).Requests(ctx, rows); err != nil {
		t.Fatal(err)
	}

	type withEmpty struct {
		requestFacets
		EmptyCount *uint64 `json:"empty_count"`
	}
	for _, field := range []string{"release", "commit"} {
		var out withEmpty
		if code := get(mine.ReadKey, "/api/v1/requests/facets?range=1h&empty=true&field="+field, &out); code != http.StatusOK {
			t.Fatalf("%s: status %d", field, code)
		}
		if got, want := out.pairs(), []string{"v2.3.1=2", "4bf92f3=1"}; !slices.Equal(got, want) {
			t.Fatalf("%s: got %q, want %q", field, got, want)
		}
		if out.EmptyCount == nil || *out.EmptyCount != 2 {
			t.Fatalf("%s: empty_count %v, want 2", field, out.EmptyCount)
		}
	}

	// Without empty, and for a field without an empty value, there is no empty_count.
	for _, q := range []string{"field=release", "field=method&empty=true"} {
		var out withEmpty
		if code := get(mine.ReadKey, "/api/v1/requests/facets?range=1h&"+q, &out); code != http.StatusOK || out.EmptyCount != nil {
			t.Fatalf("%s: status %d, empty_count %v", q, code, out.EmptyCount)
		}
	}

	// The empty value filters: eq lists the requests without a release, neq those with one.
	for cond, want := range map[string]int{"release:eq:": 2, "release:neq:": 3, "commit:eq:": 2, "release:eq:v2.3.1": 2} {
		var log requestLog
		if code := get(mine.ReadKey, "/api/v1/requests?range=1h&filter="+url.QueryEscape(cond), &log); code != http.StatusOK || len(log.Requests) != want {
			t.Errorf("%s: status %d, %d rows, want %d", cond, code, len(log.Requests), want)
		}
	}
	// The log's rows carry the release and commit (left out when empty).
	var tagged struct {
		Requests []struct {
			Release string `json:"release"`
			Commit  string `json:"commit"`
		} `json:"requests"`
	}
	if code := get(mine.ReadKey, "/api/v1/requests?range=1h", &tagged); code != http.StatusOK || len(tagged.Requests) != 5 {
		t.Fatalf("requests: status %d, %d rows", code, len(tagged.Requests))
	}
	for i, want := range []string{"v2.3.1", "v2.3.1", "4bf92f3", "", ""} {
		if r := tagged.Requests[i]; r.Release != want || r.Commit != want {
			t.Errorf("row %d: release %q commit %q, want %q", i, r.Release, r.Commit, want)
		}
	}

	// Other fields still refuse an empty value.
	if code := get(mine.ReadKey, "/api/v1/requests?range=1h&filter="+url.QueryEscape("path:eq:"), nil); code != http.StatusUnprocessableEntity {
		t.Errorf("path:eq: status %d, want 422", code)
	}
}
