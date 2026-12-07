package capture

import (
	"context"
	"errors"
	"math"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/store/db"
)

func intp(v int) *int { return &v }

func TestValidate(t *testing.T) {
	ok := []Policy{
		Default(),
		{SampleRate: 0},
		{Enabled: true, SampleRate: 0.1234, MaxPayloadBytes: intp(1)},
		{Enabled: true, SampleRate: 0.5, MaxPayloadBytes: intp(DefaultMaxPayloadBytesLimit)},
		{Enabled: true, SampleRate: 1, KeepSlowTraces: true, SlowTraceMs: intp(SlowTraceMinMs)},
		{Enabled: true, SampleRate: 1, SlowTraceMs: intp(SlowTraceMaxMs)},
	}
	for _, p := range ok {
		if err := p.Validate(DefaultMaxPayloadBytesLimit); err != nil {
			t.Errorf("Validate(%+v) = %v", p, err)
		}
	}
	// An operator may raise the ceiling: 4 MiB passes a 4 MiB limit.
	if err := (Policy{SampleRate: 1, MaxPayloadBytes: intp(4 << 20)}).Validate(4 << 20); err != nil {
		t.Errorf("Validate(4 MiB, limit 4 MiB) = %v", err)
	}
	bad := []struct {
		field string
		p     Policy
	}{
		{"sample_rate", Policy{SampleRate: -0.1}},
		{"sample_rate", Policy{SampleRate: 1.01}},
		{"sample_rate", Policy{SampleRate: math.NaN()}},
		{"sample_rate", Policy{SampleRate: 0.12345}},
		{"max_payload_bytes", Policy{SampleRate: 1, MaxPayloadBytes: intp(0)}},
		{"max_payload_bytes", Policy{SampleRate: 1, MaxPayloadBytes: intp(DefaultMaxPayloadBytesLimit + 1)}},
		{"slow_trace_ms", Policy{SampleRate: 1, KeepSlowTraces: true, SlowTraceMs: intp(0)}},
		{"slow_trace_ms", Policy{SampleRate: 1, KeepSlowTraces: true, SlowTraceMs: intp(SlowTraceMinMs - 1)}},
		{"slow_trace_ms", Policy{SampleRate: 1, KeepSlowTraces: true, SlowTraceMs: intp(SlowTraceMaxMs + 1)}},
		// The range holds with slow keeping off too: the value is stored.
		{"slow_trace_ms", Policy{SampleRate: 1, SlowTraceMs: intp(-1)}},
	}
	for _, c := range bad {
		err := c.p.Validate(DefaultMaxPayloadBytesLimit)
		var inv *InvalidError
		if !errors.As(err, &inv) || inv.Field != c.field || !errors.Is(err, ErrInvalid) {
			t.Errorf("Validate(%+v) = %v, want %s error", c.p, err, c.field)
		}
	}
}

type fakeStore struct {
	mu    sync.Mutex
	row   *db.GetCapturePolicyRow
	err   error
	calls int
}

func (s *fakeStore) GetCapturePolicy(context.Context, uuid.UUID) (db.GetCapturePolicyRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls++
	if s.err != nil {
		return db.GetCapturePolicyRow{}, s.err
	}
	if s.row == nil {
		return db.GetCapturePolicyRow{}, pgx.ErrNoRows
	}
	return *s.row, nil
}

func (s *fakeStore) set(row *db.GetCapturePolicyRow, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.row, s.err = row, err
}

// A saved policy is served on heartbeat within one cache TTL.
func TestResolverPolicyChangeWithinTTL(t *testing.T) {
	ctx := context.Background()
	app := uuid.New()
	store := &fakeStore{}
	now := time.Date(2026, 11, 5, 12, 0, 0, 0, time.UTC)
	r := NewResolver(store, time.Minute)
	r.now = func() time.Time { return now }

	get := func() Policy {
		t.Helper()
		p, err := r.Policy(ctx, app)
		if err != nil {
			t.Fatal(err)
		}
		return p
	}

	// No row: capture everything.
	if p := get(); p != Default() {
		t.Fatalf("row-less policy = %+v", p)
	}

	limit := int32(4096)
	store.set(&db.GetCapturePolicyRow{AppID: app, Enabled: true, SampleRate: 0.25, CaptureHeaders: true, MaxPayloadBytes: &limit}, nil)
	now = now.Add(time.Minute - time.Second)
	if p := get(); p != Default() {
		t.Fatal("policy served before the cache expired")
	}
	now = now.Add(time.Second)
	p := get()
	if !p.Enabled || p.SampleRate != 0.25 || !p.CaptureHeaders || p.CaptureRequestBody || p.CaptureResponseBody ||
		p.MaxPayloadBytes == nil || *p.MaxPayloadBytes != 4096 {
		t.Fatalf("policy after TTL = %+v", p)
	}
	if store.calls != 2 {
		t.Fatalf("store calls = %d, want 2", store.calls)
	}

	// A failed reload keeps the cached policy.
	store.set(nil, errors.New("db down"))
	now = now.Add(time.Minute)
	if got := get(); got.SampleRate != 0.25 {
		t.Fatalf("stale policy = %+v", got)
	}
}

