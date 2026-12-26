package ingest

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/apilens/apilens/internal/ingest/fingerprint"
)

func responseRecord(status int, body string) string {
	return fmt.Sprintf(`{"app_id":"storefront","timestamp":"2026-10-22T11:59:00Z","method":"GET","path":"/users/1","status_code":%d,"response_payload":%s}`,
		status, jsonString(body))
}

func TestErrorResponsesAreFingerprintedAtIngest(t *testing.T) {
	sink := &fakeSink{}
	h := newEdge(t, fakeVerifier{}, sink)
	body := `{"requests":[` + responseRecord(404, `{"message":"User 123 not found"}`) + "," +
		responseRecord(404, `{"message":"User 456 not found"}`) + "," +
		responseRecord(500, "") + "," +
		responseRecord(200, `{"message":"ok"}`) + "," +
		responseRecord(399, `{"message":"redirect"}`) + `]}`
	if rec := post(t, h, "/v1/requests", body, nil); rec.Code != http.StatusOK || len(sink.requests) != 5 {
		t.Fatalf("code %d %s, rows %d", rec.Code, rec.Body, len(sink.requests))
	}
	rows := sink.requests
	if rows[0].Fingerprint == "" || rows[0].Fingerprint != rows[1].Fingerprint || rows[0].FingerprintVersion != fingerprint.Version {
		t.Errorf("User 123 / User 456 fingerprints = %q, %q v%d", rows[0].Fingerprint, rows[1].Fingerprint, rows[0].FingerprintVersion)
	}
	if want := fingerprint.Response(500, ""); rows[2].Fingerprint != want {
		t.Errorf("no body: fingerprint = %q, want the status alone %q", rows[2].Fingerprint, want)
	}
	for _, r := range rows[3:] {
		if r.Fingerprint != "" || r.FingerprintVersion != 0 {
			t.Errorf("status %d got fingerprint %q: only error responses are fingerprinted", r.StatusCode, r.Fingerprint)
		}
	}
}
