//go:build integration

package query_test

import (
	"net/http"
	"net/url"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/ingest/pipeline"
)

type logList struct {
	Logs []struct {
		ID             string            `json:"id"`
		Level          string            `json:"level"`
		SeverityNumber uint8             `json:"severity_number"`
		Message        string            `json:"message"`
		Template       string            `json:"message_template"`
		RequestSpanID  string            `json:"request_span_id"`
		Attributes     map[string]string `json:"attributes"`
	} `json:"logs"`
	NextCursor string `json:"next_cursor"`
}

func (l logList) messages() []string {
	out := []string{}
	for _, r := range l.Logs {
		out = append(out, r.Message)
	}
	return out
}

// seedLogs writes six logs to mine, a minute apart (newest first: m0..m5),
// and the same to theirs, which no read of mine may return.
func seedLogs(t *testing.T) (get func(key, path string, out any) int, readKey string, now time.Time) {
	get, readKey, _, now = seedLogsBoth(t)
	return get, readKey, now
}

// seedLogsBoth is seedLogs that also answers theirs' read key.
func seedLogsBoth(t *testing.T) (get func(key, path string, out any) int, readKey, theirsKey string, now time.Time) {
	ctx, conn, mine, theirs, get := endpointRequestsEnv(t)
	now = time.Now().UTC()
	at := func(i int) time.Time { return now.Add(-time.Duration(2+i) * time.Minute) }
	base := []pipeline.LogRow{
		{Level: "ERROR", SeverityNumber: 17, Message: "m0 charge declined for order 42", MessageTemplate: "charge declined for order {order_id}",
			LoggerName: "billing.charge", EndpointMethod: "POST", EndpointPath: "/orders/{id}/charge", StatusCode: 402,
			TraceID: "4bf92f3577b34da6a3ce929d0e0e4736", RequestSpanID: "a3ce929d0e0e4736",
			Attributes: map[string]string{"gateway": "stripe", "order_id": "42"}, AttrNumber: map[string]float64{"order_id": 42}},
		{Level: "WARNING", SeverityNumber: 13, Message: "m1 retrying", LoggerName: "billing.charge",
			Attributes: map[string]string{"gateway": "adyen", "attempt": "2"}, AttrNumber: map[string]float64{"attempt": 2}},
		{Level: "INFO", SeverityNumber: 9, Message: "m2 order created", LoggerName: "orders", EndpointMethod: "POST", EndpointPath: "/orders",
			StatusCode: 201, RequestSpanID: "b3ce929d0e0e4736"},
		{Level: "DEBUG", SeverityNumber: 5, Message: "m3 cache miss", LoggerName: "cache"},
		{Level: "TRACE", SeverityNumber: 1, Message: "m4 enter handler", LoggerName: "orders"},
		// An old row: no id, no severity number.
		{Level: "CRITICAL", Message: "m5 worker died", LoggerName: "worker"},
	}
	var rows []pipeline.LogRow
	for i, r := range base {
		r.ProjectID, r.AppID, r.Environment, r.Timestamp = mine.ProjectID, mine.AppID, "production", at(i)
		if i < 5 {
			r.LogID = uuid.Must(uuid.NewV7())
		}
		rows = append(rows, r)
		r.ProjectID, r.AppID, r.LogID = theirs.ProjectID, theirs.AppID, uuid.Must(uuid.NewV7())
		rows = append(rows, r)
	}
	ins := pipeline.ClickHouseInserters(conn)
	if err := ins.Logs(ctx, rows); err != nil {
		t.Fatal(err)
	}
	// The request m0 was written in, with its bodies; m2's request is not stored.
	if err := ins.Requests(ctx, []pipeline.RequestRow{{
		ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at(0).Add(-80 * time.Millisecond),
		Method: "POST", Path: "/orders/{id}/charge", RawPath: "/orders/42/charge", StatusCode: 402, ResponseTimeMs: 184.456,
		ConsumerID: "acme", ConsumerName: "Acme", Sampled: true, TraceID: "4bf92f3577b34da6a3ce929d0e0e4736", SpanID: "a3ce929d0e0e4736",
		RequestPayload: `{"amount":1200}`, ResponsePayload: `{"error":"card_declined"}`,
	}}); err != nil {
		t.Fatal(err)
	}
	return get, mine.ReadKey, theirs.ReadKey, now
}

