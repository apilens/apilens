//go:build integration

package api

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/platform/config"
)

// testQuotaSettings are the install side of the ingest quotas endpoints in
// these tests: a 6000 records a minute default, no bytes default.
var testQuotaSettings = IngestQuotaSettings{
	Defaults:            config.QuotaConfig{RecordsPerMinute: 6000},
	MinRecordsPerMinute: 1000,
	MinBytesPerDay:      1 << 20,
	Enforced:            true,
}

// A project admin sets the project's own ingest limits: the response and
// the audit trail show them, the edge's key cache picks them up at once
// through the Valkey invalidation, and going back to null restores the
// install default. Editors cannot change them; every project role reads them.
func TestIngestQuotas(t *testing.T) {
	f := setupPause(t)
	owner := f.user(t, "quota-owner@example.com")
	member := f.user(t, "quota-member@example.com")
	stranger := f.user(t, "quota-stranger@example.com")
	f.mustCreate(t, owner, "Acme", "acme")
	f.join(t, "acme", member, "member")
	f.mustCreateProject(t, owner, "acme", "Checkout", "checkout")
	key := f.mustCreateKey(t, owner, "checkout", "Install", "ingest")
	path := ProjectsPath + "/checkout/ingest-quotas"

	// Never set: the defaults apply; the key is now in the verifier cache.
	resp := f.api.Get(path, as(member))
	if resp.Code != http.StatusOK {
		t.Fatalf("get: %d %s", resp.Code, resp.Body)
	}
	got := decode[ProjectIngestQuotas](t, resp)
	if got.RecordsPerMinute != nil || got.BytesPerDay != nil || got.Effective != (IngestQuotaValues{RecordsPerMinute: 6000}) ||
		got.Defaults != (IngestQuotaValues{RecordsPerMinute: 6000}) || !got.Enforced {
		t.Fatalf("initial = %+v", got)
	}
	if !strings.Contains(resp.Body.String(), `"records_per_minute":null`) {
		t.Errorf("body = %s, want null own limits", resp.Body)
	}
	p, err := f.verifier.Verify(f.ctx, key.Key)
	if err != nil || p.QuotaRecordsPerMinute != nil || p.QuotaBytesPerDay != nil {
		t.Fatalf("principal before = %+v, %v", p, err)
	}

	body := map[string]any{"records_per_minute": 0, "bytes_per_day": 5 << 30}
	expectProblem(t, "member put", f.api.Put(path, as(member), body), http.StatusForbidden, "forbidden")
	expectProblem(t, "stranger get", f.api.Get(path, as(stranger)), http.StatusNotFound, "not_found")

	resp = f.api.Put(path, as(owner), body)
	if resp.Code != http.StatusOK {
		t.Fatalf("put: %d %s", resp.Code, resp.Body)
	}
	got = decode[ProjectIngestQuotas](t, resp)
	if got.RecordsPerMinute == nil || *got.RecordsPerMinute != 0 || got.BytesPerDay == nil || *got.BytesPerDay != 5<<30 ||
		got.Effective != (IngestQuotaValues{RecordsPerMinute: 0, BytesPerDay: 5 << 30}) {
		t.Fatalf("put = %+v", got)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE event = 'project.updated' AND changes::text LIKE '%quota_bytes_per_day%'`); n != 1 {
		t.Fatalf("project.updated events = %d, want 1", n)
	}
	// Saving the same limits changes nothing.
	f.api.Put(path, as(owner), body)
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE event = 'project.updated' AND changes::text LIKE '%quota_bytes_per_day%'`); n != 1 {
		t.Fatalf("project.updated events after a no-op = %d, want 1", n)
	}

	// The cached key carries the new limits well within the key cache TTL.
	deadline := time.Now().Add(5 * time.Second)
	for {
		p, err := f.verifier.Verify(f.ctx, key.Key)
		if err != nil {
			t.Fatal(err)
		}
		if p.QuotaRecordsPerMinute != nil && *p.QuotaRecordsPerMinute == 0 && p.QuotaBytesPerDay != nil && *p.QuotaBytesPerDay == 5<<30 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("principal still = %+v after the change", p)
		}
		time.Sleep(25 * time.Millisecond)
	}

	// Refusals: below one full batch, negative, out of range.
	for name, c := range map[string]struct {
		body   map[string]any
		detail string
	}{
		"records below a batch": {map[string]any{"records_per_minute": 10}, "records_per_minute: must be 0 (unlimited) or at least 1000"},
		"bytes below a batch":   {map[string]any{"bytes_per_day": 1024}, "bytes_per_day: must be 0 (unlimited) or at least 1048576"},
		"negative":              {map[string]any{"records_per_minute": -1}, ""},
		"records out of range":  {map[string]any{"records_per_minute": int64(1) << 32}, ""},
	} {
		resp := f.api.Put(path, as(owner), c.body)
		if resp.Code != http.StatusBadRequest && resp.Code != http.StatusUnprocessableEntity {
			t.Errorf("%s: %d %s, want 400 or 422", name, resp.Code, resp.Body)
		}
		if c.detail != "" && !strings.Contains(resp.Body.String(), c.detail) {
			t.Errorf("%s: body = %s, want detail %q", name, resp.Body, c.detail)
		}
	}

	// Null (or omitted) goes back to the install default.
	resp = f.api.Put(path, as(owner), map[string]any{"records_per_minute": nil})
	if resp.Code != http.StatusOK {
		t.Fatalf("reset: %d %s", resp.Code, resp.Body)
	}
	if got := decode[ProjectIngestQuotas](t, resp); got.RecordsPerMinute != nil || got.BytesPerDay != nil || got.Effective != (IngestQuotaValues{RecordsPerMinute: 6000}) {
		t.Fatalf("reset = %+v", got)
	}
	if n := f.count(t, `SELECT count(*) FROM projects WHERE slug = 'checkout' AND quota_records_per_minute IS NULL AND quota_bytes_per_day IS NULL`); n != 1 {
		t.Fatalf("columns not cleared")
	}
}
