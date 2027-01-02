//go:build integration

package ingest

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	promtest "github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/apilens/apilens/internal/platform/cache"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/testutil"
)

// TestQuotaLowLimitsInValkey runs the edge against a real Valkey with tiny
// limits: batches are admitted until the bucket is empty, then refused with
// 429 and a Retry-After matching the refill rate, and every replica shares
// the bucket.
func TestQuotaLowLimitsInValkey(t *testing.T) {
	ctx := context.Background()
	client, err := cache.Connect(ctx, testutil.Valkey(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(client.Close)

	t.Run("records per minute over HTTP, shared by replicas", func(t *testing.T) {
		quota := NewValkeyQuota(client, config.QuotaConfig{RecordsPerMinute: 3})
		newReplica := func() (*Edge, http.Handler) {
			cfg := config.IngestConfig{MaxBodyBytes: 1 << 20, MaxRecordsPerRequest: 1000}
			e := New(fakeVerifier{}, fakeApps{}, &fakeSink{}, cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil).WithQuota(quota)
			e.now = func() time.Time { return fixedNow }
			mux := http.NewServeMux()
			e.Register(mux)
			return e, mux
		}
		// fakeVerifier always answers testProject; start from a clean bucket.
		if err := client.Do(ctx, client.B().Del().Key(quotaKeyPrefix+ReasonRecordsPerMinute+":"+testProject.String()).Build()).Error(); err != nil {
			t.Fatal(err)
		}
		_, a := newReplica()
		eb, b := newReplica()
		for i, h := range []http.Handler{a, b, a} {
			if rec := post(t, h, "/v1/requests", validRequest, nil); rec.Code != http.StatusOK {
				t.Fatalf("batch %d: got %d %s", i+1, rec.Code, rec.Body)
			}
		}
		rec := post(t, b, "/v1/requests", validRequest, nil)
		if rec.Code != http.StatusTooManyRequests {
			t.Fatalf("4th batch: got %d %s, want 429", rec.Code, rec.Body)
		}
		// One record refills every 20s (3/min).
		secs, err := strconv.Atoi(rec.Header().Get("Retry-After"))
		if err != nil || secs < 1 || secs > 20 {
			t.Fatalf("Retry-After = %q, want 1..20 seconds", rec.Header().Get("Retry-After"))
		}
		if got := promtest.ToFloat64(eb.rejected.WithLabelValues(ReasonRecordsPerMinute)); got != 1 {
			t.Fatalf("apilens_ingest_rejected_total{reason=records_per_minute} = %v, want 1", got)
		}
	})

	t.Run("bytes per day", func(t *testing.T) {
		q := NewValkeyQuota(client, config.QuotaConfig{BytesPerDay: 1000})
		project := uuid.New()
		if d, err := q.Admit(ctx, Charge{ProjectID: project, Records: 1, Bytes: 600}); err != nil || !d.Allowed {
			t.Fatalf("first = %+v, %v", d, err)
		}
		d, err := q.Admit(ctx, Charge{ProjectID: project, Records: 1, Bytes: 600})
		if err != nil || d.Allowed || d.Reason != ReasonBytesPerDay {
			t.Fatalf("second = %+v, %v, want refused by bytes_per_day", d, err)
		}
		// 200 missing bytes at 1000/day take about 4.8h to refill.
		if d.RetryAfter < 4*time.Hour || d.RetryAfter > 5*time.Hour {
			t.Fatalf("RetryAfter = %v, want ~4.8h", d.RetryAfter)
		}
		if d, err := q.Admit(ctx, Charge{ProjectID: project, Records: 1, Bytes: 400}); err != nil || !d.Allowed {
			t.Fatalf("a batch that fits = %+v, %v", d, err)
		}
	})

	t.Run("all or nothing across limits; projects are separate", func(t *testing.T) {
		q := NewValkeyQuota(client, config.QuotaConfig{RecordsPerMinute: 10, BytesPerDay: 1000})
		project := uuid.New()
		if d, err := q.Admit(ctx, Charge{ProjectID: project, Records: 1, Bytes: 900}); err != nil || !d.Allowed {
			t.Fatalf("first = %+v, %v", d, err)
		}
		// Refused by bytes: the 5 records must not be charged.
		if d, err := q.Admit(ctx, Charge{ProjectID: project, Records: 5, Bytes: 200}); err != nil || d.Allowed || d.Reason != ReasonBytesPerDay {
			t.Fatalf("over bytes = %+v, %v", d, err)
		}
		if d, err := q.Admit(ctx, Charge{ProjectID: project, Records: 9, Bytes: 10}); err != nil || !d.Allowed {
			t.Fatalf("full record budget after a refused batch = %+v, %v", d, err)
		}
		d, err := q.Admit(ctx, Charge{ProjectID: project, Records: 1, Bytes: 1})
		if err != nil || d.Allowed || d.Reason != ReasonRecordsPerMinute {
			t.Fatalf("over records = %+v, %v", d, err)
		}
		if d, err := q.Admit(ctx, Charge{ProjectID: uuid.New(), Records: 10, Bytes: 10}); err != nil || !d.Allowed {
			t.Fatalf("another project = %+v, %v", d, err)
		}
	})

	t.Run("a project's own limits replace the defaults", func(t *testing.T) {
		q := NewValkeyQuota(client, config.QuotaConfig{RecordsPerMinute: 2})
		project := uuid.New()
		own := Charge{ProjectID: project, ProjectRecordsPerMinute: ptr64(5), Records: 1, Bytes: 1}
		for i := range 5 {
			if d, err := q.Admit(ctx, own); err != nil || !d.Allowed {
				t.Fatalf("batch %d under the project's limit = %+v, %v", i+1, d, err)
			}
		}
		if d, err := q.Admit(ctx, own); err != nil || d.Allowed || d.Reason != ReasonRecordsPerMinute {
			t.Fatalf("over the project's limit = %+v, %v", d, err)
		}
		// 0: unlimited for this project, whatever the default.
		free := Charge{ProjectID: uuid.New(), ProjectRecordsPerMinute: ptr64(0), Records: 1000, Bytes: 1}
		for i := range 3 {
			if d, err := q.Admit(ctx, free); err != nil || !d.Allowed {
				t.Fatalf("unlimited project, batch %d = %+v, %v", i+1, d, err)
			}
		}
	})

	t.Run("a batch larger than the budget waits for a full refill", func(t *testing.T) {
		q := NewValkeyQuota(client, config.QuotaConfig{RecordsPerMinute: 10})
		project := uuid.New()
		if d, err := q.Admit(ctx, Charge{ProjectID: project, Records: 1, Bytes: 1}); err != nil || !d.Allowed {
			t.Fatalf("first = %+v, %v", d, err)
		}
		d, err := q.Admit(ctx, Charge{ProjectID: project, Records: 50, Bytes: 1})
		if err != nil || d.Allowed || d.RetryAfter <= 0 || d.RetryAfter > 6*time.Second+time.Millisecond {
			t.Fatalf("oversized = %+v, %v, want refused with a finite wait", d, err)
		}
	})

	t.Run("per-key rate limit over HTTP, shared by replicas, separate per key", func(t *testing.T) {
		// No project quota: the key's own limit (2 records a minute) applies.
		quota := NewValkeyQuota(client, config.QuotaConfig{})
		if err := client.Do(ctx, client.B().Del().Key(quotaKeyPrefix+ReasonKeyRecordsPerMinute+":"+testKeyID.String()).Build()).Error(); err != nil {
			t.Fatal(err)
		}
		cfg := config.IngestConfig{MaxBodyBytes: 1 << 20, MaxRecordsPerRequest: 1000}
		newReplica := func() (*Edge, http.Handler) {
			e := New(limitedVerifier{perMinute: 2}, fakeApps{}, &fakeSink{}, cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil).WithQuota(quota)
			e.now = func() time.Time { return fixedNow }
			mux := http.NewServeMux()
			e.Register(mux)
			return e, mux
		}
		_, a := newReplica()
		eb, b := newReplica()
		for i, h := range []http.Handler{a, b} {
			if rec := post(t, h, "/v1/requests", validRequest, nil); rec.Code != http.StatusOK {
				t.Fatalf("batch %d: got %d %s", i+1, rec.Code, rec.Body)
			}
		}
		rec := post(t, b, "/v1/requests", validRequest, nil)
		if rec.Code != http.StatusTooManyRequests || !strings.Contains(rec.Body.String(), `"quota_exceeded"`) {
			t.Fatalf("3rd batch: got %d %s, want 429 quota_exceeded", rec.Code, rec.Body)
		}
		// One record refills every 30s (2/min).
		secs, err := strconv.Atoi(rec.Header().Get("Retry-After"))
		if err != nil || secs < 1 || secs > 30 {
			t.Fatalf("Retry-After = %q, want 1..30 seconds", rec.Header().Get("Retry-After"))
		}
		if got := promtest.ToFloat64(eb.rejected.WithLabelValues(ReasonKeyRecordsPerMinute)); got != 1 {
			t.Fatalf("apilens_ingest_rejected_total{reason=key_records_per_minute} = %v, want 1", got)
		}

		// Another key of the same project has its own bucket, and a key
		// without a limit is not charged to one.
		other := Charge{ProjectID: testProject, KeyID: uuid.New(), KeyRecordsPerMinute: 2, Records: 2, Bytes: 1}
		if d, err := quota.Admit(ctx, other); err != nil || !d.Allowed {
			t.Fatalf("another key = %+v, %v", d, err)
		}
		if d, err := quota.Admit(ctx, Charge{ProjectID: testProject, KeyID: testKeyID, Records: 100, Bytes: 1}); err != nil || !d.Allowed {
			t.Fatalf("key without a limit = %+v, %v", d, err)
		}
	})

	t.Run("key limit and project quota are all or nothing", func(t *testing.T) {
		q := NewValkeyQuota(client, config.QuotaConfig{RecordsPerMinute: 10})
		project, key := uuid.New(), uuid.New()
		c := Charge{ProjectID: project, KeyID: key, KeyRecordsPerMinute: 3, Records: 3, Bytes: 1}
		if d, err := q.Admit(ctx, c); err != nil || !d.Allowed {
			t.Fatalf("first = %+v, %v", d, err)
		}
		// Refused by the key: the project must not be charged.
		if d, err := q.Admit(ctx, c); err != nil || d.Allowed || d.Reason != ReasonKeyRecordsPerMinute {
			t.Fatalf("over the key limit = %+v, %v", d, err)
		}
		if d, err := q.Admit(ctx, Charge{ProjectID: project, KeyID: uuid.New(), Records: 7, Bytes: 1}); err != nil || !d.Allowed {
			t.Fatalf("rest of the project budget = %+v, %v", d, err)
		}
	})

	t.Run("client IP limit of browser data, separate per IP, stored hashed", func(t *testing.T) {
		q := NewValkeyQuota(client, config.QuotaConfig{})
		ip, other := "198.51.100.77", "198.51.100.78"
		c := Charge{ProjectID: uuid.New(), KeyID: uuid.New(), IP: ip, IPRecordsPerMinute: 3, Records: 3, Bytes: 1}
		if d, err := q.Admit(ctx, c); err != nil || !d.Allowed {
			t.Fatalf("first = %+v, %v", d, err)
		}
		// Another project, same client: the IP's bucket is shared.
		d, err := q.Admit(ctx, Charge{ProjectID: uuid.New(), IP: ip, IPRecordsPerMinute: 3, Records: 1, Bytes: 1})
		if err != nil || d.Allowed || d.Reason != ReasonIPRecordsPerMinute || d.RetryAfter <= 0 || d.RetryAfter > 20*time.Second+time.Millisecond {
			t.Fatalf("over the client limit = %+v, %v", d, err)
		}
		if d, err := q.Admit(ctx, Charge{ProjectID: uuid.New(), IP: other, IPRecordsPerMinute: 3, Records: 3, Bytes: 1}); err != nil || !d.Allowed {
			t.Fatalf("another IP = %+v, %v", d, err)
		}
		keys, err := client.Do(ctx, client.B().Keys().Pattern(quotaKeyPrefix+ReasonIPRecordsPerMinute+":*").Build()).AsStrSlice()
		if err != nil || len(keys) < 2 {
			t.Fatalf("ip buckets = %v, %v", keys, err)
		}
		for _, k := range keys {
			if strings.Contains(k, ip) || strings.Contains(k, other) {
				t.Fatalf("bucket key %q holds the IP in clear", k)
			}
		}
	})
}
