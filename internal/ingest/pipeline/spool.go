package pipeline

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/klauspost/compress/zstd"
)

// The disk spool keeps the batches ClickHouse could not take. When an insert
// still fails after its retry window, the batch is written to a file on local
// disk (fsynced) instead of being dropped, and its submitters are answered as
// stored; a replayer inserts the files, oldest first, once ClickHouse is back.
// Every batch keeps its deduplication token on disk, so a file replayed after
// a crash that had already been stored is skipped by ClickHouse.
//
// One directory per table, one file per batch:
//
//	<dir>/<table>/<unix nanos>-<sequence>-<token>.json.zst
//
// A file is written under a .tmp name and renamed once synced, so a crash
// never leaves a half-written batch under a name the replayer reads. The
// spool is bounded by MaxBytes across tables; past it, batches fail as they
// did without a spool.

// ErrSpoolFull means the spool has no room left for a batch.
var ErrSpoolFull = errors.New("pipeline: spool full")

const (
	spoolExt    = ".json.zst"
	spoolTmpExt = ".tmp"
	// spoolCorrupt holds files the replayer could not decode, kept for a
	// person to look at instead of blocking the files behind them.
	spoolCorrupt = "corrupt"
)

// Spool is the disk spool shared by the batchers of a sink. Every file
// operation goes through an os.Root, so a name can never reach outside the
// spool directory.
type Spool struct {
	root     *os.Root
	maxBytes int64
	used     atomic.Int64
	seq      atomic.Uint64

	enc *zstd.Encoder
	dec *zstd.Decoder
}

// OpenSpool opens (creating it if needed) the spool under dir, bounded to
// maxBytes, counting the files already there.
func OpenSpool(dir string, maxBytes int64) (*Spool, error) {
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return nil, fmt.Errorf("pipeline: spool: %w", err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, fmt.Errorf("pipeline: spool: %w", err)
	}
	enc, err := zstd.NewWriter(nil, zstd.WithEncoderLevel(zstd.SpeedFastest))
	if err != nil {
		return nil, fmt.Errorf("pipeline: spool: %w", err)
	}
	dec, err := zstd.NewReader(nil)
	if err != nil {
		return nil, fmt.Errorf("pipeline: spool: %w", err)
	}
	s := &Spool{root: root, maxBytes: maxBytes, enc: enc, dec: dec}
	err = fs.WalkDir(root.FS(), ".", func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		if strings.HasSuffix(path, spoolTmpExt) {
			// An interrupted write: its batch was answered with an error.
			return root.Remove(path)
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		s.used.Add(info.Size())
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("pipeline: spool: %w", err)
	}
	return s, nil
}

// Bytes is the space the spooled batches take.
func (s *Spool) Bytes() int64 { return s.used.Load() }

// table returns the spool of one table.
func (s *Spool) table(name string) (*tableSpool, error) {
	if err := s.root.Mkdir(name, 0o750); err != nil && !errors.Is(err, fs.ErrExist) {
		return nil, fmt.Errorf("pipeline: spool: %w", err)
	}
	root, err := s.root.OpenRoot(name)
	if err != nil {
		return nil, fmt.Errorf("pipeline: spool: %w", err)
	}
	t := &tableSpool{spool: s, root: root}
	names, err := t.list()
	if err != nil {
		return nil, err
	}
	t.pending.Store(int64(len(names)))
	return t, nil
}

// tableSpool is the spool of one table.
type tableSpool struct {
	spool   *Spool
	root    *os.Root
	mu      sync.Mutex // orders writes and removals with listing
	pending atomic.Int64
}

// spooledBatch is the file format of one batch.
type spooledBatch[T any] struct {
	Token string `json:"token"`
	Rows  []T    `json:"rows"`
}

// Pending is the number of batches waiting to be replayed.
func (t *tableSpool) Pending() int64 { return t.pending.Load() }

// writeSpool stores a batch durably.
func writeSpool[T any](t *tableSpool, token string, rows []T) error {
	raw, err := json.Marshal(spooledBatch[T]{Token: token, Rows: rows})
	if err != nil {
		return fmt.Errorf("pipeline: spool: encode: %w", err)
	}
	data := t.spool.enc.EncodeAll(raw, nil)
	size := int64(len(data))
	if t.spool.used.Add(size) > t.spool.maxBytes {
		t.spool.used.Add(-size)
		return ErrSpoolFull
	}
	name := fmt.Sprintf("%020d-%010d-%s%s", time.Now().UnixNano(), t.spool.seq.Add(1), token, spoolExt)
	tmp := name + spoolTmpExt
	t.mu.Lock()
	defer t.mu.Unlock()
	if err := t.writeSynced(tmp, data); err != nil {
		t.spool.used.Add(-size)
		_ = t.root.Remove(tmp)
		return err
	}
	if err := t.root.Rename(tmp, name); err != nil {
		t.spool.used.Add(-size)
		_ = t.root.Remove(tmp)
		return fmt.Errorf("pipeline: spool: %w", err)
	}
	t.syncDir()
	t.pending.Add(1)
	return nil
}

func (t *tableSpool) writeSynced(name string, data []byte) error {
	f, err := t.root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o640)
	if err != nil {
		return fmt.Errorf("pipeline: spool: %w", err)
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		return fmt.Errorf("pipeline: spool: %w", err)
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return fmt.Errorf("pipeline: spool: %w", err)
	}
	if err := f.Close(); err != nil {
		return fmt.Errorf("pipeline: spool: %w", err)
	}
	return nil
}