func TestLogList(t *testing.T) {
	get, key, _ := seedLogs(t)
	list := func(query string) logList {
		t.Helper()
		var l logList
		if code := get(key, "/api/v1/logs?range=1h&"+query, &l); code != http.StatusOK {
			t.Fatalf("%s: status %d", query, code)
		}
		return l
	}
	all := list("")
	if got := all.messages(); len(got) != 6 || got[0] != "m0 charge declined for order 42" || got[5] != "m5 worker died" {
		t.Fatalf("all = %q", got)
	}
	if all.Logs[5].SeverityNumber != 21 {
		t.Errorf("old row severity = %d, want 21 from its level", all.Logs[5].SeverityNumber)
	}

	cases := map[string][]string{
		"filter=level:gte:warning":                     {"m0 charge declined for order 42", "m1 retrying", "m5 worker died"},
		"filter=level:eq:warn":                         {"m1 retrying"},
		"filter=level:neq:info&filter=level:neq:debug": {"m0 charge declined for order 42", "m1 retrying", "m4 enter handler", "m5 worker died"},
		"q=CHARGE":                {"m0 charge declined for order 42"},
		"q=adyen":                 {"m1 retrying"},
		"filter=logger:eq:orders": {"m2 order created", "m4 enter handler"},
		"filter=" + url.QueryEscape("endpoint:eq:POST /orders"): {"m2 order created"},
		"filter=status:eq:4xx":   {"m0 charge declined for order 42"},
		"filter=request:eq:true": {"m0 charge declined for order 42", "m2 order created"},
		"filter=attr.gateway:eq:stripe&filter=attr.gateway:eq:adyen":                    {"m0 charge declined for order 42", "m1 retrying"},
		"filter=attr.order_id:gt:40":                                                    {"m0 charge declined for order 42"},
		"filter=attr.attempt:between:1-3":                                               {"m1 retrying"},
		"filter=attr.gateway:exists:false&filter=level:gte:error":                       {"m5 worker died"},
		"filter=message:contains:ORDER":                                                 {"m0 charge declined for order 42", "m2 order created"},
		"filter=" + url.QueryEscape("template:eq:charge declined for order {order_id}"): {"m0 charge declined for order 42"},
	}
	for q, want := range cases {
		if got := list(q).messages(); !slices.Equal(got, want) {
			t.Errorf("%s = %q, want %q", q, got, want)
		}
	}

	if l := list("attr=gateway&filter=attr.gateway:exists:true"); l.Logs[0].Attributes["gateway"] != "stripe" || len(l.Logs[0].Attributes) != 1 {
		t.Errorf("attr column = %v", l.Logs[0].Attributes)
	}

	// Two pages of 4 then 2, no row twice.
	first := list("limit=4")
	second := list("limit=4&cursor=" + first.NextCursor)
	if first.NextCursor == "" || second.NextCursor != "" || !slices.Equal(append(first.messages(), second.messages()...), all.messages()) {
		t.Errorf("pages = %q + %q (cursor %q)", first.messages(), second.messages(), second.NextCursor)
	}

	for _, bad := range []string{"filter=level:gte:loud", "filter=nope:eq:x", "filter=attr.x:gt:big", "cursor=zz", "app=nope"} {
		if code := get(key, "/api/v1/logs?range=1h&"+bad, nil); code != http.StatusUnprocessableEntity {
			t.Errorf("%s: status %d, want 422", bad, code)
		}
	}
}

