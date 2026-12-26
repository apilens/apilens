package replaystore

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"strings"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"

	"github.com/apilens/apilens/internal/platform/config"
)

// S3 is a Store in a bucket of an S3-compatible object store.
type S3 struct {
	client *minio.Client
	bucket string
	// prefix is "" or ends in "/".
	prefix string
}

// NewS3 returns a Store over the bucket cfg names. It does not talk to the
// store: Check does.
func NewS3(cfg config.ReplayS3Config) (*S3, error) {
	creds := credentials.NewChainCredentials([]credentials.Provider{&credentials.EnvAWS{}, &credentials.IAM{}})
	if cfg.AccessKeyID != "" {
		creds = credentials.NewStaticV4(cfg.AccessKeyID, cfg.SecretAccessKey, "")
	}
	lookup := minio.BucketLookupAuto
	if cfg.PathStyle {
		lookup = minio.BucketLookupPath
	}
	client, err := minio.New(cfg.Endpoint, &minio.Options{Creds: creds, Secure: !cfg.Insecure, Region: cfg.Region, BucketLookup: lookup})
	if err != nil {
		return nil, fmt.Errorf("replaystore: s3 client: %w", err)
	}
	prefix := strings.Trim(cfg.Prefix, "/")
	if prefix != "" {
		prefix += "/"
	}
	return &S3{client: client, bucket: cfg.Bucket, prefix: prefix}, nil
}

// Check reports whether the bucket exists and the credentials can see it.
func (s *S3) Check(ctx context.Context) error {
	ok, err := s.client.BucketExists(ctx, s.bucket)
	switch {
	case err != nil:
		return fmt.Errorf("replaystore: bucket %q: %w", s.bucket, err)
	case !ok:
		return fmt.Errorf("replaystore: bucket %q does not exist", s.bucket)
	}
	return nil
}

// Put implements Store.
func (s *S3) Put(ctx context.Context, key string, events []byte) error {
	packed := compress(events)
	_, err := s.client.PutObject(ctx, s.bucket, s.prefix+key, bytes.NewReader(packed), int64(len(packed)),
		minio.PutObjectOptions{ContentType: "application/zstd"})
	if err != nil {
		return fmt.Errorf("replaystore: put: %w", err)
	}
	return nil
}

// Get implements Store.
func (s *S3) Get(ctx context.Context, key string) ([]byte, error) {
	obj, err := s.client.GetObject(ctx, s.bucket, s.prefix+key, minio.GetObjectOptions{})
	if err != nil {
		return nil, fmt.Errorf("replaystore: get: %w", err)
	}
	defer func() { _ = obj.Close() }()
	// A packed payload is never larger than the payload it packs, give or
	// take the frame header.
	packed, err := io.ReadAll(io.LimitReader(obj, MaxPayloadBytes+1024))
	if err != nil {
		if minio.ToErrorResponse(err).Code == minio.NoSuchKey {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("replaystore: get: %w", err)
	}
	return inflate(packed)
}

// Children implements Store.
func (s *S3) Children(ctx context.Context, prefix string) ([]string, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	var names []string
	for o := range s.client.ListObjects(ctx, s.bucket, minio.ListObjectsOptions{Prefix: s.prefix + prefix}) {
		if o.Err != nil {
			return nil, fmt.Errorf("replaystore: list: %w", o.Err)
		}
		if name := strings.TrimSuffix(strings.TrimPrefix(o.Key, s.prefix+prefix), "/"); name != "" {
			names = append(names, name)
		}
	}
	return names, nil
}

// DeletePrefix implements Store. Objects are deleted one request each: the
// multi-object delete of the S3 API is not served by every compatible store
// (Google Cloud Storage has none).
func (s *S3) DeletePrefix(ctx context.Context, prefix string) (int, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	n := 0
	for o := range s.client.ListObjects(ctx, s.bucket, minio.ListObjectsOptions{Prefix: s.prefix + prefix, Recursive: true}) {
		if o.Err != nil {
			return n, fmt.Errorf("replaystore: list: %w", o.Err)
		}
		if err := s.client.RemoveObject(ctx, s.bucket, o.Key, minio.RemoveObjectOptions{}); err != nil {
			return n, fmt.Errorf("replaystore: delete: %w", err)
		}
		n++
	}
	return n, nil
}
