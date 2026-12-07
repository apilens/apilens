//go:build integration

package query_test

import (
	"net/http"
	"net/url"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/pipeline"
)

// TestDependencyStatusCodes drives GET /api/v1/dependencies/status-codes: the
// stored outbound HTTP calls split by status class, the scope and dependency
// filters, and that another project's spans are never counted.
func TestDependencyStatusCodes(t *testing.T) {
	ctx, conn, mine, theirs, get := endpointRequestsEnv(t)
	at := time.Now().UTC().Add(-20 * time.Minute).Truncate(time.Millisecond)
	n := 0
	call := func(target, op string, code uint16, status string) pipeline.SpanRow {
		n++
		return pipeline.SpanRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at,
			TraceID: "dddddddddddddddddddddddddddddddd", SpanID: "s" + string(rune('a'+n)), ParentSpanID: "root", Name: op + " " + target, Kind: "http",
			ServiceName: "storefront", DurationMs: 10, Status: status, StatusCode: code, RootMethod: "GET", RootPath: "/orders/{id}",
			Attribution: "request", DepKind: "http", DepSystem: "http", DepTarget: target, DepOperation: op}
	}
	checkout := call("api.stripe.com", "POST", 200, "ok")
	checkout.RootMethod, checkout.RootPath = "POST", "/checkout"
	// A database span and the request's own span carry no outbound status.
	db := call("shop", "SELECT", 0, "ok")
	db.Kind, db.DepKind, db.DepSystem = "db", "db", "postgresql"
	root := call("", "", 503, "error")
	root.Kind, root.DepKind, root.DepSystem, root.DepOperation, root.ParentSpanID = "server", "", "", "", ""
	var theirSpans []pipeline.SpanRow
	for range 50 {
		s := call("api.stripe.com", "POST", 500, "error")
		s.ProjectID, s.AppID = theirs.ProjectID, theirs.AppID
		theirSpans = append(theirSpans, s)
	}
	if err := pipeline.ClickHouseInserters(conn).Spans(ctx, append(theirSpans,
		call("api.stripe.com", "POST", 200, "ok"),
		call("api.stripe.com", "POST", 201, "ok"),
		call("api.stripe.com", "POST", 200, "ok"),
		call("api.stripe.com", "POST", 302, "ok"),
		call("api.stripe.com", "POST", 429, "ok"),
		call("api.stripe.com", "POST", 404, "error"),
		call("api.stripe.com", "POST", 503, "error"),
		call("api.stripe.com", "POST", 0, "error"), // no response arrived
		call("api.stripe.com", "GET", 200, "ok"),
		call("hooks.example.com", "POST", 500, "error"),
		checkout, db, root,
	)); err != nil {
		t.Fatal(err)
	}

	type code struct {
		StatusCode uint16 `json:"status_code"`
		Calls      uint64 `json:"calls"`
	}
	type answer struct {
		StoredCalls  uint64 `json:"stored_calls"`
		Success      uint64 `json:"success"`
		Redirects    uint64 `json:"redirects"`
		ClientErrors uint64 `json:"client_errors"`
		ServerErrors uint64 `json:"server_errors"`
		NoStatus     uint64 `json:"no_status"`
		Failed       uint64 `json:"failed"`
		Codes        []code `json:"codes"`
	}
	read := func(key, query string) answer {
		t.Helper()
		var out answer
		if code := get(key, "/api/v1/dependencies/status-codes?range=1h"+query, &out); code != http.StatusOK {
			t.Fatalf("status-codes%s = %d", query, code)
		}
		if out.Codes == nil {
			t.Fatalf("status-codes%s: codes is null", query)
		}
		return out
	}
	counts := func(a answer) [7]uint64 {
		return [7]uint64{a.StoredCalls, a.Success, a.Redirects, a.ClientErrors, a.ServerErrors, a.NoStatus, a.Failed}
	}

	// Every outbound HTTP call of the project: 11 stored, never the database
	// span, the request's own span or the other project's 50.
	all := read(mine.ReadKey, "")
	if got := counts(all); got != [7]uint64{11, 5, 1, 2, 2, 1, 4} {
		t.Fatalf("all = %v", got)
	}
	if len(all.Codes) != 7 || all.Codes[0] != (code{200, 4}) {
		t.Fatalf("all codes = %+v", all.Codes)
	}
	// One dependency: POST api.stripe.com.
	stripe := read(mine.ReadKey, "&system=http&target=api.stripe.com&has_target=true&operation=post")
	if got := counts(stripe); got != [7]uint64{9, 4, 1, 2, 1, 1, 3} {
		t.Fatalf("stripe = %v", got)
	}
	if got := counts(read(mine.ReadKey, "&target=hooks.example.com")); got != [7]uint64{1, 0, 0, 0, 1, 0, 1} {
		t.Fatalf("hooks = %v", got)
	}
	// The endpoint scope is that of the request that made the call.
	if got := counts(read(mine.ReadKey, "&method=post&path="+url.QueryEscape("/checkout"))); got != [7]uint64{1, 1, 0, 0, 0, 0, 0} {
		t.Fatalf("checkout = %v", got)
	}
	// Nothing stored answers zeros and an empty list.
	if none := read(mine.ReadKey, "&target=nowhere.example.com"); counts(none) != [7]uint64{} || len(none.Codes) != 0 {
		t.Fatalf("none = %+v", none)
	}
	if none := read(mine.ReadKey, "&env=staging"); none.StoredCalls != 0 {
		t.Fatalf("staging = %+v", none)
	}
	// The other project reads only its own 50.
	their := read(theirs.ReadKey, "")
	if got := counts(their); got != [7]uint64{50, 0, 0, 0, 50, 0, 50} || len(their.Codes) != 1 || their.Codes[0] != (code{500, 50}) {
		t.Fatalf("theirs = %v %+v", got, their.Codes)
	}
	// Its app in my project's read matches nothing.
	if got := read(mine.ReadKey, "&app="+theirs.AppID.String()); got.StoredCalls != 0 {
		t.Fatalf("their app with my key = %+v", got)
	}
	if code := get(mine.ReadKey, "/api/v1/dependencies/status-codes?range=nope", nil); code != http.StatusUnprocessableEntity {
		t.Fatalf("bad range = %d", code)
	}
	if code := get("", "/api/v1/dependencies/status-codes?range=1h", nil); code != http.StatusUnauthorized {
		t.Fatalf("no key = %d", code)
	}
}