func TestLogTimeline(t *testing.T) {
	get, key, _ := seedLogs(t)
	var tl struct {
		BucketSeconds int `json:"bucket_seconds"`
		Buckets       []struct {
			Total, Trace, Debug, Info, Warning, Error, Critical uint64
		} `json:"buckets"`
	}
	if code := get(key, "/api/v1/logs/timeline?range=1h", &tl); code != http.StatusOK {
		t.Fatalf("status %d", code)
	}
	var sum [7]uint64
	for _, b := range tl.Buckets {
		for i, v := range []uint64{b.Total, b.Trace, b.Debug, b.Info, b.Warning, b.Error, b.Critical} {
			sum[i] += v
		}
	}
	if tl.BucketSeconds != 60 || sum != [7]uint64{6, 1, 1, 1, 1, 1, 1} {
		t.Errorf("bucket %d, sums %v", tl.BucketSeconds, sum)
	}
	if code := get(key, "/api/v1/logs/timeline?range=1h&filter=level:gte:error", &tl); code != http.StatusOK {
		t.Fatalf("status %d", code)
	}
	var n uint64
	for _, b := range tl.Buckets {
		n += b.Total
	}
	if n != 2 {
		t.Errorf("error timeline total = %d", n)
	}
}

func TestLogFacetsAndFields(t *testing.T) {
	get, key, _ := seedLogs(t)
	type facets struct {
		Values []struct {
			Value string `json:"value"`
			Count uint64 `json:"count"`
		} `json:"values"`
		HasMore bool `json:"has_more"`
	}
	values := func(query string) map[string]uint64 {
		t.Helper()
		var f facets
		if code := get(key, "/api/v1/logs/facets?range=1h&"+query, &f); code != http.StatusOK {
			t.Fatalf("%s: status %d", query, code)
		}
		out := map[string]uint64{}
		for _, v := range f.Values {
			out[v.Value] = v.Count
		}
		return out
	}
	// A facet ignores its own conditions and keeps the others.
	if got := values("field=level&filter=level:eq:error&filter=logger:eq:orders"); len(got) != 2 || got["INFO"] != 1 || got["TRACE"] != 1 {
		t.Errorf("level facet = %v", got)
	}
	if got := values("field=logger"); got["billing.charge"] != 2 || got["orders"] != 2 || len(got) != 4 {
		t.Errorf("logger facet = %v", got)
	}
	if got := values("field=" + url.QueryEscape("attr.gateway")); got["stripe"] != 1 || got["adyen"] != 1 || len(got) != 2 {
		t.Errorf("attr facet = %v", got)
	}
	if got := values("field=endpoint"); got["POST /orders/{id}/charge"] != 1 || got["POST /orders"] != 1 || len(got) != 2 {
		t.Errorf("endpoint facet = %v", got)
	}

	var fields struct {
		Fields []struct {
			Field string `json:"field"`
			Type  string `json:"type"`
			Seen  uint64 `json:"seen"`
		} `json:"fields"`
	}
	if code := get(key, "/api/v1/logs/fields", &fields); code != http.StatusOK {
		t.Fatalf("fields status %d", code)
	}
	got := map[string]string{}
	for _, f := range fields.Fields {
		got[f.Field] = f.Type
	}
	if got["attr.gateway"] != "string" || got["attr.order_id"] != "number" || got["attr.attempt"] != "number" || len(got) != 3 {
		t.Errorf("fields = %v", got)
	}
}

func TestLogDetail(t *testing.T) {
	get, key, _ := seedLogs(t)
	var l logList
	if code := get(key, "/api/v1/logs?range=1h", &l); code != http.StatusOK {
		t.Fatalf("status %d", code)
	}
	type detail struct {
		Log struct {
			Message string `json:"message"`
		} `json:"log"`
		Attributes map[string]string  `json:"attributes"`
		Numbers    map[string]float64 `json:"numbers"`
		Request    *struct {
			ID         string  `json:"id"`
			Path       string  `json:"path"`
			StatusCode uint16  `json:"status_code"`
			Ms         float64 `json:"response_time_ms"`
			Consumer   string  `json:"consumer_name"`
			Link       string  `json:"link"`
			Capture    string  `json:"capture"`
		} `json:"request"`
	}
	var d detail
	if code := get(key, "/api/v1/logs/"+l.Logs[0].ID, &d); code != http.StatusOK {
		t.Fatalf("detail status %d", code)
	}
	if d.Log.Message != "m0 charge declined for order 42" || d.Attributes["gateway"] != "stripe" || d.Numbers["order_id"] != 42 {
		t.Errorf("detail = %+v", d)
	}
	if d.Request == nil || d.Request.Path != "/orders/{id}/charge" || d.Request.StatusCode != 402 || d.Request.Ms != 184.46 ||
		d.Request.Consumer != "Acme" || d.Request.Link != "span" || d.Request.Capture != "captured" {
		t.Fatalf("request = %+v", d.Request)
	}
	// The request id opens the request detail, with the bodies.
	var req struct {
		Request struct {
			ResponseBody string `json:"response_body"`
		} `json:"request"`
	}
	if code := get(key, "/api/v1/requests/"+d.Request.ID, &req); code != http.StatusOK || req.Request.ResponseBody != `{"error":"card_declined"}` {
		t.Errorf("request detail: %d %+v", code, req)
	}

	// m2 names a request that is not stored; m5 is an old row with no id and no request.
	for _, i := range []int{2, 5} {
		var d detail
		if code := get(key, "/api/v1/logs/"+l.Logs[i].ID, &d); code != http.StatusOK || d.Request != nil || d.Log.Message != l.Logs[i].Message {
			t.Errorf("log %d: %d %+v", i, code, d)
		}
	}
	for _, bad := range []string{"nope", "MTIzOjAwMDAwMDAwLTAwMDAtMDAwMC0wMDAwLTAwMDAwMDAwMDAwMDox"} {
		if code := get(key, "/api/v1/logs/"+bad, nil); code != http.StatusNotFound {
			t.Errorf("%s: status %d, want 404", bad, code)
		}
	}
}