func TestResolverErrorWithoutCache(t *testing.T) {
	store := &fakeStore{err: errors.New("db down")}
	if _, err := NewResolver(store, time.Minute).Policy(context.Background(), uuid.New()); err == nil {
		t.Fatal("want error with nothing cached")
	}
}

func TestResourcesPolicy(t *testing.T) {
	if d := Default().Resources; !d.Enabled || d.MinIntervalS != ResourcesMinIntervalS || d.Disabled != 0 {
		t.Fatalf("default resources = %+v", d)
	}
	set, bad := ParseCollectors([]string{"processes", "process.pss"})
	if bad != "" || !slices.Equal(set.Names(), []string{"process.pss", "processes"}) {
		t.Fatalf("parse = %v %q", set.Names(), bad)
	}
	if _, bad := ParseCollectors([]string{"cmdline"}); bad != "cmdline" {
		t.Fatalf("unknown collector accepted")
	}
	if (CollectorSet(0)).Names() == nil {
		t.Fatal("Names must never be nil (JSON [])")
	}
	for _, i := range []int{1, 14, 601} {
		p := Default()
		p.Resources.MinIntervalS = i
		var inv *InvalidError
		if err := p.Validate(DefaultMaxPayloadBytesLimit); !errors.As(err, &inv) || inv.Field != "resources.min_interval_s" {
			t.Errorf("interval %d: %v", i, err)
		}
	}
	// Stored rows are clamped and unknown collectors (a newer release) dropped.
	p := withResources(Default(), false, 5, []string{"runtime", "future.collector"})
	if p.Resources.Enabled || p.Resources.MinIntervalS != ResourcesMinIntervalS || !slices.Equal(p.Resources.Disabled.Names(), []string{"runtime"}) {
		t.Fatalf("withResources = %+v", p.Resources)
	}
}

func TestSlowTracePolicy(t *testing.T) {
	// An app with no stored row keeps slow traces at the SDK's own threshold.
	if d := Default(); !d.KeepSlowTraces || d.SlowTraceMs != nil {
		t.Fatalf("default slow traces = %v %v", d.KeepSlowTraces, d.SlowTraceMs)
	}
	if SlowTraceMinMs != 1000 || SlowTraceMaxMs != 600000 {
		t.Fatalf("bounds = %d..%d", SlowTraceMinMs, SlowTraceMaxMs)
	}
	p := withSlowTraces(Default(), true, nil)
	if !p.KeepSlowTraces || p.SlowTraceMs != nil {
		t.Fatalf("no stored threshold = %+v", p)
	}
	ms := int32(2500)
	p = withSlowTraces(Default(), false, &ms)
	if p.KeepSlowTraces || p.SlowTraceMs == nil || *p.SlowTraceMs != 2500 {
		t.Fatalf("stored = %+v", p)
	}
	// Audit changes record both, the threshold as null when unset.
	v := policyValues(Default())
	if v["keep_slow_traces"] != true || v["slow_trace_ms"] != nil {
		t.Fatalf("audit values = %v", v)
	}
	if v := policyValues(p); v["keep_slow_traces"] != false || v["slow_trace_ms"] != 2500 {
		t.Fatalf("audit values = %v", v)
	}

	// The resolver (the heartbeat's source) serves the stored row.
	app := uuid.New()
	store := &fakeStore{}
	store.set(&db.GetCapturePolicyRow{AppID: app, Enabled: true, SampleRate: 1, KeepSlowTraces: false, SlowTraceMs: &ms}, nil)
	got, err := NewResolver(store, time.Minute).Policy(context.Background(), app)
	if err != nil || got.KeepSlowTraces || got.SlowTraceMs == nil || *got.SlowTraceMs != 2500 {
		t.Fatalf("resolver = %+v, %v", got, err)
	}
}
