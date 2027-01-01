package pipeline

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	promtest "github.com/prometheus/client_golang/prometheus/testutil"
)

// flakyInserter fails while down is set and records the token of every
// attempt.
type flakyInserter struct {
	down   atomic.Bool
	mu     sync.Mutex
	rows   []int
	tokens []string
}

func (f *flakyInserter) insert(ctx context.Context, rows []int) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.tokens = append(f.tokens, DedupToken(ctx))
	if f.down.Load() {
		return errors.New("clickhouse unavailable")
	}
	f.rows = append(f.rows, rows...)
	return nil
}

func (f *flakyInserter) stored() []int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]int(nil), f.rows...)
}

func spooled(t *testing.T, ins *flakyInserter, spool *Spool) *Batcher[int] {
	t.Helper()
	o := opts()
	o.RetryWindow = 50 * time.Millisecond
	b, err := NewBatcher("t", ins.insert, o, discard, NewMetrics(nil)).WithSpool(spool)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestSpoolKeepsBatchesWhileClickHouseIsDown(t *testing.T) {
	spool, err := OpenSpool(t.TempDir(), 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	ins := &flakyInserter{}
	ins.down.Store(true)
	b := spooled(t, ins, spool)
	stop := start(t, b)
	defer stop()

	// Answered as stored although ClickHouse refused it: the batch is on disk.
	if err := b.Submit(context.Background(), []int{1, 2, 3}); err != nil {
		t.Fatalf("Submit = %v, want nil (spooled)", err)
	}
	if b.spool.Pending() != 1 || spool.Bytes() == 0 {
		t.Fatalf("pending = %d, bytes = %d; want one spooled batch", b.spool.Pending(), spool.Bytes())
	}
	if got := promtest.ToFloat64(b.metrics.spooled.WithLabelValues("t")); got != 3 {
		t.Fatalf("spooled rows = %v, want 3", got)
	}

	ins.down.Store(false)
	waitFor(t, "the replay", func() bool { return len(ins.stored()) == 3 })
	waitFor(t, "the spool to empty", func() bool { return b.spool.Pending() == 0 && spool.Bytes() == 0 })

	// Every attempt, the replay included, carried the batch's one token.
	ins.mu.Lock()
	defer ins.mu.Unlock()
	if len(ins.tokens) < 2 || ins.tokens[0] == "" {
		t.Fatalf("tokens = %v, want the failed attempt and the replay", ins.tokens)
	}
	for _, tok := range ins.tokens {
		if tok != ins.tokens[0] {
			t.Fatalf("tokens = %v, want one token across attempts", ins.tokens)
		}
	}
}

func TestSpoolSurvivesARestart(t *testing.T) {
	dir := t.TempDir()
	spool, err := OpenSpool(dir, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	down := &flakyInserter{}
	down.down.Store(true)
	b := spooled(t, down, spool)
	stop := start(t, b)
	if err := b.Submit(context.Background(), []int{7, 8}); err != nil {
		t.Fatal(err)
	}
	stop()

	reopened, err := OpenSpool(dir, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	if reopened.Bytes() == 0 {
		t.Fatal("reopened spool counts no bytes")
	}
	up := &flakyInserter{}
	b2 := spooled(t, up, reopened)
	if b2.spool.Pending() != 1 {
		t.Fatalf("pending after restart = %d, want 1", b2.spool.Pending())
	}
	stop2 := start(t, b2)
	defer stop2()
	waitFor(t, "the replay after restart", func() bool { return len(up.stored()) == 2 })
}

func TestSpoolFullFailsTheBatch(t *testing.T) {
	spool, err := OpenSpool(t.TempDir(), 1) // no room for any batch
	if err != nil {
		t.Fatal(err)
	}
	ins := &flakyInserter{}
	ins.down.Store(true)
	b := spooled(t, ins, spool)
	stop := start(t, b)
	defer stop()
	if err := b.Submit(context.Background(), []int{1}); err == nil {
		t.Fatal("Submit = nil, want the insert error when the spool is full")
	}
	if got := promtest.ToFloat64(b.metrics.failed.WithLabelValues("t")); got != 1 {
		t.Fatalf("failed rows = %v, want 1", got)
	}
}

func TestSpoolQuarantinesAnUnreadableFile(t *testing.T) {
	dir := t.TempDir()
	spool, err := OpenSpool(dir, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	ts, err := spool.table("t")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "t", "00000000000000000001-0000000001-bad"+spoolExt), []byte("not zstd"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := writeSpool(ts, "good", []int{5}); err != nil {
		t.Fatal(err)
	}
	ts.pending.Store(2)

	if _, _, ok, err := oldestSpool[int](ts); ok || err == nil {
		t.Fatalf("oldestSpool on a bad file = ok %v, err %v; want an error", ok, err)
	}
	name, batch, ok, err := oldestSpool[int](ts)
	if err != nil || !ok || batch.Token != "good" || len(batch.Rows) != 1 {
		t.Fatalf("oldestSpool after quarantine = %q %+v %v %v", name, batch, ok, err)
	}
	if _, err := os.Stat(filepath.Join(dir, "t", spoolCorrupt)); err != nil {
		t.Fatalf("no quarantine directory: %v", err)
	}
}

func TestOpenSpoolRemovesInterruptedWrites(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "t"), 0o750); err != nil {
		t.Fatal(err)
	}
	tmp := filepath.Join(dir, "t", "x"+spoolExt+spoolTmpExt)
	if err := os.WriteFile(tmp, []byte("half"), 0o640); err != nil {
		t.Fatal(err)
	}
	spool, err := OpenSpool(dir, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(tmp); !os.IsNotExist(err) {
		t.Fatalf("interrupted write still there: %v", err)
	}
	if spool.Bytes() != 0 {
		t.Fatalf("bytes = %d, want 0", spool.Bytes())
	}
}

func TestRetriesCarryOneDedupToken(t *testing.T) {
	ins := &flakyInserter{}
	ins.down.Store(true)
	b := NewBatcher("t", ins.insert, opts(), discard, NewMetrics(nil))
	b.sleep = func(time.Duration) { ins.down.Store(false) }
	stop := start(t, b)
	defer stop()
	if err := b.Submit(context.Background(), []int{1}); err != nil {
		t.Fatal(err)
	}
	ins.mu.Lock()
	defer ins.mu.Unlock()
	if len(ins.tokens) != 2 || ins.tokens[0] == "" || ins.tokens[0] != ins.tokens[1] {
		t.Fatalf("tokens = %v, want two attempts with one token", ins.tokens)
	}
}