func TestLogPatterns(t *testing.T) {
	get, key, _ := seedLogs(t)
	var out struct {
		Patterns []struct {
			Pattern   string `json:"pattern"`
			Templated bool   `json:"templated"`
			Count     uint64 `json:"count"`
			Errors    uint64 `json:"errors"`
			Warnings  uint64 `json:"warnings"`
			SampleID  string `json:"sample_id"`
		} `json:"patterns"`
		Total uint64 `json:"total"`
	}
	if code := get(key, "/api/v1/logs/patterns?range=1h", &out); code != http.StatusOK {
		t.Fatalf("status %d", code)
	}
	got := map[string][3]uint64{}
	for _, p := range out.Patterns {
		got[p.Pattern] = [3]uint64{p.Count, p.Warnings, p.Errors}
	}
	// m0 has a template; the others are their message with numbers replaced.
	if out.Total != 6 || len(out.Patterns) != 6 || got["charge declined for order {order_id}"] != [3]uint64{1, 0, 1} ||
		got["m<n> retrying"] != [3]uint64{1, 1, 0} || got["m<n> worker died"] != [3]uint64{1, 0, 1} {
		t.Errorf("total %d, patterns %v", out.Total, got)
	}
	// pattern:eq lists a pattern's logs, and the sample opens.
	var l logList
	if code := get(key, "/api/v1/logs?range=1h&filter="+url.QueryEscape("pattern:eq:m<n> retrying"), &l); code != http.StatusOK || len(l.Logs) != 1 || l.Logs[0].Message != "m1 retrying" {
		t.Errorf("pattern filter: %d %v", code, l.messages())
	}
	for _, p := range out.Patterns {
		if code := get(key, "/api/v1/logs/"+p.SampleID, nil); code != http.StatusOK {
			t.Errorf("sample of %q: status %d", p.Pattern, code)
		}
	}
}

// TestLogDetailOtherProject: a log id of theirs, read with mine's key, is
// not found, though theirs' key opens it.
func TestLogDetailOtherProject(t *testing.T) {
	get, key, theirsKey, _ := seedLogsBoth(t)
	var l logList
	if code := get(theirsKey, "/api/v1/logs?range=1h", &l); code != http.StatusOK || len(l.Logs) != 6 {
		t.Fatalf("theirs' list: status %d, %d logs", code, len(l.Logs))
	}
	for _, r := range l.Logs {
		if code := get(theirsKey, "/api/v1/logs/"+r.ID, nil); code != http.StatusOK {
			t.Errorf("%q with theirs' key: status %d, want 200", r.Message, code)
		}
		if code := get(key, "/api/v1/logs/"+r.ID, nil); code != http.StatusNotFound {
			t.Errorf("%q of theirs with mine's key: status %d, want 404", r.Message, code)
		}
	}
}

