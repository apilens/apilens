package ingest

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/privacy"
)

// The ADR 0025 fields of a /v1/logs record reach the row: id, severity,
// template, origin, request link, code location and typed attributes.
func TestSDKLogsApplicationFields(t *testing.T) {
	sink := &fakeSink{}
	h := newEdge(t, fakeVerifier{}, sink)
	id := "0193a6f2-6c1e-7c3a-9f1e-2b7d4c5a8e10"
	body := `{"logs":[{"app_id":"storefront","timestamp":"2026-10-22T11:00:00Z","level":"warn",
		"message":"Charge declined for order 42","message_template":"Charge declined for order {order_id}",
		"log_id":"` + id + `","severity_number":14,"origin":"auto.log.stdlib",
		"trace_id":"4bf92f3577b34da6a3ce929d0e0e4736","span_id":"00f067aa0ba902b7","request_span_id":"A3CE929D0E0E4736",
		"code":{"file":"billing/charge.py","line":88,"function":"charge"},
		"attributes":{"message.parameter.order_id":42,"retryable":false,"decline":{"code":"insufficient_funds","amount":12.5},"tags":["a","b"]}}]}`
	rec := post(t, h, "/v1/logs", body, nil)
	if rec.Code != http.StatusOK || len(sink.logs) != 1 {
		t.Fatalf("code %d %s, logs %d", rec.Code, rec.Body, len(sink.logs))
	}
	l := sink.logs[0]
	if l.LogID.String() != id || l.Level != "WARNING" || l.SeverityNumber != 14 || l.Origin != "auto.log.stdlib" ||
		l.MessageTemplate != "Charge declined for order {order_id}" || l.RequestSpanID != "a3ce929d0e0e4736" ||
		l.CodeFile != "billing/charge.py" || l.CodeLine != 88 || l.CodeFunction != "charge" {
		t.Errorf("row = %+v", l)
	}
	wantText := map[string]string{
		"message.parameter.order_id": "42", "retryable": "false",
		"decline.code": "insufficient_funds", "decline.amount": "12.5", "tags": `["a","b"]`,
	}
	for k, v := range wantText {
		if l.Attributes[k] != v {
			t.Errorf("attributes[%q] = %q, want %q (all %v)", k, l.Attributes[k], v, l.Attributes)
		}
	}
	if len(l.AttrNumber) != 2 || l.AttrNumber["message.parameter.order_id"] != 42 || l.AttrNumber["decline.amount"] != 12.5 {
		t.Errorf("numbers = %v", l.AttrNumber)
	}
}

// A record with only the v1 fields gets an id from its own time and the
// severity of its level; trace is a level of its own.
func TestSDKLogsDefaults(t *testing.T) {
	sink := &fakeSink{}
	h := newEdge(t, fakeVerifier{}, sink)
	rec := post(t, h, "/v1/logs", `{"logs":[
		{"app_id":"storefront","timestamp":"2026-10-22T11:00:00Z","level":"trace","message":"a"},
		{"app_id":"storefront","timestamp":"2026-10-22T11:00:00Z","level":"error","message":"b","severity_number":99}]}`, nil)
	if rec.Code != http.StatusOK || len(sink.logs) != 2 {
		t.Fatalf("code %d %s, logs %d", rec.Code, rec.Body, len(sink.logs))
	}
	a, b := sink.logs[0], sink.logs[1]
	if a.Level != "TRACE" || a.SeverityNumber != 1 || b.SeverityNumber != 17 {
		t.Errorf("levels = %s/%d %s/%d", a.Level, a.SeverityNumber, b.Level, b.SeverityNumber)
	}
	if a.LogID == uuid.Nil || a.LogID == b.LogID || a.LogID.Version() != 7 {
		t.Errorf("ids = %v %v", a.LogID, b.LogID)
	}
	sec, nsec := a.LogID.Time().UnixTime()
	if got := time.Unix(sec, nsec).UTC(); !got.Equal(time.Date(2026, 10, 22, 11, 0, 0, 0, time.UTC)) {
		t.Errorf("id time = %v", got)
	}
}

// Attributes are masked like bodies: a matching key loses its value and its
// number, a token in a value is masked as free text, and so is the template.
func TestSDKLogsRedactAttributes(t *testing.T) {
	sink := &fakeSink{}
	h := newEdge(t, fakeVerifier{}, sink)
	rec := post(t, h, "/v1/logs", `{"logs":[{"app_id":"storefront","timestamp":"2026-10-22T11:00:00Z","level":"info",
		"message":"login","message_template":"login with token=abc123",
		"attributes":{"user":{"password":"hunter2","id":7},"card_number":4111111111111111,"note":"retry token=abc123"}}]}`, nil)
	if rec.Code != http.StatusOK || len(sink.logs) != 1 {
		t.Fatalf("code %d %s, logs %d", rec.Code, rec.Body, len(sink.logs))
	}
	l := sink.logs[0]
	if l.Attributes["user.password"] != privacy.Redacted || l.Attributes["card_number"] != privacy.Redacted {
		t.Errorf("attributes = %v", l.Attributes)
	}
	if _, ok := l.AttrNumber["card_number"]; ok || l.AttrNumber["user.id"] != 7 {
		t.Errorf("numbers = %v", l.AttrNumber)
	}
	for _, s := range []string{l.Attributes["note"], l.MessageTemplate} {
		if strings.Contains(s, "abc123") {
			t.Errorf("not masked: %q", s)
		}
	}
}

func TestLogAttributesLimits(t *testing.T) {
	deep := json.RawMessage(`{"a":{"b":{"c":{"d":{"e":1}}}}}`)
	text, nums := logAttributes(map[string]json.RawMessage{"x": deep, "n": json.RawMessage(`null`), "big": json.RawMessage(`1e999`)})
	if text["x.a.b.c"] != `{"d":{"e":1}}` {
		t.Errorf("depth: %v", text)
	}
	if text["n"] != "" || len(nums) != 0 {
		t.Errorf("null/inf: %v %v", text, nums)
	}
	many := map[string]json.RawMessage{}
	for i := range 100 {
		many[strings.Repeat("k", 1+i%3)+string(rune('a'+i%26))+string(rune('a'+i/26))] = json.RawMessage(`1`)
	}
	if text, _ := logAttributes(many); len(text) != maxAttributes {
		t.Errorf("cap: %d", len(text))
	}
}