// syncDir makes a rename durable; a failure only weakens durability of the
// last rename, so it is ignored.
func (t *tableSpool) syncDir() {
	if d, err := t.root.Open("."); err == nil {
		_ = d.Sync()
		_ = d.Close()
	}
}

// list returns the spooled batch files, oldest first.
func (t *tableSpool) list() ([]string, error) {
	entries, err := fs.ReadDir(t.root.FS(), ".")
	if err != nil {
		return nil, fmt.Errorf("pipeline: spool: %w", err)
	}
	var names []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), spoolExt) {
			names = append(names, e.Name())
		}
	}
	slices.Sort(names)
	return names, nil
}

// oldestSpool reads the oldest spooled batch; ok is false when there is
// none. A file that cannot be decoded is moved aside (see quarantine) and
// reported, so the next call reads the file behind it.
func oldestSpool[T any](t *tableSpool) (name string, b spooledBatch[T], ok bool, err error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	names, err := t.list()
	if err != nil || len(names) == 0 {
		return "", b, false, err
	}
	name = names[0]
	data, err := t.root.ReadFile(name)
	if err != nil {
		return "", b, false, fmt.Errorf("pipeline: spool: %w", err)
	}
	raw, derr := t.spool.dec.DecodeAll(data, nil)
	if derr == nil {
		derr = json.Unmarshal(raw, &b)
	}
	if derr == nil {
		return name, b, true, nil
	}
	if err := t.quarantine(name); err != nil {
		return "", b, false, err
	}
	return "", b, false, fmt.Errorf("pipeline: spool: %s unreadable, moved to %s: %w", name, spoolCorrupt, derr)
}

// remove deletes a replayed batch.
func (t *tableSpool) remove(name string) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	info, err := t.root.Stat(name)
	if err != nil {
		return fmt.Errorf("pipeline: spool: %w", err)
	}
	if err := t.root.Remove(name); err != nil {
		return fmt.Errorf("pipeline: spool: %w", err)
	}
	t.syncDir()
	t.spool.used.Add(-info.Size())
	t.pending.Add(-1)
	return nil
}

// quarantine moves an unreadable file out of the replay order; it still
// counts toward MaxBytes until a person deletes it (and the process
// restarts), so a disk of bad files cannot grow without bound.
func (t *tableSpool) quarantine(name string) error {
	if err := t.root.Mkdir(spoolCorrupt, 0o750); err != nil && !errors.Is(err, fs.ErrExist) {
		return fmt.Errorf("pipeline: spool: %w", err)
	}
	if err := t.root.Rename(name, spoolCorrupt+"/"+name); err != nil {
		return fmt.Errorf("pipeline: spool: %w", err)
	}
	t.pending.Add(-1)
	return nil
}