// TestLogDetailRequestByTrace: a log with a trace id and no request span id
// is linked to the newest request of its trace and app that started at most
// requestLookahead after it, and capture says what that request holds.
func TestLogDetailRequestByTrace(t *testing.T) {
	ctx, conn, mine, theirs, get := endpointRequestsEnv(t)
	logAt := time.Now().UTC().Add(-20 * time.Minute).Truncate(time.Millisecond)
	const sampledOutTrace, notStoredTrace = "5bf92f3577b34da6a3ce929d0e0e4736", "6bf92f3577b34da6a3ce929d0e0e4736"
	ins := pipeline.ClickHouseInserters(conn)
	if err := ins.Logs(ctx, []pipeline.LogRow{
		{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: logAt, LogID: uuid.Must(uuid.NewV7()),
			Level: "ERROR", SeverityNumber: 17, Message: "t0 sampled out", TraceID: sampledOutTrace},
		{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: logAt.Add(-time.Second), LogID: uuid.Must(uuid.NewV7()),
			Level: "ERROR", SeverityNumber: 17, Message: "t1 not stored", TraceID: notStoredTrace},
	}); err != nil {
		t.Fatal(err)
	}
	req := func(project, app uuid.UUID, trace, span, path string, at time.Time, sampled bool, body string) pipeline.RequestRow {
		return pipeline.RequestRow{ProjectID: project, AppID: app, Environment: "production", Timestamp: at,
			Method: "GET", Path: path, RawPath: path, StatusCode: 500, ResponseTimeMs: 12, Sampled: sampled,
			TraceID: trace, SpanID: span, ResponsePayload: body}
	}
	if err := ins.Requests(ctx, []pipeline.RequestRow{
		// Two requests of the log's trace and app: the newer, within the
		// lookahead and sampled out, is the one.
		req(mine.ProjectID, mine.AppID, sampledOutTrace, "1000000000000001", "/older", logAt.Add(-2*time.Second), true, `{"x":1}`),
		req(mine.ProjectID, mine.AppID, sampledOutTrace, "1000000000000002", "/newer", logAt.Add(time.Minute), false, ""),
		// Past the lookahead.
		req(mine.ProjectID, mine.AppID, sampledOutTrace, "1000000000000003", "/too-late", logAt.Add(10*time.Minute), true, `{"x":3}`),
		// Theirs, with the same trace id, newest of all inside the window.
		req(theirs.ProjectID, theirs.AppID, sampledOutTrace, "1000000000000004", "/theirs", logAt.Add(2*time.Minute), true, `{"x":4}`),
		// Sampled, but no headers or bodies stored.
		req(mine.ProjectID, mine.AppID, notStoredTrace, "2000000000000001", "/plain", logAt.Add(-2*time.Second), true, ""),
	}); err != nil {
		t.Fatal(err)
	}

	var l logList
	if code := get(mine.ReadKey, "/api/v1/logs?range=1h", &l); code != http.StatusOK || len(l.Logs) != 2 {
		t.Fatalf("list: status %d, %v", code, l.messages())
	}
	type detail struct {
		Request *struct {
			ID      string `json:"id"`
			Path    string `json:"path"`
			Link    string `json:"link"`
			Capture string `json:"capture"`
		} `json:"request"`
	}
	want := map[string][2]string{"t0 sampled out": {"/newer", "sampled_out"}, "t1 not stored": {"/plain", "not_stored"}}
	for _, r := range l.Logs {
		var d detail
		if code := get(mine.ReadKey, "/api/v1/logs/"+r.ID, &d); code != http.StatusOK {
			t.Fatalf("%q: status %d", r.Message, code)
		}
		w := want[r.Message]
		if d.Request == nil || d.Request.Path != w[0] || d.Request.Link != "trace" || d.Request.Capture != w[1] {
			t.Errorf("%q: request = %+v, want path %s, link trace, capture %s", r.Message, d.Request, w[0], w[1])
			continue
		}
		var rd struct {
			Request struct {
				Path string `json:"path"`
			} `json:"request"`
		}
		if code := get(mine.ReadKey, "/api/v1/requests/"+d.Request.ID, &rd); code != http.StatusOK || rd.Request.Path != w[0] {
			t.Errorf("%q: request detail %d %+v", r.Message, code, rd)
		}
	}
}
