//go:build integration

package replaystore

import (
	"bytes"
	"context"
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"

	"github.com/apilens/apilens/internal/testutil"
)

// TestS3 runs the Store contract against a real S3 API: signed requests, a
// prefix inside a shared bucket, listing by "directory" and deleting by
// prefix.
func TestS3(t *testing.T) {
	ctx := context.Background()
	cfg := testutil.ObjectStore(t)
	store, err := NewS3(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Check(ctx); err == nil {
		t.Fatal("Check passed before the bucket exists")
	}
	if err := store.client.MakeBucket(ctx, cfg.Bucket, minio.MakeBucketOptions{}); err != nil {
		t.Fatalf("create bucket: %v", err)
	}
	if err := store.Check(ctx); err != nil {
		t.Fatalf("Check: %v", err)
	}

	now := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	events := []byte(`[{"type":4,"data":{"href":"http://localhost/","width":1280,"height":720},"timestamp":1}]`)
	key := SegmentKey(projectA, now, session, 0)

	if _, err := store.Get(ctx, key); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Get before Put: err = %v, want ErrNotFound", err)
	}
	if err := store.Put(ctx, key, events); err != nil {
		t.Fatal(err)
	}
	got, err := store.Get(ctx, key)
	if err != nil || !bytes.Equal(got, events) {
		t.Fatalf("Get = %q, %v; want the events back", got, err)
	}
	// The object is under the configured prefix and is stored packed.
	info, err := store.client.StatObject(ctx, cfg.Bucket, "replays/"+key, minio.StatObjectOptions{})
	if err != nil {
		t.Fatalf("the object is not at replays/%s: %v", key, err)
	}
	if info.ContentType != "application/zstd" {
		t.Errorf("content type = %q, want application/zstd", info.ContentType)
	}

	// A large payload makes the round trip too.
	large := append(append([]byte(`["`), bytes.Repeat([]byte("ab"), 3<<20)...), `"]`...)
	if err := store.Put(ctx, SegmentKey(projectA, now, session, 1), large); err != nil {
		t.Fatal(err)
	}
	if got, err := store.Get(ctx, SegmentKey(projectA, now, session, 1)); err != nil || !bytes.Equal(got, large) {
		t.Fatalf("large payload: %d bytes back, %v; want %d", len(got), err, len(large))
	}

	old := now.AddDate(0, 0, -40)
	for _, k := range []string{SegmentKey(projectA, old, session, 0), SegmentKey(projectA, old, session, 1), SegmentKey(projectB, now, session, 0)} {
		if err := store.Put(ctx, k, events); err != nil {
			t.Fatal(err)
		}
	}
	// An object of someone else in the same bucket, outside the prefix.
	if _, err := store.client.PutObject(ctx, cfg.Bucket, "other/file", bytes.NewReader(events), int64(len(events)), minio.PutObjectOptions{}); err != nil {
		t.Fatal(err)
	}

	projects, err := store.Children(ctx, "")
	if err != nil || !reflect.DeepEqual(projects, []string{projectA.String(), projectB.String()}) {
		t.Fatalf("Children(\"\") = %v, %v", projects, err)
	}
	days, err := store.Children(ctx, ProjectPrefix(projectA))
	if err != nil || !reflect.DeepEqual(days, []string{"2026-10-30", "2026-12-09"}) {
		t.Fatalf("days of project A = %v, %v", days, err)
	}

	// Retention deletes the old day and nothing else.
	if n, err := Sweep(ctx, store, 30, now); err != nil || n != 2 {
		t.Fatalf("Sweep = %d, %v; want 2", n, err)
	}
	if days, _ := store.Children(ctx, ProjectPrefix(projectA)); !reflect.DeepEqual(days, []string{"2026-12-09"}) {
		t.Fatalf("days of project A after Sweep = %v", days)
	}

	// Purging project A leaves project B and the stranger's object.
	if n, err := store.DeletePrefix(ctx, ProjectPrefix(projectA)); err != nil || n != 2 {
		t.Fatalf("DeletePrefix = %d, %v; want 2", n, err)
	}
	if n, err := store.DeletePrefix(ctx, ProjectPrefix(projectA)); err != nil || n != 0 {
		t.Fatalf("second DeletePrefix = %d, %v; want 0", n, err)
	}
	if projects, _ := store.Children(ctx, ""); !reflect.DeepEqual(projects, []string{projectB.String()}) {
		t.Fatalf("projects left = %v", projects)
	}
	if _, err := store.client.StatObject(ctx, cfg.Bucket, "other/file", minio.StatObjectOptions{}); err != nil {
		t.Fatalf("the object outside the prefix is gone: %v", err)
	}

	// Wrong credentials are an error, not an empty answer.
	bad := cfg
	bad.SecretAccessKey = "wrong"
	denied, err := NewS3(bad)
	if err != nil {
		t.Fatal(err)
	}
	if err := denied.Put(ctx, key, events); err == nil {
		t.Fatal("Put with a wrong secret succeeded")
	}
	if _, err := denied.Get(ctx, SegmentKey(projectB, now, session, 0)); err == nil || errors.Is(err, ErrNotFound) {
		t.Fatalf("Get with a wrong secret: err = %v, want an access error", err)
	}
}
