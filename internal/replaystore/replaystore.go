// Package replaystore keeps the payloads of session replay segments in an
// object store (ADR 0021). It is used only when replay.storage.backend is
// s3; by default a segment's payload is a column of its ClickHouse row.
//
// One object per segment:
//
//	<project_id>/<YYYY-MM-DD>/<session_id>/<segment_id, 6 digits>.json.zst
//
// under the configured prefix. The day is the UTC day of the segment's first
// event. The project comes first so that purging a project deletes one
// prefix, the day second so that retention deletes whole days.
package replaystore

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/google/uuid"
	"github.com/klauspost/compress/zstd"
)

// MaxPayloadBytes bounds a payload read back: what the edge accepts for one
// segment (ingest's maxReplayPayloadBytes). An object that inflates past it
// was not written by the edge.
const MaxPayloadBytes = 20 << 20

// ErrNotFound: no object has this key.
var ErrNotFound = errors.New("replaystore: object not found")

// Store keeps segment payloads. Keys and prefixes are relative to the
// store's own prefix and use "/" between their parts.
type Store interface {
	// Put stores the recorder events of a segment (a JSON array) under key,
	// replacing what was there.
	Put(ctx context.Context, key string, events []byte) error
	// Get returns the recorder events stored under key, or ErrNotFound.
	Get(ctx context.Context, key string) ([]byte, error)
	// Children lists the names directly below prefix ("" for the top), as a
	// directory listing would: for "<project>/" the days of that project.
	Children(ctx context.Context, prefix string) ([]string, error)
	// DeletePrefix deletes every object whose key starts with prefix and
	// returns how many it deleted. Deleting nothing is not an error.
	DeletePrefix(ctx context.Context, prefix string) (int, error)
}

const dayLayout = "2006-01-02"

// SegmentKey is the key of one segment's payload; first is the time of the
// segment's first event.
func SegmentKey(project uuid.UUID, first time.Time, session uuid.UUID, segment uint32) string {
	return fmt.Sprintf("%s%s/%06d.json.zst", DayPrefix(project, first), session, segment)
}

// ProjectPrefix is the prefix of every object of a project.
func ProjectPrefix(project uuid.UUID) string { return project.String() + "/" }

// DayPrefix is the prefix of a project's objects of one UTC day.
func DayPrefix(project uuid.UUID, day time.Time) string {
	return ProjectPrefix(project) + day.UTC().Format(dayLayout) + "/"
}

// encoder packs payloads; EncodeAll is safe for concurrent use.
var encoder, _ = zstd.NewWriter(nil, zstd.WithEncoderLevel(zstd.SpeedDefault))

// compress packs a payload for storage.
func compress(events []byte) []byte {
	return encoder.EncodeAll(events, make([]byte, 0, len(events)/4))
}

// inflate unpacks a stored payload. It never returns more than
// MaxPayloadBytes: a stored object must not expand without bound.
func inflate(packed []byte) ([]byte, error) {
	zr, err := zstd.NewReader(bytes.NewReader(packed), zstd.WithDecoderConcurrency(1))
	if err != nil {
		return nil, fmt.Errorf("replaystore: inflate: %w", err)
	}
	defer zr.Close()
	out, err := io.ReadAll(io.LimitReader(zr, MaxPayloadBytes+1))
	switch {
	case err != nil:
		return nil, fmt.Errorf("replaystore: inflate: %w", err)
	case len(out) > MaxPayloadBytes:
		return nil, fmt.Errorf("replaystore: payload exceeds %d bytes", MaxPayloadBytes)
	}
	return out, nil
}
