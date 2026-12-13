package replaystore

import (
	"bytes"
	"context"
	"errors"
	"reflect"
	"sort"
	"testing"
	"time"

	"github.com/google/uuid"
)

var (
	projectA = uuid.MustParse("11111111-1111-4111-8111-111111111111")
	projectB = uuid.MustParse("22222222-2222-4222-8222-222222222222")
	session  = uuid.MustParse("33333333-3333-4333-8333-333333333333")
)

func TestSegmentKey(t *testing.T) {
	// 23:30 in New York on the 9th is the 10th in UTC: the key uses UTC.
	first := time.Date(2026, 12, 9, 23, 30, 0, 0, time.FixedZone("EST", -5*3600))
	got := SegmentKey(projectA, first, session, 7)
	want := "11111111-1111-4111-8111-111111111111/2026-12-10/33333333-3333-4333-8333-333333333333/000007.json.zst"
	if got != want {
		t.Fatalf("SegmentKey = %q, want %q", got, want)
	}
	if p := ProjectPrefix(projectA); got[:len(p)] != p {
		t.Errorf("key %q is not under the project prefix %q", got, p)
	}
	if p := DayPrefix(projectA, first); got[:len(p)] != p {
		t.Errorf("key %q is not under the day prefix %q", got, p)
	}
}

func TestMemoryRoundTrip(t *testing.T) {
	ctx := context.Background()
	m := NewMemory()
	events := []byte(`[{"type":4,"timestamp":1},{"type":2,"timestamp":2}]`)
	key := SegmentKey(projectA, time.Now(), session, 0)
	if _, err := m.Get(ctx, key); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Get before Put: err = %v, want ErrNotFound", err)
	}
	if err := m.Put(ctx, key, events); err != nil {
		t.Fatal(err)
	}
	got, err := m.Get(ctx, key)
	if err != nil || !bytes.Equal(got, events) {
		t.Fatalf("Get = %q, %v; want the events back", got, err)
	}
	// A segment sent again replaces itself.
	again := []byte(`[{"type":3,"timestamp":3}]`)
	if err := m.Put(ctx, key, again); err != nil {
		t.Fatal(err)
	}
	if got, _ := m.Get(ctx, key); !bytes.Equal(got, again) {
		t.Fatalf("Get after a second Put = %q, want %q", got, again)
	}
	if n := len(m.Keys()); n != 1 {
		t.Fatalf("%d objects after two Puts of one key, want 1", n)
	}
}

func TestInflateStopsAtTheLimit(t *testing.T) {
	// Zeros pack to almost nothing: the limit must hold on the way out.
	packed := compress(make([]byte, MaxPayloadBytes+1))
	if _, err := inflate(packed); err == nil {
		t.Fatal("inflate accepted a payload over MaxPayloadBytes")
	}
	if out, err := inflate(compress(make([]byte, MaxPayloadBytes))); err != nil || len(out) != MaxPayloadBytes {
		t.Fatalf("inflate at the limit: %d bytes, %v", len(out), err)
	}
	if _, err := inflate([]byte("not zstd")); err == nil {
		t.Fatal("inflate accepted bytes that are not zstd")
	}
}

func TestSweep(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	day := func(ago int) time.Time { return now.AddDate(0, 0, -ago) }
	m := NewMemory()
	put := func(project uuid.UUID, ago int, segment uint32) string {
		t.Helper()
		key := SegmentKey(project, day(ago), session, segment)
		if err := m.Put(ctx, key, []byte(`[]`)); err != nil {
			t.Fatal(err)
		}
		return key
	}
	// With 30 days of retention a segment's row lives until its first event
	// is 30 days old. A segment from the end of the day 31 days back is 30.5
	// days old at noon, so that day stays whole; the day before it goes.
	keep := []string{put(projectA, 0, 0), put(projectA, 30, 0), put(projectA, 31, 0), put(projectB, 5, 0)}
	put(projectA, 32, 0)
	put(projectA, 32, 1)
	put(projectB, 400, 0)
	// Not ours: neither a project id nor a day. Left alone.
	if err := m.Put(ctx, "README", []byte(`[]`)); err != nil {
		t.Fatal(err)
	}
	if err := m.Put(ctx, projectA.String()+"/notes/x", []byte(`[]`)); err != nil {
		t.Fatal(err)
	}
	keep = append(keep, "README", projectA.String()+"/notes/x")

	n, err := Sweep(ctx, m, 30, now)
	if err != nil || n != 3 {
		t.Fatalf("Sweep = %d, %v; want 3 deleted", n, err)
	}
	got := m.Keys()
	want := append([]string(nil), keep...)
	sort.Strings(want)
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("after Sweep:\n got %v\nwant %v", got, want)
	}
	// Running again finds nothing.
	if n, err := Sweep(ctx, m, 30, now); err != nil || n != 0 {
		t.Fatalf("second Sweep = %d, %v; want 0", n, err)
	}
}

func TestDeletePrefixIsOneProject(t *testing.T) {
	ctx := context.Background()
	m := NewMemory()
	for _, p := range []uuid.UUID{projectA, projectB} {
		for seg := range uint32(3) {
			if err := m.Put(ctx, SegmentKey(p, time.Now(), session, seg), []byte(`[]`)); err != nil {
				t.Fatal(err)
			}
		}
	}
	n, err := m.DeletePrefix(ctx, ProjectPrefix(projectA))
	if err != nil || n != 3 {
		t.Fatalf("DeletePrefix = %d, %v; want 3", n, err)
	}
	projects, _ := m.Children(ctx, "")
	if !reflect.DeepEqual(projects, []string{projectB.String()}) {
		t.Fatalf("projects left = %v, want only %s", projects, projectB)
	}
}
